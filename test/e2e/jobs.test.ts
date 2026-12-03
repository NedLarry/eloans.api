import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { addDays, addHours } from '../../src/common/dates.js';
import { LoanDueNotificationJob, OverdueLoanJob, SendEmailVerificationJob } from '../../src/jobs/jobs.js';
import { Client, postgresReachable, startApi, type TestApi } from '../support/harness.js';

const unavailable = await postgresReachable();

/** The background jobs, driven one pass at a time against seeded loans. */
describe('Background jobs', { skip: unavailable ?? false }, () => {
  let api: TestApi;

  before(async () => {
    api = await startApi();
  });

  after(async () => {
    await api?.close();
  });

  const loanOf = async (email: string) =>
    (
      await api.db.query<{
        id: number;
        status: string;
        overdue_accrual_days: number;
        overdue_charge: string;
        final_amount_to_pay: string | null;
        amount_to_pay_back: string;
        final_amount_notice_sent_at: Date | null;
        overdue_notice_sent_at: Date | null;
        three_day_notice_sent_at: Date | null;
      }>(
        `select l.* from loan_requests l join users u on u.id = l.user_id where u.normalized_email = $1 and l.status in ('Disbursed','PendingRepayment')`,
        [email],
      )
    ).rows[0]!;

  const emailsTo = (address: string) => readdirSync(process.env.EMAIL_LOCAL_DIRECTORY!).filter((f) => f.endsWith('.eml') && f.includes(address.replace(/[^\p{L}\p{N}]/gu, '-'))).length;

  it('accrues, freezes and blacklists an overdue loan exactly once', async () => {
    const tunde = 'tunde@baboon.test';
    const loan = await loanOf(tunde);
    await api.db.query('update loan_requests set payback_date = $1 where id = $2', [addDays(new Date(), -8), loan.id]);

    const job = api.app.get(OverdueLoanJob);
    await job.runOnce();

    const after1 = await loanOf(tunde);
    assert.equal(after1.status, 'PendingRepayment');
    assert.equal(after1.overdue_accrual_days, 5, 'capped at the five-day window');
    assert.ok(Number(after1.overdue_charge) > 0);
    assert.equal(Number(after1.final_amount_to_pay), Number(after1.amount_to_pay_back) + Number(after1.overdue_charge), 'frozen at agreed + penalty');
    assert.ok(after1.final_amount_notice_sent_at, 'the final-amount notice wins over the overdue notice');

    const user = (await api.db.query<{ is_blacklisted: boolean }>('select is_blacklisted from users where normalized_email = $1', [tunde])).rows[0]!;
    assert.equal(user.is_blacklisted, true);

    const entries = await api.db.query<{ reason: string }>('select reason from blacklist_entries where loan_request_id = $1', [loan.id]);
    assert.equal(entries.rows.length, 1);
    assert.match(entries.rows[0]!.reason, /^Overdue repayment: loan #\d+ passed its payback date of \d{1,2} \w+ \d{4} by 8 day\(s\) with [\d,]+\.\d{2} outstanding\.$/);

    const mails = emailsTo(tunde);
    assert.equal(mails, 1);

    // A second pass in the same hour changes nothing and sends nothing.
    await job.runOnce();
    const after2 = await loanOf(tunde);
    assert.equal(after2.overdue_charge, after1.overdue_charge);
    assert.equal((await api.db.query('select 1 from blacklist_entries where loan_request_id = $1', [loan.id])).rows.length, 1);
    assert.equal(emailsTo(tunde), mails);

    // And a blacklisted borrower is told so when they try to borrow again.
    const client = new Client(api.baseUrl);
    const token = await client.login(tunde);
    const eligibility = await client.get<{ canApply: boolean; reasons: string[] }>('/api/Loan/eligibility', token);
    assert.equal(eligibility.body.data!.canApply, false);
    assert.ok(eligibility.body.data!.reasons.includes('This account is blacklisted for missed repayments.'));
  });

  it('sends each due reminder once', async () => {
    const amara = 'amara@baboon.test';
    const loan = await loanOf(amara);
    await api.db.query('update loan_requests set payback_date = $1 where id = $2', [addHours(addDays(new Date(), 3), 1), loan.id]);

    const job = api.app.get(LoanDueNotificationJob);
    await job.runOnce();
    await job.runOnce();

    assert.ok((await loanOf(amara)).three_day_notice_sent_at);
    assert.equal(emailsTo(amara), 1);
  });

  it('resends verification emails on the backoff schedule, not every pass', async () => {
    const client = new Client(api.baseUrl);
    const email = `unverified.${Date.now()}@example.com`;
    const reply = await client.post('/api/Onboarding/register', { firstName: 'Bola', lastName: 'Ige', email, password: 'Password123', phoneNumber: '08099887766', role: 'Loaner' });
    assert.equal(reply.status, 200, reply.text);

    const sends = async () => (await api.db.query<{ send_count: number }>('select send_count from email_verifications where email = $1', [email])).rows[0]?.send_count ?? 0;
    for (let i = 0; i < 50 && (await sends()) === 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(await sends(), 1, 'sent at registration');

    const job = api.app.get(SendEmailVerificationJob);
    await job.runOnce();
    assert.equal(await sends(), 1, 'the first retry waits five minutes');

    await api.db.query("update email_verifications set last_sent_at = now() - interval '6 minutes' where email = $1", [email]);
    await job.runOnce();
    assert.equal(await sends(), 2);
  });
});

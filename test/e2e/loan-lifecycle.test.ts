import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { addDays } from '../../src/common/dates.js';
import { Client, postgresReachable, startApi, type TestApi } from '../support/harness.js';

const unavailable = await postgresReachable();

/**
 * One loan from request to settlement through the real HTTP surface, checking the money on
 * both sides at every step. Port of LoanLifecycleTests.
 */
describe('Loan lifecycle', { skip: unavailable ?? false }, () => {
  let api: TestApi;
  let client: Client;

  before(async () => {
    api = await startApi();
    client = new Client(api.baseUrl);
  });

  after(async () => {
    await api?.close();
  });

  const balance = async (token: string): Promise<number> => {
    const reply = await client.get<{ balance: number }>('/api/Payments/wallet', token);
    assert.equal(reply.status, 200, reply.text);
    return reply.body.data!.balance;
  };

  const ok = async <T>(reply: Promise<{ status: number; body: { success: boolean; message: string; data?: T }; text: string }>): Promise<T> => {
    const r = await reply;
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.success, true, r.body.message);
    return r.body.data as T;
  };

  it('runs a loan from request to settlement, and the money adds up', async () => {
    // ---- the marketplace is not public
    assert.equal((await client.get('/api/Loan/loan-list')).status, 401);

    const borrower = await client.login('chidi@baboon.test');
    const lender = await client.login('lender@baboon.test');

    // ---- neither can move money until a PIN exists
    const borrowerPin = '4071';
    const lenderPin = '8256';
    await ok(client.post('/api/Accounts/transaction-pin', { pin: borrowerPin, confirmPin: borrowerPin }, borrower));
    await ok(client.post('/api/Accounts/transaction-pin', { pin: lenderPin, confirmPin: lenderPin }, lender));

    const pinStatus = await ok(client.get<{ hasTransactionPin: boolean }>('/api/Accounts/transaction-pin', borrower));
    assert.equal(pinStatus.hasTransactionPin, true);

    const openingBorrower = await balance(borrower);
    const openingLender = await balance(lender);

    // ---- the borrower is eligible
    const eligibility = await ok(client.get<{ canApply: boolean; hasTransactionPin: boolean; reasons: string[] }>('/api/Loan/eligibility', borrower));
    assert.equal(eligibility.canApply, true, eligibility.reasons.join(' '));
    assert.equal(eligibility.hasTransactionPin, true);

    // ---- they request a loan, in the shape the client sends
    const principal = 100_000;
    const toPayBack = 115_000;

    const loan = await ok(
      client.post<{ id: number; status: string; loanType: string; amountToPayBack: number; proposedInterest: number }>(
        '/api/Loan',
        { amount: principal, amountToPayBack: toPayBack, paybackDate: addDays(new Date(), 30).toISOString(), loanPurpose: 'Restocking inventory', loanType: 'Personal-Loan' },
        borrower,
      ),
    );
    assert.equal(loan.status, 'Initiated');
    assert.equal(loan.loanType, 'Personal', "the client's label should normalise");
    assert.equal(loan.amountToPayBack, toPayBack);
    assert.equal(loan.proposedInterest, 15);

    // ---- it shows up on the market, without the borrower's email
    const market = await ok(client.get<{ id: number; borrowerName: string }[]>('/api/Loan/loan-list', lender));
    const listed = market.find((l) => l.id === loan.id);
    assert.ok(listed, 'the new request should be on the market');
    assert.equal(listed.borrowerName, 'Chidi Okeke');
    assert.equal(JSON.stringify(listed).includes('@'), false);

    // ---- a borrower cannot fund; a lender cannot borrow - the role filter refuses first
    assert.equal((await client.post(`/api/Loan/${loan.id}/fund`, { transactionPin: borrowerPin }, borrower)).status, 403);
    const lenderApplies = await client.post(
      '/api/Loan',
      { amount: 10_000, amountToPayBack: 11_000, paybackDate: addDays(new Date(), 30).toISOString(), loanPurpose: 'Should never happen', loanType: 'Personal' },
      lender,
    );
    assert.equal(lenderApplies.status, 403);

    // ---- a wrong PIN stops the lender cold, before anything moves
    const wrongPin = await client.post(`/api/Loan/${loan.id}/fund`, { transactionPin: '9999' }, lender);
    assert.equal(wrongPin.status, 403, 'a refused PIN is a 403, not a 500');
    assert.equal((wrongPin.body.data as { ResponseCode: string }).ResponseCode, 'Incorrect');
    assert.equal(await balance(lender), openingLender, 'nothing may move on a failed PIN');

    // ---- the lender funds it: both sides of the transfer move
    const funded = await ok(client.post<{ status: string }>(`/api/Loan/${loan.id}/fund`, { transactionPin: lenderPin }, lender));
    assert.equal(funded.status, 'Disbursed');
    assert.equal(await balance(borrower), openingBorrower + principal);
    assert.equal(await balance(lender), openingLender - principal);

    // ---- overpaying is refused
    assert.equal((await client.post(`/api/Loan/${loan.id}/repay`, { amount: 500_000, transactionPin: borrowerPin }, borrower)).status, 400);

    // ---- a part payment moves it to PendingRepayment
    const partial = await ok(
      client.post<{ status: string; isSettled: boolean; outstandingAmount: number; reference: string }>(
        `/api/Loan/${loan.id}/repay`,
        { amount: 50_000, transactionPin: borrowerPin },
        borrower,
      ),
    );
    assert.equal(partial.status, 'PendingRepayment');
    assert.equal(partial.isSettled, false);
    assert.equal(partial.outstandingAmount, 65_000);
    assert.match(partial.reference, /^RPY-/, 'the server mints the reference');

    // ---- top up so the balance covers the interest
    await ok(client.post('/api/Payments/fund-wallet', { amount: 50_000, narration: 'e2e top-up', transactionPin: borrowerPin }, borrower));

    // ---- settling it: no amount means pay the balance
    const settlement = await ok(
      client.post<{ status: string; isSettled: boolean; outstandingAmount: number; amountRepaid: number }>(`/api/Loan/${loan.id}/repay`, { transactionPin: borrowerPin }, borrower),
    );
    assert.equal(settlement.status, 'Repaid');
    assert.equal(settlement.isSettled, true);
    assert.equal(settlement.outstandingAmount, 0);
    assert.equal(settlement.amountRepaid, toPayBack);

    // ---- the lender is whole, plus the interest
    assert.equal(await balance(lender), openingLender - principal + toPayBack);

    // ---- both dashboards agree, each shaped by role
    type Dashboard = {
      dashboardType: string;
      lending: { totalDisbursed: number } | null;
      borrowing: { totalOutstandingAmount: number; dueLoans: unknown[] } | null;
      transactions: unknown[];
      hasTransactionPin: boolean;
    };
    const borrowerDashboard = await ok(client.get<Dashboard>('/api/Accounts/user-dashboard', borrower));
    assert.equal(borrowerDashboard.dashboardType, 'Borrower');
    assert.equal(borrowerDashboard.lending, null);
    assert.equal(borrowerDashboard.borrowing!.totalOutstandingAmount, 0);
    assert.deepEqual(borrowerDashboard.borrowing!.dueLoans, []);
    assert.ok(borrowerDashboard.transactions.length > 0);
    assert.equal(borrowerDashboard.hasTransactionPin, true);

    const lenderDashboard = await ok(client.get<Dashboard>('/api/Accounts/user-dashboard', lender));
    assert.equal(lenderDashboard.dashboardType, 'Lender');
    assert.equal(lenderDashboard.borrowing, null);
    assert.ok(lenderDashboard.lending!.totalDisbursed > 0);

    const book = await ok(client.get<{ fundedLoans: { loanId: number; outstandingAmount: number }[] }>('/api/Loan/funded', lender));
    assert.equal(book.fundedLoans.find((l) => l.loanId === loan.id)?.outstandingAmount, 0);

    // ---- the loan belongs to its two parties and nobody else
    const outsider = await client.login('ngozi@baboon.test');
    assert.equal((await client.get(`/api/Loan/${loan.id}`, outsider)).status, 400);
    assert.equal((await client.get(`/api/Loan/${loan.id}`, lender)).status, 200);

    // ---- and the trail recorded the money movements, with no PIN in it
    const audit = await api.db.query<{ action: string; outcome: string; request_snapshot: string | null }>(
      `select action, outcome, request_snapshot from audit_trails where action in ('Loan.Fund','Loan.Repay') order by id`,
    );
    assert.ok(audit.rows.some((r) => r.action === 'Loan.Fund' && r.outcome === 'Denied'), 'the wrong PIN is on record');
    assert.ok(audit.rows.some((r) => r.action === 'Loan.Repay' && r.outcome === 'Success'));
    for (const row of audit.rows) {
      assert.equal(row.request_snapshot?.includes(lenderPin) || row.request_snapshot?.includes(borrowerPin), false, row.request_snapshot ?? '');
    }
  });

  it('keeps an administrator out of the money surface and lets them read the trail', async () => {
    const admin = await client.login('ada.admin@baboon.test');
    assert.equal((await client.get('/api/Payments/wallet', admin)).status, 403);
    assert.equal((await client.get('/api/Loan/loan-list', admin)).status, 403);

    const trail = await ok(client.get<{ entries: { action: string }[]; totalCount: number }>('/api/Admin/audit-trail?pageSize=5', admin));
    assert.ok(trail.totalCount > 0);
    assert.ok(trail.entries.length <= 5);

    const borrower = await client.login('tunde@baboon.test');
    assert.equal((await client.get('/api/Admin/users', borrower)).status, 403);
  });

  it('validates a loan request with the FluentValidation messages', async () => {
    const borrower = await client.login('amara@baboon.test');
    const reply = await client.post('/api/Loan', { amount: 0, amountToPayBack: -1, paybackDate: new Date().toISOString(), loanPurpose: '', loanType: 'Mortgage' }, borrower);
    assert.equal(reply.status, 400);
    const description = (reply.body.data as { ResponseDescription: string }).ResponseDescription;
    for (const message of [
      'Enter how much you want to borrow',
      'Pick a payback date at least 7 days away',
      'Tell us what the loan is for',
      'Loan type must be: Personal',
    ]) {
      assert.ok(description.includes(message), `${message} missing from: ${description}`);
    }
  });

  it('registers a user, provisions their wallet in the background, and verifies their email', async () => {
    const email = `new.${Date.now()}@example.com`;
    const reply = await client.post<{ role: string; nextStep: string }>('/api/Onboarding/register', {
      firstName: 'Kemi',
      lastName: 'Ade',
      email,
      password: 'Password123',
      phoneNumber: '08012345678',
      role: 'Loanee',
    });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.data!.role, 'Loanee');
    assert.equal(reply.body.data!.nextStep, 'set-transaction-pin');

    // Duplicate sign-up is refused with Identity's wording.
    const again = await client.post('/api/Onboarding', { firstName: 'Kemi', lastName: 'Ade', email, password: 'Password123', phoneNumber: '08012345678', role: 1 });
    assert.equal(again.status, 400);
    assert.match(again.body.message, /is already taken/);

    // The wallet and verification email arrive off the request thread.
    let wallet: { wallet_created: boolean | null } | undefined;
    for (let i = 0; i < 50; i++) {
      wallet = (await api.db.query<{ wallet_created: boolean | null }>('select wallet_created from users where normalized_email = $1', [email])).rows[0];
      if (wallet?.wallet_created) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(wallet?.wallet_created, true);

    // Confirm through the same link the email carries.
    const verification = await api.db.query<{ send_count: number }>('select send_count from email_verifications where email = $1', [email]);
    assert.equal(verification.rows[0]?.send_count, 1);

    const { UsersService } = await import('../../src/auth/users.service.js');
    const users = api.app.get(UsersService);
    const user = (await users.findByEmail(email))!;
    const token = users.generateEmailConfirmationToken(user);

    const page = await fetch(`${api.baseUrl}/api/Onboarding/verify-email?email=${encodeURIComponent(email)}&token=${encodeURIComponent(token)}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await page.text(), /Email verified/);

    // Idempotent: a mail scanner may have spent the link first.
    const repeat = await client.post('/api/Onboarding/verify-email', { emailAddress: email, emailToken: token });
    assert.equal(repeat.body.message, 'Email already confirmed, proceed to login');
  });

  it('resets a password through the emailed token, once', async () => {
    const forgot = await client.post('/api/Onboarding/forgot-password', { email: 'tunde@baboon.test' });
    assert.equal(forgot.status, 200);
    assert.equal(forgot.text.includes('Token:'), false, 'the reset token must never be echoed in the response');

    const { UsersService } = await import('../../src/auth/users.service.js');
    const users = api.app.get(UsersService);
    const token = users.generatePasswordResetToken((await users.findByEmail('tunde@baboon.test'))!);

    const reset = await client.post('/api/Onboarding/reset-password', { email: 'tunde@baboon.test', newPassword: 'NewPassword456', confirmPassword: 'NewPassword456', token });
    assert.equal(reset.status, 200, reset.text);
    await client.login('tunde@baboon.test', 'NewPassword456');

    const reuse = await client.post('/api/Onboarding/reset-password', { email: 'tunde@baboon.test', newPassword: 'Another789x', confirmPassword: 'Another789x', token });
    assert.equal(reuse.status, 400, 'a reset token works once');
  });

  it('refreshes a session from an expired access token, and logout revokes it', async () => {
    const login = await client.post<{ token: string; refreshToken: string }>('/api/Onboarding/login', { email: 'ngozi@baboon.test', password: 'Password123' });
    const { token, refreshToken } = login.body.data!;

    const refreshed = await client.post<{ token: string; refreshToken: string }>('/api/Onboarding/refresh-token', { refreshToken }, token);
    assert.equal(refreshed.status, 200, refreshed.text);

    assert.equal((await client.post('/api/Accounts/logout', {}, refreshed.body.data!.token)).status, 200);
    const afterLogout = await client.post('/api/Onboarding/refresh-token', { refreshToken: refreshed.body.data!.refreshToken }, refreshed.body.data!.token);
    assert.equal(afterLogout.status, 400);
  });
});

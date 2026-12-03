import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { PaymentGateway, type TransferResponse } from '../../src/payments/payment-gateway.js';
import { InstantlyWebhookVerifier } from '../../src/payments/webhook-verifiers.js';
import { Client, postgresReachable, startApi, type TestApi } from '../support/harness.js';

const unavailable = await postgresReachable();

const WEBHOOK_SECRET = 'whsec_e2e_test';
const BORROWER_WALLET = '9031000001';
const PIN = '4071';

/**
 * Ports of InstantlyWebhookTests and WithdrawalOutcomeTests: money arriving by webhook is
 * credited exactly once, and a withdrawal's money is only ever returned when the provider has
 * definitely not sent it.
 */
describe('Payments', { skip: unavailable ?? false }, () => {
  let api: TestApi;
  let client: Client;
  let token: string;
  /** The provider's answer to the next withdrawal: a status, or null for "no definitive answer". */
  let nextTransfer: 'SUCCESS' | 'PENDING' | 'FAILED' | null = 'SUCCESS';

  before(async () => {
    api = await startApi({ INSTANTLY_WEBHOOK_SECRET: WEBHOOK_SECRET });
    client = new Client(api.baseUrl);

    const gateway = api.app.get(PaymentGateway);
    gateway.transferFromSubAccount = async (_account, _bank, _amount, _narration, reference): Promise<TransferResponse | null> =>
      nextTransfer === null
        ? null
        : {
            code: nextTransfer === 'FAILED' ? '99' : '00',
            description: nextTransfer === 'FAILED' ? 'Account closed' : 'Accepted',
            data: { status: nextTransfer, id: `T-${reference}` },
          };

    token = await client.login('chidi@baboon.test');
    assert.equal((await client.post('/api/Accounts/transaction-pin', { pin: PIN, confirmPin: PIN }, token)).status, 200);
    await fund(50_000);
  });

  after(async () => {
    await api?.close();
  });

  beforeEach(() => {
    nextTransfer = 'SUCCESS';
  });

  const event = (type: string, data: Record<string, unknown>, livemode = false) =>
    JSON.stringify({ id: `evt_${randomUUID().replace(/-/g, '')}`, type, createdAt: new Date().toISOString(), livemode, data });

  const deliver = (body: string, options: { secret?: string; signed?: boolean } = {}) => {
    const t = Math.floor(Date.now() / 1000);
    const headers: Record<string, string> = {};
    if (options.signed !== false) {
      headers['instantly-signature'] = `t=${t},v1=${InstantlyWebhookVerifier.compute(options.secret ?? WEBHOOK_SECRET, t, body)}`;
    }
    return client.send('POST', '/api/Payments/webhooks/instantly', { raw: body, headers });
  };

  const credited = (session: string, kobo: number) => event('virtual_account.credited', { accountNumber: BORROWER_WALLET, amount: kobo, currency: 'NGN', sessionId: session });

  async function fund(naira: number) {
    const reply = await deliver(credited(`NIP${randomUUID().replace(/-/g, '')}`, naira * 100));
    assert.equal(reply.status, 200, reply.text);
  }

  const balance = async () => (await client.get<{ balance: number }>('/api/Payments/wallet', token)).body.data!.balance;

  const rowsWithReference = async (reference: string) =>
    Number((await api.db.query<{ n: string }>('select count(*) as n from wallet_transactions where reference = $1', [reference])).rows[0]!.n);

  const reversalCount = async () =>
    Number((await api.db.query<{ n: string }>("select count(*) as n from wallet_transactions where reference like 'RVS-WDR-%'")).rows[0]!.n);

  const withdraw = (naira: number) =>
    client.post<{ reference: string }>('/api/Payments/transfer-to-bank', { accountNumber: BORROWER_WALLET, bankCode: '058', amount: naira, narration: 'test', transactionPin: PIN }, token);

  const transferFailed = (reference: string, kobo: number) =>
    deliver(event('transfer.failed', { reference, amount: kobo, status: 'Failed', failureReason: 'Account closed' }));

  // ---- money arriving -----------------------------------------------------------------------

  it('credits a transfer into the virtual account once, however often it is delivered', async () => {
    const before = await balance();
    const session = `NIP${randomUUID().replace(/-/g, '')}`;
    const body = credited(session, 500_000);

    assert.equal((await deliver(body)).status, 200);
    assert.equal((await deliver(body)).status, 200);
    assert.equal(await balance(), before + 5_000);
    assert.equal(await rowsWithReference(session), 1);
  });

  it('credits concurrent deliveries of one transfer once', async () => {
    const before = await balance();
    const session = `NIP${randomUUID().replace(/-/g, '')}`;
    const body = credited(session, 120_000);

    // Some lose the wallet's version race and answer 503; Instantly would retry those.
    const replies = await Promise.all(Array.from({ length: 6 }, () => deliver(body)));
    const retries = await Promise.all(replies.filter((r) => r.status !== 200).map(() => deliver(body)));

    assert.ok([...replies, ...retries].every((r) => r.status === 200 || r.status === 503));
    assert.ok(retries.every((r) => r.status === 200));
    assert.equal(await balance(), before + 1_200);
    assert.equal(await rowsWithReference(session), 1);
  });

  it('moves nothing on a forged or unsigned delivery', async () => {
    const before = await balance();
    const body = credited(`NIP${randomUUID().replace(/-/g, '')}`, 10_000_000);

    assert.equal((await deliver(body, { secret: 'whsec_attacker' })).status, 401);
    assert.equal((await deliver(body, { signed: false })).status, 401);
    assert.equal(await balance(), before);
  });

  it('moves nothing for a live event at this test deployment', async () => {
    const before = await balance();
    const reply = await deliver(event('virtual_account.credited', { accountNumber: BORROWER_WALLET, amount: 100_000, sessionId: 'NIPLIVE' }, true));
    assert.equal(reply.status, 200);
    assert.equal(await balance(), before);
  });

  it('asks Instantly to retry a credit for a wallet it cannot find yet', async () => {
    const reply = await deliver(event('virtual_account.credited', { accountNumber: '0000000000', amount: 100, sessionId: 'NIPNOWALLET' }));
    assert.equal(reply.status, 503);
  });

  it('audits every provider credit under Wallet.ProviderCredit', async () => {
    const session = `NIP${randomUUID().replace(/-/g, '')}`;
    assert.equal((await deliver(credited(session, 250_000))).status, 200);

    const audit = await api.db.query<{ outcome: string; reference: string | null }>(
      "select outcome, reference from audit_trails where action = 'Wallet.ProviderCredit' and entity_id = $1 order by id desc limit 1",
      [BORROWER_WALLET],
    );
    assert.equal(audit.rows[0]?.outcome, 'Success');
  });

  it('asks the provider to simulate a dev deposit, and credits it itself only when there is no provider', async () => {
    const gateway = api.app.get(PaymentGateway);
    const original = gateway.simulateIncomingTransfer.bind(gateway);
    const before = await balance();

    // As Instantly answers: queued, and the money arrives later by webhook.
    let asked: { virtualAccountId: string | null; accountNumber: string } | null = null;
    gateway.simulateIncomingTransfer = async (account) => {
      asked = account;
      return { outcome: 'Queued', sessionId: 'SIMQUEUED' };
    };
    const queued = await client.post('/api/Payments/fund-wallet', { amount: 700, transactionPin: PIN }, token);
    assert.equal(queued.status, 200, queued.text);
    assert.match(queued.body.message, /updates as soon as the payment provider confirms it/);
    assert.equal(asked!.accountNumber, BORROWER_WALLET);
    assert.equal(await balance(), before, 'nothing is credited until the webhook arrives');

    // As the Mock gateway answers: no provider, so the wallet is credited here.
    gateway.simulateIncomingTransfer = original;
    const local = await client.post('/api/Payments/fund-wallet', { amount: 700, transactionPin: PIN }, token);
    assert.equal(local.status, 200, local.text);
    assert.equal(await balance(), before + 700);

    // A refusal is reported, and nothing moves.
    gateway.simulateIncomingTransfer = async () => ({ outcome: 'Refused', reason: 'test_mode_only' });
    const refused = await client.post('/api/Payments/fund-wallet', { amount: 700, transactionPin: PIN }, token);
    assert.equal(refused.status, 400);
    assert.equal(await balance(), before + 700);
    gateway.simulateIncomingTransfer = original;
  });

  // ---- withdrawals --------------------------------------------------------------------------

  it('refunds a refused withdrawal straight away', async () => {
    nextTransfer = 'FAILED';
    const before = await balance();
    const reversalsBefore = await reversalCount();

    const reply = await withdraw(1_000);

    assert.equal(reply.body.success, false);
    assert.equal(await balance(), before);
    assert.equal((await reversalCount()) - reversalsBefore, 1);
  });

  it('keeps the wallet debited on an unknown outcome until the provider reports', async () => {
    nextTransfer = null;
    const before = await balance();
    const reversalsBefore = await reversalCount();

    const reply = await withdraw(1_000);
    const whilePending = await balance();
    const reversalsWhilePending = (await reversalCount()) - reversalsBefore;
    const report = await transferFailed(reply.body.data!.reference, 100_000);

    assert.equal(reply.body.success, true, 'the transfer may have gone; the user is told it is being processed');
    assert.match(reply.body.message, /being processed/);
    assert.equal(whilePending, before - 1_000);
    assert.equal(reversalsWhilePending, 0, 'nothing may be refunded on an unknown outcome');
    assert.equal(report.status, 200);
    assert.equal(await balance(), before);
  });

  it('reverses an accepted withdrawal that later fails', async () => {
    nextTransfer = 'PENDING';
    const before = await balance();

    const reply = await withdraw(2_500);
    const afterAccept = await balance();
    await transferFailed(reply.body.data!.reference, 250_000);

    assert.equal(reply.body.success, true);
    assert.equal(afterAccept, before - 2_500);
    assert.equal(await balance(), before);
  });

  it('refunds a refusal followed by a failure callback only once', async () => {
    nextTransfer = 'FAILED';
    const before = await balance();

    const reply = await withdraw(700);
    const reference = (await api.db.query<{ reference: string }>("select reference from wallet_transactions where type = 'Withdrawal' order by id desc limit 1")).rows[0]!.reference;
    await transferFailed(reference, 70_000);

    assert.equal(reply.body.success, false);
    assert.equal(await balance(), before);
    assert.equal(await rowsWithReference(`RVS-${reference}`), 1);
  });

  it('does not reverse a withdrawal whose reported amount disagrees', async () => {
    nextTransfer = 'PENDING';
    const before = await balance();

    const reply = await withdraw(300);
    const report = await transferFailed(reply.body.data!.reference, 999_999);

    assert.equal(report.status, 200, 'acknowledged - retrying will not make it match');
    assert.equal(await balance(), before - 300, 'a mismatched report needs a human, not a refund');
  });

  it('refuses to withdraw to an account the caller has not saved', async () => {
    const reply = await client.post('/api/Payments/transfer-to-bank', { accountNumber: '0123456789', bankCode: '058', amount: 100, transactionPin: PIN }, token);
    assert.equal(reply.status, 400);
    assert.match(reply.body.message, /Add this bank account/);
  });

  it('refuses amounts finer than a kobo before anything moves', async () => {
    const before = await balance();
    const reply = await client.post('/api/Payments/transfer-to-bank', { accountNumber: BORROWER_WALLET, bankCode: '058', amount: 10.005, transactionPin: PIN }, token);
    assert.equal(reply.status, 400);
    assert.equal(await balance(), before);
  });
});

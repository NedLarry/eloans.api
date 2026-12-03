import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { InstantlyGateway } from '../../src/payments/instantly.gateway.js';
import { configWith } from '../support/config.js';

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown> | null;
}

type Reply = { status: number; body?: unknown } | 'drop';

/**
 * An Instantly stand-in that answers each request with the next scripted reply, and records
 * what it was sent. Port of the C# InstantlyApiServiceTests' scripted handler, over real HTTP.
 */
describe('InstantlyGateway', () => {
  let server: Server;
  let gateway: InstantlyGateway;
  const replies: Reply[] = [];
  const seen: Seen[] = [];

  const reply = (...next: Reply[]) => replies.push(...next);

  before(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        seen.push({ method: req.method!, path: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : null });
        const next = replies.shift() ?? { status: 500 };
        if (next === 'drop') {
          req.socket.destroy();
          return;
        }
        res.writeHead(next.status, { 'content-type': 'application/json' });
        res.end(next.body === undefined ? '' : JSON.stringify(next.body));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    gateway = new InstantlyGateway(
      configWith({ INSTANTLY_BASE_URL: `http://127.0.0.1:${port}`, INSTANTLY_SECRET_KEY: 'sk_test_unit', INSTANTLY_TIMEOUT_SECONDS: '5' }),
    );
  });

  after(() => new Promise<void>((done) => server.close(() => done())));

  beforeEach(() => {
    replies.length = 0;
    seen.length = 0;
  });

  const account = (overrides: Record<string, unknown> = {}) => ({
    id: '6f1c2c6e-7a4e-4b8a-9e0e-1c2d3e4f5a6b',
    accountReference: 'user-1',
    customerName: 'Chidi Okeke',
    accountName: 'eLoans/Chidi Okeke',
    accountNumber: '9990000017',
    bankName: 'Instantly Test Bank',
    currency: 'NGN',
    status: 'Active',
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  });

  const transfer = (status: string, failureReason: string | null = null) => ({
    id: '0b3e6c1a-3f0d-4d5e-8a1b-2c3d4e5f6a7b',
    amount: 150_050,
    fee: 5_000,
    reference: 'WDR-1',
    status,
    failureReason,
    createdAt: '2026-12-01T10:00:00.000Z',
  });

  it('requests a virtual account under the user id, with the secret key', async () => {
    reply({ status: 201, body: account() });

    const result = await gateway.createVirtualAccount('Chidi Okeke', 'user-1', 'chidi@baboon.test');

    assert.equal(seen[0]!.path, '/api/virtual-accounts');
    assert.equal(seen[0]!.headers.authorization, 'Bearer sk_test_unit');
    assert.deepEqual(seen[0]!.body, { accountReference: 'user-1', customerName: 'Chidi Okeke', customerEmail: 'chidi@baboon.test' });
    assert.equal(result?.data.bankAccountNumber, '9990000017');
    assert.equal(result?.data.accountHolderId, account().id, 'the Instantly id is kept, so a simulated credit can name it');
    assert.equal(result?.data.bankName, 'Instantly Test Bank');
  });

  it('returns the same account when re-run for the same user', async () => {
    reply({ status: 200, body: account() });
    assert.equal((await gateway.createVirtualAccount('Chidi Okeke', 'user-1'))?.data.bankAccountNumber, '9990000017');
  });

  it('gives a renamed user their existing account', async () => {
    reply({ status: 409, body: { code: 'account_reference_in_use' } }, { status: 200, body: account() });

    const result = await gateway.createVirtualAccount('Chidi Okeke-Eze', 'user-1');

    assert.equal(seen[1]!.path, '/api/virtual-accounts/by-reference/user-1');
    assert.equal(result?.data.bankAccountNumber, '9990000017');
  });

  it('returns null on an outage, so the provisioning job retries the user', async () => {
    reply({ status: 503 });
    assert.equal(await gateway.createVirtualAccount('Chidi Okeke', 'user-1'), null);
  });

  it('maps the bank list onto the shape the client already reads', async () => {
    reply({ status: 200, body: [{ code: '058', name: 'Guaranty Trust Bank', type: 'commercial' }] });

    const banks = await gateway.getBanks();

    assert.equal(seen[0]!.path, '/api/banks?currency=NGN');
    assert.deepEqual(banks?.data, [{ name: 'Guaranty Trust Bank', code: '058', nipCode: '058' }]);
    assert.equal(banks?.status, true);
  });

  it("returns the bank's name for an account", async () => {
    reply({ status: 200, body: { bankCode: '058', bankName: 'GTBank', accountNumber: '0123456789', accountName: 'TEST ACCOUNT 6789' } });
    assert.equal((await gateway.lookupAccountName('0123456789', '058'))?.data?.accountName, 'TEST ACCOUNT 6789');
  });

  it('treats an account the bank does not know as a definite no', async () => {
    reply({ status: 400, body: { code: 'account_not_found', detail: 'The bank has no account with that number.' } });

    const lookup = await gateway.lookupAccountName('0000000000', '058');

    assert.equal(lookup?.data, null);
    assert.equal(lookup?.description, 'The bank has no account with that number.');
  });

  it('sends a withdrawal in kobo under its own reference, as the idempotency key', async () => {
    reply({ status: 202, body: transfer('Pending') });

    const result = await gateway.transferFromSubAccount('0123456789', '058', 1500.5, 'Rent', 'WDR-1');

    assert.equal(seen[0]!.path, '/api/transfers');
    assert.equal(seen[0]!.headers['idempotency-key'], 'WDR-1');
    assert.deepEqual(seen[0]!.body, { bankCode: '058', accountNumber: '0123456789', amount: 150_050, reference: 'WDR-1', reason: 'Rent' });
    assert.equal(result?.data?.status, 'PENDING');
    assert.equal(result?.data?.amount, '1500.50');
  });

  it('refuses a withdrawal with no reference before anything is sent', async () => {
    await assert.rejects(() => gateway.transferFromSubAccount('0123456789', '058', 10, null, ''));
    assert.equal(seen.length, 0);
  });

  it('refuses amounts finer than a kobo rather than rounding them', async () => {
    await assert.rejects(() => gateway.transferFromSubAccount('0123456789', '058', 10.005, null, 'WDR-2'));
    assert.equal(seen.length, 0);
  });

  for (const [status, code] of [
    [400, 'account_not_found'],
    [409, 'insufficient_balance'],
  ] as const) {
    it(`reports a ${status} ${code} as FAILED, so the caller refunds`, async () => {
      reply({ status, body: { code, detail: 'refused' } });
      assert.equal((await gateway.transferFromSubAccount('0123456789', '058', 10, null, 'WDR-3'))?.data?.status, 'FAILED');
    });
  }

  for (const status of [500, 502, 503, 429]) {
    it(`treats a ${status} as unknown, not failed`, async () => {
      reply({ status });
      assert.equal(await gateway.transferFromSubAccount('0123456789', '058', 10, null, 'WDR-4'), null);
    });
  }

  it('treats a dropped connection as unknown, not failed', async () => {
    reply('drop');
    assert.equal(await gateway.transferFromSubAccount('0123456789', '058', 10, null, 'WDR-5'), null);
  });

  for (const [instantlyStatus, expected] of [
    ['Succeeded', 'SUCCESS'],
    ['Failed', 'FAILED'],
    ['Processing', 'PENDING'],
  ] as const) {
    it(`reports the existing transfer (${instantlyStatus}) when a retry is seen as a duplicate`, async () => {
      reply({ status: 422, body: { code: 'idempotency_key_reused' } }, { status: 200, body: transfer(instantlyStatus, instantlyStatus === 'Failed' ? 'Account closed' : null) });

      const result = await gateway.transferFromSubAccount('0123456789', '058', 10, null, 'WDR-1');

      assert.equal(seen[1]!.path, '/api/transfers/verify/WDR-1');
      assert.equal(result?.data?.status, expected);
    });
  }

  it("simulates a transfer into the wallet's virtual account, in kobo", async () => {
    reply({ status: 201, body: { id: 'credit-1' } });

    const result = await gateway.simulateIncomingTransfer({ virtualAccountId: account().id, accountNumber: '9990000017' }, 2500.25, 'Top-up');

    assert.equal(result.outcome, 'Queued');
    assert.equal(seen[0]!.path, `/api/virtual-accounts/${account().id}/simulate-credit`);
    assert.equal(seen[0]!.body!.amount, 250_025);
    assert.equal(seen[0]!.body!.narration, 'Top-up');
    assert.match(String(seen[0]!.body!.sessionId), /^SIM/);
  });

  it('refuses to simulate for a wallet with no Instantly account, without calling out', async () => {
    const result = await gateway.simulateIncomingTransfer({ virtualAccountId: null, accountNumber: '9031000001' }, 100, null);
    assert.equal(result.outcome, 'Refused');
    assert.equal(seen.length, 0);
  });

  it("reports Instantly's refusal of a simulation (live mode)", async () => {
    reply({ status: 400, body: { code: 'test_mode_only', detail: 'Credits can only be simulated in test mode.' } });
    const result = await gateway.simulateIncomingTransfer({ virtualAccountId: account().id, accountNumber: '9990000017' }, 100, null);
    assert.deepEqual(result, { outcome: 'Refused', reason: 'Credits can only be simulated in test mode.' });
  });
});

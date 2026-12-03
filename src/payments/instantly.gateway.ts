import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { errorMessage } from '../common/errors.js';
import { Money } from '../common/money.js';
import { AppConfig } from '../config/app-config.js';
import {
  PaymentGateway,
  type BankNameLookupResponse,
  type BanksLookup,
  type SimulatedCredit,
  type TransferResponse,
  type VirtualAccountResponse,
} from './payment-gateway.js';

/** Fails at start-up rather than on the first customer's withdrawal. */
export function validateInstantlyConfig(config: AppConfig): void {
  const { baseUrl, secretKey, webhookSecret } = config.instantly;
  const problems: string[] = [];

  try {
    new URL(baseUrl);
  } catch {
    problems.push('INSTANTLY_BASE_URL must be an absolute URL');
  }
  if (!secretKey.startsWith('sk_test_') && !secretKey.startsWith('sk_live_')) {
    problems.push('INSTANTLY_SECRET_KEY must be an Instantly secret key (sk_test_… or sk_live_…)');
  }
  if (!webhookSecret.startsWith('whsec_')) {
    problems.push('INSTANTLY_WEBHOOK_SECRET must be the whsec_… secret Instantly issued for the webhook endpoint');
  }

  if (problems.length > 0) {
    throw new Error(
      `PAYMENT_PROVIDER is Instantly but it is not configured: ${problems.join('; ')}. ` +
        'Locally, run `npm run instantly:setup` against a running Instantly.gateway.api, or set PAYMENT_PROVIDER=Mock to work offline.',
    );
  }
}

/** Exact conversion: the wallet never holds fractions of a kobo, and none may be rounded away. */
export function toKobo(naira: number | string): number {
  const kobo = new Money(naira).times(100);
  if (!kobo.isInteger()) {
    throw new RangeError(`${naira} has more than two decimal places.`);
  }
  if (kobo.abs().gt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${naira} is too large to transfer.`);
  }
  return kobo.toNumber();
}

interface InstantlyVirtualAccount {
  id: string;
  accountReference: string;
  customerName: string;
  accountName: string;
  accountNumber: string;
  bankName: string;
  currency: string;
  status: string;
  createdAt: string;
}

interface InstantlyBank {
  code: string;
  name: string;
}

interface InstantlyResolvedAccount {
  accountNumber: string;
  accountName: string;
}

interface InstantlyTransfer {
  id: string;
  amount: number;
  fee: number;
  reference: string;
  status: string;
  failureReason?: string | null;
  createdAt: string;
}

interface InstantlyProblem {
  title?: string;
  detail?: string;
  code?: string;
}

/**
 * The PaymentGateway backed by the Instantly payment gateway (Instantly.gateway.api). The
 * provider whenever PAYMENT_PROVIDER is Instantly, which is the default.
 *
 * - Virtual accounts are keyed by the user id, so re-running the wallet job returns the
 *   account already issued.
 * - Money paid in arrives as the `virtual_account.credited` webhook.
 * - Withdrawals are transfers keyed by this app's withdrawal reference; Instantly accepts them
 *   and reports the outcome later as `transfer.success` / `transfer.failed`.
 * - Amounts cross the boundary in kobo.
 */
@Injectable()
export class InstantlyGateway extends PaymentGateway {
  private readonly logger = new Logger(InstantlyGateway.name);

  constructor(private readonly config: AppConfig) {
    super();
  }

  private request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${this.config.instantly.secretKey}`);
    headers.set('accept', 'application/json');
    if (init.body) headers.set('content-type', 'application/json');

    return fetch(new URL(path, this.config.instantly.baseUrl), {
      ...init,
      headers,
      signal: AbortSignal.timeout(this.config.instantly.timeoutSeconds * 1000),
    });
  }

  async createVirtualAccount(
    accountName: string,
    accountReference?: string | null,
    accountEmail?: string | null,
  ): Promise<VirtualAccountResponse | null> {
    // Without a stable reference a retry would issue a second account.
    const reference = accountReference || `anon-${randomUUID().replace(/-/g, '')}`;

    try {
      const response = await this.request('/api/virtual-accounts', {
        method: 'POST',
        body: JSON.stringify({ accountReference: reference, customerName: accountName, customerEmail: accountEmail ?? null }),
      });

      if (response.status === 201 || response.status === 200) {
        return toVirtualAccount((await response.json()) as InstantlyVirtualAccount);
      }

      // The reference already has an account but the name differs (the user renamed
      // themselves between attempts). That account is still theirs.
      if (response.status === 409) {
        const existing = await this.request(`/api/virtual-accounts/by-reference/${encodeURIComponent(reference)}`);
        if (existing.ok) {
          return toVirtualAccount((await existing.json()) as InstantlyVirtualAccount);
        }
      }

      this.logger.error(`Instantly refused to create a virtual account for ${reference}: ${response.status} ${await detail(response)}`);
      return null;
    } catch (error) {
      // The wallet job retries users whose wallet is not created yet, so null is picked up again.
      this.logger.error(`Could not create an Instantly virtual account for ${reference}: ${errorMessage(error)}`);
      return null;
    }
  }

  async getBanks(): Promise<BanksLookup | null> {
    try {
      const response = await this.request('/api/banks?currency=NGN');
      if (!response.ok) {
        this.logger.error(`Could not list banks from Instantly: ${response.status}`);
        return null;
      }

      const banks = ((await response.json()) as InstantlyBank[] | null) ?? [];
      return {
        code: '00',
        description: 'Success',
        message: 'Banks retrieved',
        status: true,
        data: banks.map((b) => ({ name: b.name, code: b.code, nipCode: b.code })),
      };
    } catch (error) {
      this.logger.error(`Could not list banks from Instantly: ${errorMessage(error)}`);
      return null;
    }
  }

  async lookupAccountName(accountNumber: string, bankCode: string): Promise<BankNameLookupResponse | null> {
    try {
      const response = await this.request(
        `/api/banks/resolve?bankCode=${encodeURIComponent(bankCode)}&accountNumber=${encodeURIComponent(accountNumber)}`,
      );

      if (response.ok) {
        const account = (await response.json()) as InstantlyResolvedAccount;
        return { code: '00', description: 'Success', data: { accountNumber: account.accountNumber, accountName: account.accountName } };
      }

      // The bank answered: no such account (or bank). Definite, not an outage.
      if (response.status === 400) {
        return { code: '99', description: await detail(response), data: null };
      }

      this.logger.error(`Instantly account lookup failed: ${response.status} ${await detail(response)}`);
      return null;
    } catch (error) {
      this.logger.error(`Could not reach Instantly for an account lookup: ${errorMessage(error)}`);
      return null;
    }
  }

  async transferFromSubAccount(
    destinationAccountNumber: string,
    bankCode: string,
    amount: number,
    narration: string | null,
    reference: string,
  ): Promise<TransferResponse | null> {
    if (!reference) {
      // Without the withdrawal's reference the transfer cannot be retried safely, and its
      // webhook could not be matched to the withdrawal it pays.
      throw new Error('Instantly transfers need the withdrawal reference.');
    }

    const kobo = toKobo(amount);

    try {
      const response = await this.request('/api/transfers', {
        method: 'POST',
        headers: { 'Idempotency-Key': reference },
        body: JSON.stringify({
          bankCode,
          accountNumber: destinationAccountNumber,
          amount: kobo,
          reference,
          reason: narration && narration.trim() !== '' ? narration : null,
        }),
      });

      if (response.status === 202 || response.status === 201 || response.status === 200) {
        return toTransfer((await response.json()) as InstantlyTransfer, reference);
      }

      if (response.status === 400 || response.status === 409 || response.status === 422) {
        const problem = await readProblem(response);

        // Refused before anything was sent - a bad account, an unknown bank, or not enough
        // float at Instantly. The caller refunds.
        if (response.status === 400 || problem.code === 'insufficient_balance') {
          if (problem.code === 'insufficient_balance') {
            this.logger.error(`Instantly refused withdrawal ${reference}: the platform's balance at Instantly is too low. Top up the float`);
          }
          return refused(reference, problem.detail ?? problem.title ?? 'Transfer refused');
        }

        // Seen before (a retry with a different body): report the transfer that exists.
        const existing = await this.request(`/api/transfers/verify/${encodeURIComponent(reference)}`);
        if (existing.ok) {
          return toTransfer((await existing.json()) as InstantlyTransfer, reference);
        }
      }

      // 5xx, 429, or a duplicate we could not look up: whether Instantly took the transfer is
      // unknown, so this must not be reported as a failure.
      this.logger.error(`Instantly transfer ${reference} had no definitive answer: ${response.status}`);
      return null;
    } catch (error) {
      this.logger.error(`Instantly transfer ${reference} had no definitive answer: ${errorMessage(error)}`);
      return null;
    }
  }

  /**
   * Test mode only: asks Instantly to behave as if the customer had sent a bank transfer. The
   * credit then comes back as a signed `virtual_account.credited` webhook, exactly like a real
   * one, so a local deposit exercises the whole money-in path.
   */
  async simulateIncomingTransfer(
    account: { virtualAccountId: string | null; accountNumber: string },
    amount: number,
    narration: string | null,
  ): Promise<SimulatedCredit> {
    if (!account.virtualAccountId) {
      return { outcome: 'Refused', reason: 'This wallet has no Instantly virtual account to pay into.' };
    }

    const sessionId = `SIM${randomUUID().replace(/-/g, '').slice(0, 24).toUpperCase()}`;

    try {
      const response = await this.request(`/api/virtual-accounts/${encodeURIComponent(account.virtualAccountId)}/simulate-credit`, {
        method: 'POST',
        body: JSON.stringify({
          amount: toKobo(amount),
          sessionId,
          senderName: 'Simulated sender',
          narration: narration && narration.trim() !== '' ? narration : 'Simulated bank transfer',
        }),
      });

      if (response.status === 201 || response.status === 200) {
        return { outcome: 'Queued', sessionId };
      }

      return { outcome: 'Refused', reason: await detail(response) };
    } catch (error) {
      this.logger.error(`Could not simulate a transfer into ${account.accountNumber}: ${errorMessage(error)}`);
      return { outcome: 'Refused', reason: 'Instantly could not be reached.' };
    }
  }
}

function toVirtualAccount(account: InstantlyVirtualAccount): VirtualAccountResponse {
  return {
    code: '00',
    description: 'Success',
    data: {
      createdAt: new Date(account.createdAt).toISOString(),
      accountHolderId: String(account.id),
      accountRef: account.accountReference,
      accountName: account.customerName,
      bankAccountName: account.accountName,
      bankAccountNumber: account.accountNumber,
      bankName: account.bankName,
      currency: account.currency,
      callbackUrl: '',
      expired: account.status !== 'Active',
    },
  };
}

function toTransfer(transfer: InstantlyTransfer, reference: string): TransferResponse {
  const status = transfer.status === 'Succeeded' ? 'SUCCESS' : transfer.status === 'Failed' ? 'FAILED' : 'PENDING';

  return {
    code: status === 'FAILED' ? '99' : '00',
    description: status === 'FAILED' ? (transfer.failureReason ?? 'Transfer failed') : 'Accepted',
    data: {
      id: String(transfer.id),
      amount: new Money(transfer.amount).dividedBy(100).toFixed(2),
      fee: Math.trunc(transfer.fee / 100),
      status,
      type: 'transfer',
      source: 'instantly',
      timeCreated: new Date(transfer.createdAt).toISOString(),
      meta: { merchantTxRef: reference },
    },
  };
}

function refused(reference: string, reason: string): TransferResponse {
  return { code: '99', description: reason, data: { status: 'FAILED', meta: { merchantTxRef: reference } } };
}

async function readProblem(response: Response): Promise<InstantlyProblem> {
  try {
    return ((await response.clone().json()) as InstantlyProblem | null) ?? {};
  } catch {
    return {};
  }
}

async function detail(response: Response): Promise<string> {
  const problem = await readProblem(response);
  return problem.detail ?? problem.title ?? (response.statusText || 'no detail');
}

// The payment-provider seam (INombaApiService in the C# API). Two implementations: Instantly
// (the gateway in Instantly.gateway.api - the provider) and Mock (offline, for tests). Both
// answer in the shapes the client already receives (bank list, transfer provider response),
// which began as Nomba's response DTOs; property names are kept exactly.

export interface VirtualAccountData {
  createdAt: string;
  accountHolderId: string | null;
  accountRef: string | null;
  bvn?: string | null;
  accountName: string | null;
  currency: string | null;
  bankName: string | null;
  bankAccountNumber: string | null;
  bankAccountName: string | null;
  callbackUrl: string | null;
  expired: boolean;
}

export interface VirtualAccountResponse {
  code: string;
  description: string;
  data: VirtualAccountData;
}

export interface BankInfo {
  name: string;
  code: string;
  nipCode?: unknown;
  logo?: string | null;
}

export interface BanksLookup {
  code: string;
  description: string;
  message: string;
  status: boolean;
  data: BankInfo[];
}

export interface BankNameLookupResponse {
  code: string;
  description: string;
  data: { accountNumber: string; accountName: string } | null;
}

export interface TransferMeta {
  merchantTxRef?: string | null;
  [key: string]: unknown;
}

export interface TransferData {
  amount?: string | null;
  meta?: TransferMeta | null;
  fee?: number;
  timeCreated?: string | null;
  id?: string | null;
  type?: string | null;
  /** SUCCESS, PENDING or FAILED. */
  status: string | null;
  source?: string | null;
  [key: string]: unknown;
}

export interface TransferResponse {
  code: string;
  description: string;
  data: TransferData | null;
}

/** What a simulated incoming bank transfer (test mode only) did. */
export type SimulatedCredit =
  /** The provider accepted it and will report it by webhook, like any real transfer. */
  | { outcome: 'Queued'; sessionId: string }
  /** No provider to report it (Mock): the caller credits the wallet itself. */
  | { outcome: 'CreditLocally'; sessionId: string }
  | { outcome: 'Refused'; reason: string };

/**
 * The provider operations the app relies on.
 *
 * Every method returns null when the provider could not be reached or answered with an error;
 * callers treat null as "unknown" and retry or reconcile rather than assume an outcome.
 */
export abstract class PaymentGateway {
  /**
   * Issues a virtual account. `accountReference` is a stable id for the holder (their user id):
   * with it, asking again returns the account already issued instead of a second one, which is
   * what makes the wallet-provisioning job safe to re-run after a crash.
   */
  abstract createVirtualAccount(
    accountName: string,
    accountReference?: string | null,
    accountEmail?: string | null,
  ): Promise<VirtualAccountResponse | null>;

  abstract getBanks(): Promise<BanksLookup | null>;

  abstract lookupAccountName(accountNumber: string, bankCode: string): Promise<BankNameLookupResponse | null>;

  /**
   * Sends money to a bank account. `data.status === 'FAILED'` is a definite refusal: nothing was
   * sent, and the caller refunds. null means the outcome is unknown (timeout, provider error) -
   * the money may have left, so the caller must NOT refund on null.
   *
   * `reference` is this app's withdrawal reference, sent as the provider's idempotency key so a
   * retried call cannot pay twice and a later callback names the withdrawal.
   */
  abstract transferFromSubAccount(
    destinationAccountNumber: string,
    bankCode: string,
    amount: number,
    narration: string | null,
    reference: string,
  ): Promise<TransferResponse | null>;

  /**
   * Test mode only: behaves as if someone had paid `amount` naira into the virtual account by
   * bank transfer. With Instantly the money then arrives through the real webhook path.
   */
  abstract simulateIncomingTransfer(
    account: { virtualAccountId: string | null; accountNumber: string },
    amount: number,
    narration: string | null,
  ): Promise<SimulatedCredit>;
}

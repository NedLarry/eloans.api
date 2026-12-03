import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  PaymentGateway,
  type BankInfo,
  type BankNameLookupResponse,
  type BanksLookup,
  type SimulatedCredit,
  type TransferResponse,
  type VirtualAccountResponse,
} from './payment-gateway.js';

/** Marks every generated reference, so mock money is obvious in the ledger. */
const MOCK_PREFIX = 'MOCK';

const BANKS: BankInfo[] = [
  { name: 'Access Bank', code: '044' },
  { name: 'Guaranty Trust Bank', code: '058' },
  { name: 'United Bank for Africa', code: '033' },
  { name: 'Zenith Bank', code: '057' },
  { name: 'First Bank of Nigeria', code: '011' },
  { name: 'Kuda Microfinance Bank', code: '090267' },
  { name: 'Opay', code: '999992' },
  { name: 'Baboon Test Bank', code: '000' },
];

/**
 * Stable ten-digit account number for a name - hashing rather than a counter, so it does not
 * depend on the order accounts happen to be created in. Same derivation as the C# mock, so a
 * name maps to the same number in both.
 */
export function deterministicAccountNumber(accountName: string | null | undefined): string {
  const hash = createHash('sha256').update(accountName ?? '', 'utf8').digest();
  const number = hash.readUInt32LE(0) % 100_000_000;
  return `90${String(number).padStart(8, '0')}`;
}

/**
 * A stand-in for the Instantly gateway that answers locally. Selected by PAYMENT_PROVIDER=Mock
 * (the e2e tests do) so the whole platform runs with no credentials and no network: wallets are created at
 * registration, the bank picker is populated, and withdrawals succeed. Deterministic, so a
 * seeded database and a test both stay reproducible.
 */
@Injectable()
export class MockPaymentGateway extends PaymentGateway {
  private readonly logger = new Logger('MockGateway');

  /**
   * Keyed on the holder's stable reference (their user id) when given, falling back to the
   * name. The C# mock hashed the name only, so two users with the same name shared an account
   * number - which the one-wallet-per-number constraint here would refuse.
   */
  async createVirtualAccount(accountName: string, accountReference?: string | null): Promise<VirtualAccountResponse> {
    const accountNumber = deterministicAccountNumber(accountReference || accountName);
    this.logger.log(`created virtual account ${accountNumber} for ${accountName}`);

    return {
      code: '00',
      description: 'Success',
      data: {
        createdAt: new Date().toISOString(),
        accountHolderId: `${MOCK_PREFIX}-${accountNumber}`,
        accountRef: `${MOCK_PREFIX.toLowerCase()}_${randomUUID().replace(/-/g, '')}`.slice(0, 24),
        accountName,
        bankAccountName: accountName,
        bankAccountNumber: accountNumber,
        bankName: 'Baboon Test Bank',
        currency: 'NGN',
        callbackUrl: '',
        expired: false,
      },
    };
  }

  async getBanks(): Promise<BanksLookup> {
    return { code: '00', description: 'Success', message: 'Banks retrieved', status: true, data: BANKS };
  }

  /**
   * Any well-formed account resolves. The one rule kept is the shape check - that is what
   * catches a typo in testing.
   */
  async lookupAccountName(accountNumber: string, bankCode: string): Promise<BankNameLookupResponse> {
    if (!accountNumber || !/^[0-9]{10}$/.test(accountNumber)) {
      this.logger.warn(`rejecting malformed account number ${accountNumber}`);
      return { code: '99', description: 'Account number must be 10 digits', data: null };
    }

    const bank = BANKS.find((b) => b.code === bankCode)?.name ?? 'Unknown Bank';
    return { code: '00', description: 'Success', data: { accountNumber, accountName: `Test Account (${bank})` } };
  }

  async transferFromSubAccount(
    destinationAccountNumber: string,
    bankCode: string,
    amount: number,
    narration: string | null,
    reference: string,
  ): Promise<TransferResponse> {
    this.logger.log(`transferred ${amount} to ${destinationAccountNumber} at bank ${bankCode}: ${narration ?? ''}`);

    return {
      code: '00',
      description: 'Success',
      data: {
        amount: amount.toFixed(2),
        fee: 0,
        timeCreated: new Date().toISOString(),
        id: `${MOCK_PREFIX}-${randomUUID().replace(/-/g, '')}`.slice(0, 24),
        type: 'transfer',
        status: 'SUCCESS',
        source: 'wallet',
        meta: { merchantTxRef: reference },
      },
    };
  }

  /** There is no provider to send a webhook, so the caller credits the wallet directly. */
  async simulateIncomingTransfer(): Promise<SimulatedCredit> {
    return { outcome: 'CreditLocally', sessionId: `SIM-${randomUUID().replace(/-/g, '')}`.slice(0, 24) };
  }
}

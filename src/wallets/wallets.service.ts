import { Injectable, Logger } from '@nestjs/common';
import { fail, ok, type BaseResponse } from '../common/base-response.js';
import { ConcurrencyError, errorMessage, isUniqueViolation } from '../common/errors.js';
import { formatN2, money, toNumber, type MoneyLike } from '../common/money.js';
import { RequestContext } from '../common/request-context.js';
import { WalletTransactionType } from '../domain/domain.js';
import type { Wallet } from '../generated/prisma/client.js';
import { toWalletDto, type WalletDto } from '../loans/loan-mappings.js';
import { PaymentGateway, type TransferResponse } from '../payments/payment-gateway.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TransactionReference } from './transaction-reference.js';
import type { FundMyWalletDto, ProviderCredit, TransferToBankDto, WithdrawalFailure } from './wallet.dto.js';
import { WalletLedgerService } from './wallet-ledger.service.js';

export interface TransferResultDto {
  reference: string;
  amount: number;
  walletBalance: number;
  providerResponse?: TransferResponse | null;
}

/** The message the Instantly webhook treats as permanent: retrying will not make it exist. */
export const UNKNOWN_WITHDRAWAL = 'Unknown withdrawal';

const WALLET_BUSY = 'That wallet was being used by another payment. Please try again.';
const WALLET_BUSY_CALLBACK = 'That wallet was being used by another payment. Please retry this callback.';

@Injectable()
export class WalletsService {
  private readonly logger = new Logger(WalletsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: WalletLedgerService,
    private readonly gateway: PaymentGateway,
    private readonly context: RequestContext,
  ) {}

  private walletWithAccount(where: { userId: string } | { walletIdentifier: string } | { id: number }) {
    return this.prisma.wallet.findUnique({ where: where as { id: number }, include: { walletAccount: true } });
  }

  /** The caller's own wallet: balance plus the virtual account to pay into. */
  async myWallet(): Promise<BaseResponse<WalletDto>> {
    try {
      const userId = this.context.userId;
      const wallet = userId ? await this.walletWithAccount({ userId }) : null;

      // Not an error: sign-up creates the wallet in the background, so a brand-new user can
      // legitimately get here before it lands.
      if (!wallet) return fail('Your wallet is still being set up. Try again in a few minutes.');

      return ok('Wallet retrieved successfully', toWalletDto(wallet));
    } catch (error) {
      this.logger.error(`Error retrieving wallet: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving your wallet');
    }
  }

  /**
   * A payment landing on a user's virtual account, reported by the provider. Idempotent on the
   * provider's reference, because providers retry and a retried credit is free money.
   */
  async creditFromProvider(request: ProviderCredit): Promise<BaseResponse<WalletDto>> {
    try {
      if (!(request.amount > 0)) return fail('A funding amount must be greater than zero.');

      const wallet = await this.walletWithAccount({ walletIdentifier: request.bankAccountNumber });
      if (!wallet) {
        this.logger.warn(`Funding callback for unknown account ${request.bankAccountNumber}`);
        return fail('Wallet not found');
      }

      const reference = request.reference && request.reference.trim() !== '' ? request.reference.trim() : TransactionReference.forFunding();

      if (await this.referenceExists(reference)) {
        this.logger.log(`Funding callback ${reference} already applied, ignoring the retry`);
        return ok('Wallet already funded for this reference', toWalletDto(wallet));
      }

      try {
        await this.prisma.inTransaction((tx) =>
          this.ledger.credit(tx, wallet, request.amount, WalletTransactionType.Funding, reference, request.narration ?? 'Wallet funding'),
        );
      } catch (error) {
        // Two deliveries of the same payment raced past the check above; the unique
        // reference let exactly one through.
        if (isUniqueViolation(error)) {
          const fresh = await this.walletWithAccount({ id: wallet.id });
          return ok('Wallet already funded for this reference', toWalletDto(fresh ?? wallet));
        }
        throw error;
      }

      this.logger.log(`Wallet ${request.bankAccountNumber} funded with ${request.amount}, ref ${reference}`);
      return ok('Wallet funded successfully', toWalletDto(wallet));
    } catch (error) {
      if (error instanceof ConcurrencyError) {
        this.logger.warn(`Concurrent wallet update while funding ${request.bankAccountNumber}`);
        return fail(WALLET_BUSY_CALLBACK);
      }
      this.logger.error(`Error funding wallet ${request.bankAccountNumber}: ${errorMessage(error)}`);
      return fail('An error occurred while funding the wallet');
    }
  }

  /**
   * Pays into the caller's own wallet as if from a bank, confirmed with their PIN. The wallet
   * comes from the caller's identity, never the request, so it can only ever fund their own.
   *
   * With Instantly the gateway is asked to simulate a transfer into the wallet's virtual
   * account; the money arrives by the signed `virtual_account.credited` webhook a few seconds
   * later, so the ledger here never holds money Instantly does not. With Mock there is no
   * provider to report it, so the wallet is credited directly.
   */
  async fundMyWallet(request: FundMyWalletDto): Promise<BaseResponse<WalletDto>> {
    try {
      if (!(request.amount > 0)) return fail('Enter an amount greater than zero.');

      const userId = this.context.userId;
      const wallet = userId ? await this.walletWithAccount({ userId }) : null;
      if (!wallet) return fail('Your wallet is not ready yet.');

      const narration = request.narration ?? 'Wallet funding';
      const simulated = await this.gateway.simulateIncomingTransfer(
        { virtualAccountId: wallet.walletAccount?.accountHolderId ?? null, accountNumber: wallet.walletIdentifier },
        request.amount,
        narration,
      );

      if (simulated.outcome === 'Refused') {
        this.logger.warn(`Instantly refused a simulated transfer into ${wallet.walletIdentifier}: ${simulated.reason}`);
        return fail(`The payment provider refused the transfer: ${simulated.reason}`);
      }

      if (simulated.outcome === 'Queued') {
        this.logger.log(`Simulated transfer of ${request.amount} into ${wallet.walletIdentifier} sent to Instantly, session ${simulated.sessionId}`);
        return ok('Transfer sent to your account. Your balance updates as soon as the payment provider confirms it.', toWalletDto(wallet));
      }

      await this.prisma.inTransaction((tx) =>
        this.ledger.credit(tx, wallet, request.amount, WalletTransactionType.Funding, simulated.sessionId, narration),
      );

      this.logger.log(`Wallet funded with ${request.amount} for ${this.context.email}, ref ${simulated.sessionId}`);
      return ok('Wallet funded successfully', toWalletDto(wallet));
    } catch (error) {
      if (error instanceof ConcurrencyError) return fail(WALLET_BUSY);
      this.logger.error(`Error funding wallet for ${this.context.email}: ${errorMessage(error)}`);
      return fail('An error occurred while funding your wallet');
    }
  }

  /**
   * Withdraws from the caller's wallet to one of their saved bank accounts.
   *
   * The debit is committed BEFORE the provider is called: a transfer that succeeds upstream
   * while the debit is uncommitted is money out with the balance intact. A definite refusal
   * then refunds, which is recoverable - the reverse is not. An unknown outcome leaves the
   * debit standing until the provider's callback reports.
   */
  async transferToBank(request: TransferToBankDto): Promise<BaseResponse<TransferResultDto>> {
    try {
      if (!(request.amount > 0)) return fail('Enter an amount greater than zero.');

      const userId = this.context.userId;
      const wallet = userId ? await this.prisma.wallet.findUnique({ where: { userId } }) : null;
      if (!wallet) return fail('Your wallet is not ready yet.');

      if (money(wallet.balance).lt(money(request.amount))) {
        return fail(`Your wallet balance of ${formatN2(wallet.balance)} does not cover ${formatN2(request.amount)}.`);
      }

      // Only a bank account the caller has saved: otherwise this moves a compromised account's
      // balance anywhere at all.
      const isOwnBank = (await this.prisma.bank.count({ where: { userId: wallet.userId, accountNumber: request.accountNumber } })) > 0;
      if (!isOwnBank) return fail('Add this bank account to your profile before withdrawing to it.');

      const reference = TransactionReference.forWithdrawal();

      await this.prisma.inTransaction((tx) =>
        this.ledger.debit(
          tx,
          wallet,
          request.amount,
          WalletTransactionType.Withdrawal,
          reference,
          request.narration ?? `Withdrawal to ${request.accountNumber}`,
        ),
      );

      let transfer: TransferResponse | null;
      try {
        transfer = await this.gateway.transferFromSubAccount(
          request.accountNumber,
          request.bankCode,
          request.amount,
          request.narration ?? null,
          reference,
        );
      } catch (error) {
        // The gateway only throws before anything is sent (a malformed request), so this
        // is a definite refusal.
        this.logger.error(`Withdrawal ${reference} was not sent: ${errorMessage(error)}`);
        transfer = { code: '99', description: errorMessage(error), data: { status: 'FAILED' } };
      }

      if (!transfer) {
        // Unknown outcome - the money may already have left, so refunding could pay out twice.
        this.logger.error(
          `Withdrawal ${reference} of ${request.amount} to ${request.accountNumber} has no definitive provider answer; ` +
            'left debited pending the provider callback. RECONCILE if none arrives.',
        );
        return ok('Your transfer is being processed. If it does not go through, the money will be returned to your wallet.', {
          reference,
          amount: request.amount,
          walletBalance: toNumber(wallet.balance),
        });
      }

      if (transfer.data?.status === 'FAILED') {
        // A definite refusal: nothing was sent, so the money goes straight back.
        await this.refund(wallet, request.amount, reference, transfer.description);
        return fail('The transfer could not be completed. Your wallet has not been debited.');
      }

      const completed = transfer.data?.status === 'SUCCESS';
      this.logger.log(`Withdrawal ${reference} of ${request.amount} to ${request.accountNumber} for ${this.context.email}: ${transfer.data?.status}`);

      return ok(completed ? 'Transfer to bank initiated successfully.' : 'Transfer to bank initiated; the bank will confirm it shortly.', {
        reference,
        amount: request.amount,
        walletBalance: toNumber(wallet.balance),
        providerResponse: transfer,
      });
    } catch (error) {
      if (error instanceof ConcurrencyError) return fail(WALLET_BUSY);
      this.logger.error(`Error transferring to bank: ${errorMessage(error)}`);
      return fail('An error occurred while processing your transfer');
    }
  }

  /**
   * The provider reporting that a withdrawal it accepted did not reach the bank: the money never
   * left, so it goes back to the wallet. Idempotent.
   */
  async reverseWithdrawal(request: WithdrawalFailure): Promise<BaseResponse<WalletDto>> {
    try {
      const withdrawal = request.reference
        ? await this.prisma.walletTransaction.findFirst({ where: { reference: request.reference, type: WalletTransactionType.Withdrawal } })
        : null;

      if (!withdrawal) {
        this.logger.warn(`Provider reported failure for unknown withdrawal ${request.reference}`);
        return fail(UNKNOWN_WITHDRAWAL);
      }

      // The provider's figure must describe this withdrawal; anything else is not a reversal
      // of it, whatever the signature says.
      if (request.amount !== null && request.amount !== undefined && !money(request.amount).eq(money(withdrawal.transactAmount))) {
        this.logger.error(
          `Withdrawal ${request.reference} is ${money(withdrawal.transactAmount).toFixed(2)} but the provider reported a failure for ${request.amount} - not reversed, needs review`,
        );
        return fail(UNKNOWN_WITHDRAWAL);
      }

      const wallet = await this.prisma.wallet.findUnique({ where: { userId: withdrawal.fromUserId } });
      if (!wallet) {
        this.logger.error(`Withdrawal ${request.reference} has no wallet to reverse into`);
        return fail(UNKNOWN_WITHDRAWAL);
      }

      const reversed = await this.reverse(wallet, withdrawal.transactAmount, request.reference, request.reason ?? 'the bank rejected the transfer');
      const fresh = await this.walletWithAccount({ id: wallet.id });

      return ok(reversed ? 'Withdrawal reversed' : 'Withdrawal already reversed', toWalletDto(fresh ?? wallet));
    } catch (error) {
      if (error instanceof ConcurrencyError) {
        this.logger.warn(`Concurrent wallet update while reversing ${request.reference}`);
        return fail(WALLET_BUSY_CALLBACK);
      }
      this.logger.error(`Error reversing withdrawal ${request.reference}: ${errorMessage(error)}`);
      return fail('An error occurred while reversing the withdrawal');
    }
  }

  /**
   * Puts a failed withdrawal's money back - exactly once. Two roads lead here (an immediate
   * refusal, and a later failure callback); the reversal's reference is derived from the
   * withdrawal's and is unique, so whichever arrives second, and every repeat, is a no-op.
   *
   * @returns true if the money was put back now; false if it already had been.
   */
  async reverse(wallet: Wallet, amount: MoneyLike, withdrawalReference: string, reason: string): Promise<boolean> {
    const reversalReference = TransactionReference.reversalOf(withdrawalReference);

    if (await this.referenceExists(reversalReference)) {
      this.logger.log(`Withdrawal ${withdrawalReference} was already reversed`);
      return false;
    }

    try {
      await this.prisma.inTransaction((tx) =>
        this.ledger.credit(
          tx,
          wallet,
          amount,
          WalletTransactionType.Funding,
          reversalReference,
          `Reversal of failed withdrawal ${withdrawalReference}: ${reason}`,
        ),
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        this.logger.log(`Withdrawal ${withdrawalReference} was reversed concurrently`);
        return false;
      }
      throw error;
    }

    this.logger.log(`Reversed failed withdrawal ${withdrawalReference} of ${money(amount).toFixed(2)}: ${reason}`);
    return true;
  }

  private async refund(wallet: Wallet, amount: number, reference: string, reason: string | null | undefined): Promise<void> {
    try {
      // Re-read: the debit above moved the version on.
      const current = (await this.prisma.wallet.findUnique({ where: { id: wallet.id } })) ?? wallet;
      await this.reverse(current, amount, reference, reason || 'refused by the provider');
      Object.assign(wallet, current);
    } catch (error) {
      // The debit stands and the money never left. Loud, because it needs a human.
      this.logger.error(
        `COULD NOT REVERSE withdrawal ${reference} of ${amount} for wallet ${wallet.walletIdentifier}. ` +
          `The user has been debited without a transfer. ${errorMessage(error)}`,
      );
    }
  }

  private async referenceExists(reference: string): Promise<boolean> {
    return (await this.prisma.walletTransaction.count({ where: { reference } })) > 0;
  }
}

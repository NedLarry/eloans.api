import { Injectable, Logger } from '@nestjs/common';
import { fail, ok, type BaseResponse } from '../common/base-response.js';
import { ConcurrencyError, errorMessage } from '../common/errors.js';
import { formatN2, money, round2, sum, toDb, toNumber } from '../common/money.js';
import { RequestContext } from '../common/request-context.js';
import { UsersService } from '../auth/users.service.js';
import { isOutstanding, LoanApprovalStatus, LoanTypes, WalletTransactionType } from '../domain/domain.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TransactionReference } from '../wallets/transaction-reference.js';
import { WalletLedgerService } from '../wallets/wallet-ledger.service.js';
import { LoanEligibilityService, type LoanEligibilityDto } from './loan-eligibility.service.js';
import { LoanFundingService } from './loan-funding.service.js';
import {
  fullName,
  isDue,
  outstandingAmount,
  toDetailsDto,
  toFundedDto,
  toMarketDto,
  toTransactionDto,
  TRANSACTION_PARTIES,
  type FundedLoanDto,
  type LoanDetailsDto,
  type LoanRequestDto as MarketLoanDto,
} from './loan-mappings.js';
import type { LoanRequestDto, RepayLoanDto } from './loan.dto.js';

export const LoanScope = { All: 'All', Due: 'Due', History: 'History', Outstanding: 'Outstanding' } as const;
export type LoanScope = (typeof LoanScope)[keyof typeof LoanScope];
export const LOAN_SCOPE_ORDINALS: readonly LoanScope[] = ['All', 'Due', 'History', 'Outstanding'];

/** What a repayment did, including the reference to quote in support. */
export interface RepaymentResultDto {
  loanId: number;
  reference: string;
  amountPaid: number;
  amountRepaid: number;
  outstandingAmount: number;
  walletBalance: number;
  status: LoanApprovalStatus;
  isSettled: boolean;
}

export interface FundedLoanSummaryDto {
  fundedLoans: FundedLoanDto[];
  totalDisbursed: number;
  outstandingToCollect: number;
  totalCollected: number;
  activeCount: number;
}

const WALLET_BUSY = 'That wallet was being used by another payment. Please try again.';

@Injectable()
export class LoansService {
  private readonly logger = new Logger(LoansService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly context: RequestContext,
    private readonly users: UsersService,
    private readonly eligibility: LoanEligibilityService,
    private readonly funding: LoanFundingService,
    private readonly ledger: WalletLedgerService,
  ) {}

  /** Opens a loan request. Eligibility is enforced here too - a client check is a courtesy. */
  async requestLoan(request: LoanRequestDto): Promise<BaseResponse<LoanDetailsDto>> {
    try {
      const user = await this.users.findById(this.context.userId);
      if (!user) return fail('User not found');

      const eligibility = await this.eligibility.evaluate(user);
      if (!eligibility.canApply) return fail(eligibility.reasons.join(' '));

      if (request.amount > eligibility.maximumAmount) {
        return fail(`The most you can request right now is ${formatN2(eligibility.maximumAmount)}.`);
      }

      const now = new Date();
      const loan = await this.prisma.loanRequest.create({
        data: {
          amount: toDb(request.amount),
          amountToPayBack: toDb(request.amountToPayBack),
          paybackDate: request.paybackDate,
          loanPurpose: request.loanPurpose ?? null,
          loanType: LoanTypes.normalise(request.loanType),
          status: LoanApprovalStatus.Initiated,
          userId: user.id,
          initiatedBy: user.email,
          createdAt: now,
          modifiedAt: now,
        },
      });

      this.logger.log(`Loan request ${loan.id} opened by ${user.email} for ${toDb(loan.amount)}`);
      return ok('Loan request processed successfully', toDetailsDto(loan, fullName(user)));
    } catch (error) {
      this.logger.error(`Error requesting a loan: ${errorMessage(error)}`);
      return fail('an error occured');
    }
  }

  async getEligibility(): Promise<BaseResponse<LoanEligibilityDto>> {
    try {
      const user = await this.users.findById(this.context.userId);
      if (!user) return fail('User not found');

      const eligibility = await this.eligibility.evaluate(user);
      return ok(eligibility.canApply ? 'You are eligible to request a loan.' : 'You cannot request a loan right now.', eligibility);
    } catch (error) {
      this.logger.error(`Error checking eligibility: ${errorMessage(error)}`);
      return fail('An error occurred while checking your eligibility');
    }
  }

  /** A borrower paying back, in full or in part. */
  async repayLoan(loanId: number, request: RepayLoanDto): Promise<BaseResponse<RepaymentResultDto>> {
    try {
      const borrowerId = this.context.userId;

      const loan = await this.prisma.loanRequest.findUnique({ where: { id: loanId } });
      if (!loan) return fail('Loan not found');

      if (loan.userId !== borrowerId) {
        this.logger.log(`User ${borrowerId} tried to repay loan ${loan.id} that is not theirs`);
        return fail('Loan not found');
      }

      if (!isOutstanding(loan.status)) {
        return fail(loan.status === LoanApprovalStatus.Repaid ? 'This loan is already settled.' : 'This loan has not been disbursed yet.');
      }

      const outstanding = outstandingAmount(loan);
      if (outstanding.lte(0)) return fail('There is nothing left to pay on this loan.');

      // No amount means settle it; an amount is capped so a fat-fingered payment cannot
      // overpay a loan into a negative balance.
      const amount = round2(request.amount === null || request.amount === undefined ? outstanding : request.amount);

      if (amount.lte(0)) return fail('Enter an amount greater than zero.');
      if (amount.gt(outstanding)) return fail(`That is more than the ${formatN2(outstanding)} outstanding on this loan.`);

      const borrowerWallet = await this.prisma.wallet.findUnique({ where: { userId: loan.userId } });
      if (!borrowerWallet) return fail('Your wallet is not ready yet.');

      if (money(borrowerWallet.balance).lt(amount)) {
        return fail(`Your wallet balance of ${formatN2(borrowerWallet.balance)} does not cover ${formatN2(amount)}. Fund your wallet and try again.`);
      }

      if (!loan.approvedByUserId) return fail('This loan has no lender on record, so it cannot be repaid yet.');

      const lenderWallet = await this.prisma.wallet.findUnique({ where: { userId: loan.approvedByUserId } });
      if (!lenderWallet) return fail("The lender's wallet is unavailable. Please try again later.");

      const reference = TransactionReference.forRepayment();
      const settles = amount.gte(outstanding);
      const now = new Date();
      const amountRepaid = money(loan.amountRepaid).plus(amount);
      const status = settles ? LoanApprovalStatus.Repaid : LoanApprovalStatus.PendingRepayment;

      const updated = await this.prisma.inTransaction(async (tx) => {
        await this.ledger.transfer(tx, borrowerWallet, lenderWallet, amount, WalletTransactionType.Repayment, reference, `Loan #${loan.id} repayment`, loan.id);

        // Conditional on the repaid total it was read with, so two repayments racing each
        // other cannot both apply against the same balance.
        const { count } = await tx.loanRequest.updateMany({
          where: { id: loan.id, amountRepaid: loan.amountRepaid, status: loan.status },
          data: {
            amountRepaid: toDb(amountRepaid),
            status,
            repaidAt: settles ? now : null,
            lastModifiedBy: this.context.email,
            modifiedAt: now,
          },
        });
        if (count === 0) throw new ConcurrencyError(`Loan ${loan.id} changed while it was being repaid.`);

        return tx.loanRequest.findUniqueOrThrow({ where: { id: loan.id } });
      });

      this.logger.log(`Loan ${loan.id} repaid ${amount.toFixed(2)} by ${this.context.email}, ref ${reference}, settled: ${settles}`);

      return ok(settles ? 'Loan repaid in full.' : 'Repayment received.', {
        loanId: updated.id,
        reference,
        amountPaid: toNumber(amount),
        amountRepaid: toNumber(updated.amountRepaid),
        outstandingAmount: toNumber(outstandingAmount(updated)),
        walletBalance: toNumber(borrowerWallet.balance),
        status: updated.status,
        isSettled: settles,
      });
    } catch (error) {
      if (error instanceof ConcurrencyError) {
        this.logger.warn(`Concurrent update while repaying loan ${loanId}: ${error.message}`);
        return fail(WALLET_BUSY);
      }
      this.logger.error(`An error occured repaying loan ${loanId}: ${errorMessage(error)}`);
      return fail('error occured processing your repayment');
    }
  }

  /** Approve and disburse in one call. The borrower's wallet is resolved from the loan. */
  async fundLoan(loanId: number): Promise<BaseResponse<FundedLoanDto>> {
    try {
      const { success, message, loan } = await this.funding.fund(loanId, this.context.userId, false);
      return success ? ok(message, loan ?? undefined) : fail(message);
    } catch (error) {
      if (error instanceof ConcurrencyError) {
        this.logger.warn(`Concurrent wallet update while funding loan ${loanId}`);
        return fail(WALLET_BUSY);
      }
      this.logger.error(`An error occured funding loan ${loanId}: ${errorMessage(error)}`);
      return fail('error occured funding loan');
    }
  }

  /** The caller's own loans, filtered by what the screen asking needs. */
  async myLoans(scope: LoanScope): Promise<BaseResponse<LoanDetailsDto[]>> {
    try {
      const loans = await this.prisma.loanRequest.findMany({
        where: { userId: this.context.requireUserId() },
        include: { user: true },
        orderBy: { createdAt: 'desc' },
      });

      // Filtered in memory: isDue and isOutstanding are the single definition of those words.
      const now = new Date();
      const filtered =
        scope === LoanScope.Due
          ? loans.filter((l) => isDue(l, now))
          : scope === LoanScope.History
            ? loans.filter((l) => l.status === LoanApprovalStatus.Repaid)
            : scope === LoanScope.Outstanding
              ? loans.filter((l) => isOutstanding(l.status))
              : loans;

      return ok('Loans retrieved successfully', filtered.map((l) => toDetailsDto(l, fullName(l.user), now)));
    } catch (error) {
      this.logger.error(`Error retrieving loans: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving your loans');
    }
  }

  /** The signed-in lender's funded book, with its totals. */
  async fundedLoans(): Promise<BaseResponse<FundedLoanSummaryDto>> {
    try {
      const loans = await this.prisma.loanRequest.findMany({
        where: { approvedByUserId: this.context.requireUserId() },
        include: { user: true },
        orderBy: { createdAt: 'desc' },
      });

      const active = loans.filter((l) => isOutstanding(l.status));

      return ok('Funded loans retrieved successfully', {
        fundedLoans: loans.map((l) => toFundedDto(l, fullName(l.user))),
        totalDisbursed: toNumber(sum(loans, (l) => l.amount)),
        outstandingToCollect: toNumber(sum(active, outstandingAmount)),
        totalCollected: toNumber(sum(loans, (l) => l.amountRepaid)),
        activeCount: active.length,
      });
    } catch (error) {
      this.logger.error(`Error retrieving funded loans: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving your funded loans');
    }
  }

  /**
   * The open loan market. Projects the borrower's display name: this list goes to every caller,
   * and an email address on it would hand out every borrower's contact details.
   */
  async marketList(): Promise<BaseResponse<MarketLoanDto[]>> {
    try {
      const loans = await this.prisma.loanRequest.findMany({
        where: { status: LoanApprovalStatus.Initiated },
        include: { user: { select: { firstName: true, lastName: true } } },
        orderBy: { createdAt: 'desc' },
      });

      return ok('Loan list retrieved successfully.', loans.map((l) => toMarketDto(l, `${l.user.firstName} ${l.user.lastName}`)));
    } catch (error) {
      this.logger.error(`Error retrieving loan list: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving the loan list.');
    }
  }

  /**
   * One loan, visible only to its borrower and the lender who funded it. Anyone else gets the
   * same answer as a loan that does not exist, so this cannot be used to probe for ids.
   */
  async loanById(loanId: number): Promise<BaseResponse<LoanDetailsDto>> {
    try {
      const callerId = this.context.userId;
      const loan = await this.prisma.loanRequest.findUnique({ where: { id: loanId }, include: { user: true } });
      if (!loan) return fail('Loan not found');

      if (loan.userId !== callerId && loan.approvedByUserId !== callerId) {
        this.logger.log(`User ${callerId} asked for loan ${loanId} they are not party to`);
        return fail('Loan not found');
      }

      const repayments = await this.prisma.walletTransaction.findMany({
        where: { loanRequestId: loan.id, type: WalletTransactionType.Repayment },
        include: TRANSACTION_PARTIES,
        orderBy: { createdAt: 'desc' },
      });

      const details = toDetailsDto(loan, fullName(loan.user));
      details.repayments = repayments.map((t) => toTransactionDto(t, callerId));

      return ok('Loan retrieved successfully', details);
    } catch (error) {
      this.logger.error(`Error retrieving loan ${loanId}: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving the loan');
    }
  }
}

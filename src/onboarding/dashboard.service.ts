import { Injectable, Logger } from '@nestjs/common';
import { fail, ok, type BaseResponse } from '../common/base-response.js';
import { errorMessage } from '../common/errors.js';
import { sum, toNumber } from '../common/money.js';
import { RequestContext } from '../common/request-context.js';
import { UsersService } from '../auth/users.service.js';
import { isFunded, isOutstanding, LoanApprovalStatus, Roles } from '../domain/domain.js';
import type { User } from '../generated/prisma/client.js';
import { LoanEligibilityService } from '../loans/loan-eligibility.service.js';
import {
  fullName,
  isDue,
  outstandingAmount,
  toDetailsDto,
  toFundedDto,
  toTransactionDto,
  toWalletDto,
  TRANSACTION_PARTIES,
  type FundedLoanDto,
  type LoanDetailsDto,
  type WalletDto,
  type WalletTransactionDto,
} from '../loans/loan-mappings.js';
import { TransactionPinService } from '../pin/transaction-pin.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** What a Loanee's dashboard shows: what they owe and when. */
export interface BorrowerDashboardDto {
  totalBorrowedAmount: number;
  totalOutstandingAmount: number;
  totalPaidAmount: number;
  loans: LoanDetailsDto[];
  dueLoans: LoanDetailsDto[];
  /** The nearest unsettled payback date, or null when nothing is owed. */
  nextRepaymentDate: Date | null;
  nextRepaymentAmount: number;
  canRequestLoan: boolean;
  maximumLoanAmount: number;
  creditRating: string;
}

/** What a Loaner's dashboard shows: what they have out and what is coming back. */
export interface LenderDashboardDto {
  fundedLoans: FundedLoanDto[];
  totalDisbursed: number;
  outstandingToCollect: number;
  totalCollected: number;
  activeLoanCount: number;
  /** Requests on the market waiting for a lender. */
  openRequestsOnMarket: number;
}

/**
 * The dashboard, shaped by the caller's role: a Loanee gets `borrowing`, a Loaner gets
 * `lending`, and the other is null. `dashboardType` says which to render.
 */
export interface UserDashboardDetailsDto {
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  roles: string[];
  dashboardType: 'Borrower' | 'Lender';
  borrowing: BorrowerDashboardDto | null;
  lending: LenderDashboardDto | null;
  transactions: WalletTransactionDto[];
  walletCreated: boolean;
  walletBalance: number;
  wallet: WalletDto | null;
  hasTransactionPin: boolean;
}

@Injectable()
export class DashboardService {
  private readonly logger = new Logger(DashboardService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly context: RequestContext,
    private readonly eligibility: LoanEligibilityService,
    private readonly pins: TransactionPinService,
  ) {}

  async getDashboard(): Promise<BaseResponse<UserDashboardDetailsDto>> {
    try {
      const user = await this.users.findById(this.context.userId);
      if (!user) return fail('User not found');

      const roles = await this.users.getRoles(user.id);
      const isLender = roles.includes(Roles.Loaner);

      const [transactions, wallet, hasTransactionPin] = await Promise.all([
        this.prisma.walletTransaction.findMany({
          where: { OR: [{ fromUserId: user.id }, { toUserId: user.id }] },
          include: TRANSACTION_PARTIES,
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
        this.prisma.wallet.findUnique({ where: { userId: user.id }, include: { walletAccount: true } }),
        this.pins.hasPin(user.id),
      ]);

      // Only the half matching the role is built; returning both filled every other screen
      // with zeroes and made the two dashboards indistinguishable.
      return ok('User dashboard details retrieved successfully', {
        firstName: user.firstName ?? '',
        lastName: user.lastName ?? '',
        email: user.email ?? '',
        phoneNumber: user.phoneNumber ?? '',
        roles,
        dashboardType: isLender ? 'Lender' : 'Borrower',
        borrowing: isLender ? null : await this.borrowerView(user),
        lending: isLender ? await this.lenderView(user.id) : null,
        transactions: transactions.map((t) => toTransactionDto(t, user.id)),
        walletCreated: user.walletCreated ?? false,
        walletBalance: wallet ? toNumber(wallet.balance) : 0,
        wallet: wallet ? toWalletDto(wallet) : null,
        hasTransactionPin,
      });
    } catch (error) {
      this.logger.error(`Error retrieving the dashboard: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving user dashboard details');
    }
  }

  private async borrowerView(user: User): Promise<BorrowerDashboardDto> {
    const borrowerName = fullName(user);
    const loans = await this.prisma.loanRequest.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });

    const outstanding = loans.filter((l) => isOutstanding(l.status));
    const nextDue = [...outstanding].sort((a, b) => a.paybackDate.getTime() - b.paybackDate.getTime())[0] ?? null;
    const eligibility = await this.eligibility.evaluate(user);
    const now = new Date();

    return {
      // Borrowed means money actually received: requests still waiting for a lender are excluded.
      totalBorrowedAmount: toNumber(sum(loans.filter((l) => isFunded(l.status)), (l) => l.amount)),
      totalPaidAmount: toNumber(sum(loans, (l) => l.amountRepaid)),
      totalOutstandingAmount: toNumber(sum(outstanding, outstandingAmount)),
      loans: loans.map((l) => toDetailsDto(l, borrowerName, now)),
      dueLoans: loans.filter((l) => isDue(l, now)).map((l) => toDetailsDto(l, borrowerName, now)),
      nextRepaymentDate: nextDue?.paybackDate ?? null,
      nextRepaymentAmount: nextDue ? toNumber(outstandingAmount(nextDue)) : 0,
      canRequestLoan: eligibility.canApply,
      maximumLoanAmount: eligibility.maximumAmount,
      creditRating: eligibility.creditRating,
    };
  }

  private async lenderView(lenderUserId: string): Promise<LenderDashboardDto> {
    const [funded, openOnMarket] = await Promise.all([
      this.prisma.loanRequest.findMany({ where: { approvedByUserId: lenderUserId }, include: { user: true }, orderBy: { createdAt: 'desc' } }),
      this.prisma.loanRequest.count({ where: { status: LoanApprovalStatus.Initiated, userId: { not: lenderUserId } } }),
    ]);

    const active = funded.filter((l) => isOutstanding(l.status));

    return {
      fundedLoans: funded.map((l) => toFundedDto(l, fullName(l.user))),
      totalDisbursed: toNumber(sum(funded, (l) => l.amount)),
      outstandingToCollect: toNumber(sum(active, outstandingAmount)),
      totalCollected: toNumber(sum(funded, (l) => l.amountRepaid)),
      activeLoanCount: active.length,
      openRequestsOnMarket: openOnMarket,
    };
  }
}

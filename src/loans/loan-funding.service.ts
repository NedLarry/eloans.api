import { Injectable, Logger } from '@nestjs/common';
import { ConcurrencyError } from '../common/errors.js';
import { formatN2, money } from '../common/money.js';
import { UsersService } from '../auth/users.service.js';
import { LoanApprovalStatus, Roles, WalletTransactionType } from '../domain/domain.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TransactionReference } from '../wallets/transaction-reference.js';
import { WalletLedgerService } from '../wallets/wallet-ledger.service.js';
import { fullName, toFundedDto, type FundedLoanDto } from './loan-mappings.js';

export interface FundingResult {
  success: boolean;
  message: string;
  loan: FundedLoanDto | null;
}

/**
 * The single place a loan gets funded: the principal moves from the lender's wallet to the
 * borrower's and the loan is marked disbursed, in one transaction.
 */
@Injectable()
export class LoanFundingService {
  private readonly logger = new Logger(LoanFundingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly ledger: WalletLedgerService,
  ) {}

  /**
   * `requireApproved` separates the one-call marketplace flow (false: Initiated or Approved
   * may be funded) from the legacy approve-then-disburse pair (true: Approved only).
   */
  async fund(loanId: number, lenderUserId: string | null, requireApproved = false): Promise<FundingResult> {
    const refuse = (message: string): FundingResult => ({ success: false, message, loan: null });

    const lender = await this.users.findById(lenderUserId);
    if (!lender) return refuse('User not found');

    if (!(await this.users.isInRole(lender.id, Roles.Loaner))) {
      return refuse('Only a Loaner can fund a loan request.');
    }

    const loan = await this.prisma.loanRequest.findUnique({ where: { id: loanId }, include: { user: true } });
    if (!loan) return refuse('Loan request not found');

    if (loan.userId === lender.id) return refuse('You cannot fund your own loan request.');

    const allowed = requireApproved
      ? loan.status === LoanApprovalStatus.Approved
      : loan.status === LoanApprovalStatus.Initiated || loan.status === LoanApprovalStatus.Approved;

    if (!allowed) {
      return refuse(
        requireApproved && loan.status === LoanApprovalStatus.Initiated
          ? 'Approve this request before disbursing it.'
          : `This request is already ${loan.status}.`,
      );
    }

    // A loan already claimed by another lender must not be taken over by a second one.
    if (loan.approvedByUserId && loan.approvedByUserId !== lender.id) {
      return refuse('Another lender has already taken this request.');
    }

    const lenderWallet = await this.prisma.wallet.findUnique({ where: { userId: lender.id } });
    if (!lenderWallet) return refuse('Your wallet is not ready yet.');

    const borrowerWallet = await this.prisma.wallet.findUnique({ where: { userId: loan.userId } });
    if (!borrowerWallet) return refuse("The borrower's wallet is not ready yet.");

    if (money(lenderWallet.balance).lt(money(loan.amount))) {
      return refuse(`Your wallet balance of ${formatN2(lenderWallet.balance)} does not cover ${formatN2(loan.amount)}.`);
    }

    const reference = TransactionReference.forDisbursement();
    const now = new Date();

    const updated = await this.prisma.inTransaction(async (tx) => {
      await this.ledger.transfer(
        tx,
        lenderWallet,
        borrowerWallet,
        loan.amount,
        WalletTransactionType.Disbursement,
        reference,
        `Loan #${loan.id} disbursement`,
        loan.id,
      );

      // Conditional on the status it was read in, so two lenders racing for one request
      // cannot both fund it.
      const { count } = await tx.loanRequest.updateMany({
        where: { id: loan.id, status: loan.status },
        data: {
          approvedBy: lender.email,
          approvedByUserId: lender.id,
          status: LoanApprovalStatus.Disbursed,
          disbursedAt: now,
          lastModifiedBy: lender.email,
          modifiedAt: now,
        },
      });
      if (count === 0) throw new ConcurrencyError(`Loan ${loan.id} changed while it was being funded.`);

      return tx.loanRequest.findUniqueOrThrow({ where: { id: loan.id } });
    });

    this.logger.log(`Loan ${loan.id} funded by ${lender.email} for ${money(loan.amount).toFixed(2)}, ref ${reference}`);

    return { success: true, message: 'Loan funded and disbursed successfully', loan: toFundedDto(updated, fullName(loan.user)) };
  }
}

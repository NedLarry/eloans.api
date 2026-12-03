import { Injectable } from '@nestjs/common';
import { utcDate } from '../common/dates.js';
import { sum, toNumber } from '../common/money.js';
import { UsersService } from '../auth/users.service.js';
import { isOutstanding, LoanApprovalStatus, LoanLimits, Roles } from '../domain/domain.js';
import type { User } from '../generated/prisma/client.js';
import { TransactionPinService } from '../pin/transaction-pin.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { outstandingAmount } from './loan-mappings.js';

/** Whether the caller may open a new request - and every reason why not. */
export interface LoanEligibilityDto {
  canApply: boolean;
  /** Every rule the caller currently fails. Empty when canApply is true. */
  reasons: string[];
  /** Broken out so the client can route straight to PIN set-up. */
  hasTransactionPin: boolean;
  maximumAmount: number;
  outstandingLoanCount: number;
  outstandingAmount: number;
  /** Placeholder derived from repayment history; stands in for a bureau check. */
  creditScore: number;
  creditRating: string;
}

const BASE_SCORE = 550;

/**
 * Decides whether a borrower may open another loan request. The rules read the loans this
 * platform already holds; the credit score is a stand-in. Everything else - one loan at a time,
 * no arrears, verified email, wallet present, PIN set, not blacklisted - is a real rule, and is
 * enforced on write as well as read.
 */
@Injectable()
export class LoanEligibilityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly pins: TransactionPinService,
  ) {}

  async evaluate(user: User, now: Date = new Date()): Promise<LoanEligibilityDto> {
    const loans = await this.prisma.loanRequest.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });

    const outstanding = loans.filter((l) => isOutstanding(l.status));
    const openRequests = loans.filter((l) => l.status === LoanApprovalStatus.Initiated || l.status === LoanApprovalStatus.Approved).length;
    const settled = loans.filter((l) => l.status === LoanApprovalStatus.Repaid).length;
    const overdue = outstanding.filter((l) => utcDate(l.paybackDate) < utcDate(now)).length;

    const creditScore = Math.min(850, Math.max(300, BASE_SCORE + settled * 40 - overdue * 120));
    const reasons: string[] = [];

    // Borrowing is a Loanee's business. The route says so too, but this guards money.
    if (!(await this.users.isInRole(user.id, Roles.Loanee))) {
      reasons.push('Only a Loanee can request a loan.');
    }

    if (user.isBlacklisted) {
      reasons.push('This account is blacklisted for missed repayments.');
    }

    if (!user.emailConfirmed) {
      reasons.push('Verify your email address before requesting a loan.');
    }

    if (user.walletCreated !== true) {
      reasons.push('Your wallet is still being set up. Try again in a few minutes.');
    }

    // Checked up front, so the borrower is told before filling in the whole apply form.
    const hasTransactionPin = await this.pins.hasPin(user.id);
    if (!hasTransactionPin) {
      reasons.push('Set your transaction PIN before requesting a loan.');
    }

    if (overdue > 0) {
      reasons.push(`You have ${overdue} loan(s) past their payback date.`);
    } else if (outstanding.length > 0) {
      reasons.push('Settle your current loan before requesting another.');
    }

    if (openRequests > 0) {
      reasons.push('You already have a request waiting for a lender.');
    }

    const canApply = reasons.length === 0;

    return {
      canApply,
      reasons,
      hasTransactionPin,
      // Every borrower in good standing gets the same platform ceiling.
      maximumAmount: canApply && overdue === 0 ? LoanLimits.MaximumRequestAmount : 0,
      outstandingLoanCount: outstanding.length,
      outstandingAmount: toNumber(sum(outstanding, outstandingAmount)),
      creditScore,
      creditRating: creditScore >= 750 ? 'Excellent' : creditScore >= 670 ? 'Good' : creditScore >= 580 ? 'Fair' : 'Poor',
    };
  }
}

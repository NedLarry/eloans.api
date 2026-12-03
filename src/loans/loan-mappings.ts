import { utcDate } from '../common/dates.js';
import { Money, money, round2, toNumber, ZERO, type MoneyLike } from '../common/money.js';
import { isOutstanding, type LoanApprovalStatus, type WalletTransactionType } from '../domain/domain.js';
import type { Bank, LoanRequest, User, Wallet, WalletAccount, WalletTransaction } from '../generated/prisma/client.js';

// ---- wire shapes (camelCase, enums by name, decimals as numbers - as the C# API sent them) ----

/** A loan as the open market shows it: the borrower's display name, never their email. */
export interface LoanRequestDto {
  id: number;
  borrowerName: string;
  amount: number;
  amountToPayBack: number;
  /** Markup over the principal, as a percentage: what the lender is being offered. */
  proposedInterest: number;
  paybackDate: Date;
  loanPurpose: string | null;
  loanType: string | null;
  status: LoanApprovalStatus;
  createdAt: Date;
}

/** One loan in full, for the borrower who took it or the lender who funded it. */
export interface LoanDetailsDto extends LoanRequestDto {
  amountRepaid: number;
  outstandingAmount: number;
  approvedBy: string | null;
  disbursedAt: Date | null;
  repaidAt: Date | null;
  isDue: boolean;
  repayments: WalletTransactionDto[];
}

/** A loan the signed-in lender funded. */
export interface FundedLoanDto {
  loanId: number;
  borrowerName: string;
  amount: number;
  amountToPayBack: number;
  amountRepaid: number;
  outstandingAmount: number;
  paybackDate: Date;
  status: LoanApprovalStatus;
  disbursedAt: Date | null;
}

/** The caller's own wallet, with the virtual account to pay into. */
export interface WalletDto {
  id: number;
  walletIdentifier: string;
  balance: number;
  currency: string;
  bankName: string | null;
  bankAccountName: string | null;
  bankAccountNumber: string | null;
  createdAt: Date;
}

export interface WalletTransactionDto {
  id: number;
  amount: number;
  type: WalletTransactionType;
  /** Credit or Debit, from the perspective of the caller who asked. */
  direction: 'Credit' | 'Debit';
  reference: string | null;
  narration: string | null;
  counterpartyName: string;
  loanRequestId: number | null;
  createdAt: Date;
}

export interface BankDto {
  id: number;
  bankCode: string;
  bankName: string | null;
  accountNumber: string;
  createdAt: Date;
}

type LoanFigures = Pick<LoanRequest, 'amountToPayBack' | 'overdueCharge' | 'finalAmountToPay' | 'amountRepaid'>;

// ---- loan arithmetic: one definition for the whole application ----------------------------------

/** Everything owed: the agreed repayment plus any penalty, or the frozen final figure. */
export function totalPayable(loan: Pick<LoanRequest, 'amountToPayBack' | 'overdueCharge' | 'finalAmountToPay'>): Money {
  return loan.finalAmountToPay !== null && loan.finalAmountToPay !== undefined
    ? money(loan.finalAmountToPay)
    : money(loan.amountToPayBack).plus(money(loan.overdueCharge));
}

/** What is still owed. Never negative. */
export function outstandingAmount(loan: LoanFigures): Money {
  return Money.max(ZERO, totalPayable(loan).minus(money(loan.amountRepaid)));
}

export function proposedInterest(amount: MoneyLike, amountToPayBack: MoneyLike): Money {
  const principal = money(amount);
  if (principal.lte(0)) return ZERO;
  return round2(money(amountToPayBack).minus(principal).dividedBy(principal).times(100));
}

/** Outstanding and on or past its payback date. */
export function isDue(loan: Pick<LoanRequest, 'status' | 'paybackDate'>, now: Date = new Date()): boolean {
  return isOutstanding(loan.status) && utcDate(loan.paybackDate) <= utcDate(now);
}

export function fullName(user: Pick<User, 'firstName' | 'lastName'> | null | undefined): string {
  return user ? `${user.firstName} ${user.lastName}`.trim() : 'Unknown';
}

// ---- projections --------------------------------------------------------------------------------

export function toMarketDto(loan: LoanRequest, borrowerName: string): LoanRequestDto {
  return {
    id: loan.id,
    borrowerName,
    amount: toNumber(loan.amount),
    amountToPayBack: toNumber(loan.amountToPayBack),
    proposedInterest: toNumber(proposedInterest(loan.amount, loan.amountToPayBack)),
    paybackDate: loan.paybackDate,
    loanPurpose: loan.loanPurpose,
    loanType: loan.loanType,
    status: loan.status,
    createdAt: loan.createdAt,
  };
}

export function toDetailsDto(loan: LoanRequest, borrowerName: string, now: Date = new Date()): LoanDetailsDto {
  return {
    ...toMarketDto(loan, borrowerName),
    amountRepaid: toNumber(loan.amountRepaid),
    outstandingAmount: toNumber(outstandingAmount(loan)),
    approvedBy: loan.approvedBy,
    disbursedAt: loan.disbursedAt,
    repaidAt: loan.repaidAt,
    isDue: isDue(loan, now),
    repayments: [],
  };
}

export function toFundedDto(loan: LoanRequest, borrowerName: string): FundedLoanDto {
  return {
    loanId: loan.id,
    borrowerName,
    amount: toNumber(loan.amount),
    amountToPayBack: toNumber(loan.amountToPayBack),
    amountRepaid: toNumber(loan.amountRepaid),
    outstandingAmount: toNumber(outstandingAmount(loan)),
    paybackDate: loan.paybackDate,
    status: loan.status,
    disbursedAt: loan.disbursedAt,
  };
}

export function toWalletDto(wallet: Wallet & { walletAccount?: WalletAccount | null }): WalletDto {
  return {
    id: wallet.id,
    walletIdentifier: wallet.walletIdentifier,
    balance: toNumber(wallet.balance),
    currency: wallet.walletAccount?.currency ?? 'NGN',
    bankName: wallet.walletAccount?.bankName ?? null,
    bankAccountName: wallet.walletAccount?.bankAccountName ?? null,
    bankAccountNumber: wallet.walletAccount?.bankAccountNumber ?? null,
    createdAt: wallet.createdAt,
  };
}

export type TransactionWithParties = WalletTransaction & {
  fromUser?: Pick<User, 'firstName' | 'lastName'> | null;
  toUser?: Pick<User, 'firstName' | 'lastName'> | null;
};

/** A ledger row from one user's side, so the client can render a signed statement. */
export function toTransactionDto(transaction: TransactionWithParties, viewerUserId: string | null): WalletTransactionDto {
  const isCredit = transaction.toUserId === viewerUserId;

  return {
    id: Number(transaction.id),
    amount: toNumber(transaction.transactAmount),
    type: transaction.type,
    direction: isCredit ? 'Credit' : 'Debit',
    reference: transaction.reference,
    narration: transaction.narration,
    counterpartyName: isCredit ? fullName(transaction.fromUser) : fullName(transaction.toUser),
    loanRequestId: transaction.loanRequestId,
    createdAt: transaction.createdAt,
  };
}

export function toBankDto(bank: Bank): BankDto {
  return {
    id: bank.id,
    bankCode: bank.bankCode,
    bankName: bank.bankName,
    accountNumber: bank.accountNumber,
    createdAt: bank.createdAt,
  };
}

/** Includes both parties' names, for statements. */
export const TRANSACTION_PARTIES = {
  fromUser: { select: { firstName: true, lastName: true } },
  toUser: { select: { firstName: true, lastName: true } },
} as const;

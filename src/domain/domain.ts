import { LoanApprovalStatus } from '../generated/prisma/enums.js';

export { AuditOutcome, LoanApprovalStatus, WalletTransactionType } from '../generated/prisma/enums.js';

export const Roles = {
  /** Lends money. Approves and funds requests; cannot open one. */
  Loaner: 'Loaner',
  /** Borrows money. Opens and repays requests; cannot fund one. */
  Loanee: 'Loanee',
  /**
   * Back-office user. Seeded from configuration, never registered, and shut out of every
   * controller except Admin - an administrator who can approve loans can approve their own.
   */
  Admin: 'Admin',
} as const;

export type RoleName = (typeof Roles)[keyof typeof Roles];

export const ALL_ROLES: readonly RoleName[] = [Roles.Loaner, Roles.Loanee, Roles.Admin];

/**
 * The two roles that actually transact. Naming them (rather than any authenticated caller)
 * is what keeps Admin out of the loan and payment surface.
 */
export const PLATFORM_USERS: readonly RoleName[] = [Roles.Loaner, Roles.Loanee];

/** The roles a user may pick at registration. Admin is deliberately absent. */
export const UserRole = { Loaner: 'Loaner', Loanee: 'Loanee' } as const;
export type UserRole = (typeof UserRole)[keyof typeof UserRole];

/** Numeric values the C# enums carried, still accepted on the way in. */
export const LOAN_STATUS_ORDINALS: readonly LoanApprovalStatus[] = [
  LoanApprovalStatus.Initiated,
  LoanApprovalStatus.Approved,
  LoanApprovalStatus.Disbursed,
  LoanApprovalStatus.PendingRepayment,
  LoanApprovalStatus.Repaid,
];

/**
 * The borrower has the money and still owes it. Both middle states are debt, so every "what is
 * owed" question goes through here rather than listing them again.
 */
export function isOutstanding(status: LoanApprovalStatus): boolean {
  return status === LoanApprovalStatus.Disbursed || status === LoanApprovalStatus.PendingRepayment;
}

/** Money has moved for this loan, whether or not it is settled. */
export function isFunded(status: LoanApprovalStatus): boolean {
  return isOutstanding(status) || status === LoanApprovalStatus.Repaid;
}

/** Platform-wide bounds on a loan request, in naira. */
export const LoanLimits = {
  /** The most any borrower may request, whatever their history. */
  MaximumRequestAmount: 100_000,
} as const;

/**
 * The loan products on offer: personal loans only. Strings rather than an enum because older
 * clients sent looser labels ("Personal Loan", "Personal-Loan").
 */
export const LoanTypes = {
  Personal: 'Personal',
  All: ['Personal'] as readonly string[],

  /**
   * Maps whatever the caller sent onto a known product, or null. Strips separators and a
   * trailing "Loan", so "Personal-Loan", "personal loan" and "Personal" all match.
   */
  normalise(loanType: string | null | undefined): string | null {
    if (loanType === null || loanType === undefined || loanType.trim() === '') return null;

    let stripped = [...loanType].filter((c) => /\p{L}/u.test(c)).join('');
    if (stripped.toLowerCase().endsWith('loan') && stripped.length > 4) {
      stripped = stripped.slice(0, -4);
    }

    return LoanTypes.All.find((known) => known.toLowerCase() === stripped.toLowerCase()) ?? null;
  },

  isKnown(loanType: string | null | undefined): boolean {
    return LoanTypes.normalise(loanType) !== null;
  },
};

/**
 * Reads an enum the way System.Text.Json's JsonStringEnumConverter did: by name, ignoring
 * case, or by its numeric value.
 */
export function parseEnum<T extends string>(value: unknown, ordinals: readonly T[]): T | undefined {
  if (value === null || value === undefined || value === '') return undefined;

  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim()))) {
    return ordinals[Number(value)];
  }

  if (typeof value === 'string') {
    return ordinals.find((name) => name.toLowerCase() === value.trim().toLowerCase());
  }

  return undefined;
}

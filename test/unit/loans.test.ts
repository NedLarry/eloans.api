import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addDays, addHours } from '../../src/common/dates.js';
import { money } from '../../src/common/money.js';
import { isFunded, isOutstanding, LoanApprovalStatus, LoanTypes } from '../../src/domain/domain.js';
import { Prisma, type LoanRequest } from '../../src/generated/prisma/client.js';
import { fullName, isDue, outstandingAmount, proposedInterest, toDetailsDto, toFundedDto, toMarketDto } from '../../src/loans/loan-mappings.js';
import { DueReminderTier, OverdueCalculator } from '../../src/loans/overdue-calculator.js';

/** Monday 17 August 2026, 09:00 UTC - the C# suite's fixed point. */
const MONDAY = new Date(Date.UTC(2026, 7, 17, 9, 0, 0));

const options = {
  overDuePercentage: 0.005,
  overdueAccrualWorkingDays: 5,
  blacklistAfterDaysOverdue: 1,
  dueReminderDays: [7, 3],
  finalReminderHours: 24,
};

const rate = OverdueCalculator.dailyRate(options);
const eq = (actual: { toString(): string }, expected: number | string) => assert.equal(money(actual).toFixed(2), money(expected).toFixed(2));

describe('OverdueCalculator', () => {
  it('counts a working week as five days, not seven', () => {
    assert.equal(OverdueCalculator.workingDaysBetween(MONDAY, addDays(MONDAY, 7)), 5);
  });

  it('accrues nothing over a weekend', () => {
    const friday = addDays(MONDAY, 4);
    assert.equal(OverdueCalculator.workingDaysBetween(friday, addDays(friday, 2)), 0);
  });

  for (const offset of [0, -3]) {
    it(`accrues nothing for a date that has not arrived (offset ${offset})`, () => {
      assert.equal(OverdueCalculator.workingDaysBetween(MONDAY, addDays(MONDAY, offset)), 0);
    });
  }

  it('treats weekends as non-working days', () => {
    assert.equal(OverdueCalculator.isWorkingDay(addDays(MONDAY, 5)), false); // Saturday
    assert.equal(OverdueCalculator.isWorkingDay(addDays(MONDAY, 6)), false); // Sunday
    assert.equal(OverdueCalculator.isWorkingDay(MONDAY), true);
    assert.equal(OverdueCalculator.isWorkingDay(addDays(MONDAY, 4)), true); // Friday
  });

  it('keeps the full five-day penalty small at the configured rate', () => {
    eq(OverdueCalculator.accruedCharge(115_000, rate, 5), 28.75);
  });

  it('compounds rather than adding a flat rate each day', () => {
    const compounded = OverdueCalculator.accruedCharge(100_000, '0.05', 5);
    assert.ok(compounded.gt(100_000 * 0.05 * 5));
    eq(compounded, 27_628.16);
  });

  it('reads the configured percentage as a percent, not a fraction', () => {
    assert.equal(rate.toString(), '0.00005');
    eq(OverdueCalculator.accruedCharge(100_000, rate, 1), 5);
  });

  it("charges one day as the rate times the balance", () => {
    eq(OverdueCalculator.accruedCharge(115_000, rate, 1), 5.75);
  });

  for (const days of [0, -1]) {
    it(`charges nothing for ${days} days`, () => {
      eq(OverdueCalculator.accruedCharge(115_000, rate, days), 0);
    });
  }

  it('accrues nothing on a settled balance', () => {
    eq(OverdueCalculator.accruedCharge(0, rate, 5), 0);
  });

  it('makes the compounded balance the original plus the charge', () => {
    const balance = OverdueCalculator.compoundedBalance(115_000, rate, 5);
    const charge = OverdueCalculator.accruedCharge(115_000, rate, 5);
    eq(balance, money(115_000).plus(charge).toString());
  });

  it('rounds money to the kobo', () => {
    const charge = OverdueCalculator.accruedCharge(123_456.78, rate, 3);
    assert.ok(charge.decimalPlaces() <= 2);
  });

  for (const [daysOut, expected] of [
    [7, DueReminderTier.SevenDays],
    [3, DueReminderTier.ThreeDays],
    [5, DueReminderTier.None],
    [30, DueReminderTier.None],
  ] as const) {
    it(`puts a loan ${daysOut} days out in tier ${expected}`, () => {
      assert.equal(OverdueCalculator.tierFor(addDays(MONDAY, daysOut), MONDAY, options), expected);
    });
  }

  for (const hours of [1, 12, 24]) {
    it(`gives the 24-hour tier ${hours}h out`, () => {
      assert.equal(OverdueCalculator.tierFor(addHours(MONDAY, hours), MONDAY, options), DueReminderTier.TwentyFourHours);
    });
  }

  it('does not give the final tier just outside its window', () => {
    assert.notEqual(OverdueCalculator.tierFor(addHours(MONDAY, 25), MONDAY, options), DueReminderTier.TwentyFourHours);
  });

  it('still gives the three-day notice to a loan three and a bit days out', () => {
    const now = new Date(Date.UTC(2026, 7, 17, 8, 0, 0));
    const payback = new Date(Date.UTC(2026, 7, 20, 18, 0, 0));
    assert.equal(OverdueCalculator.tierFor(payback, now, options), DueReminderTier.ThreeDays);
  });

  it('gives no reminder to a loan already past due', () => {
    assert.equal(OverdueCalculator.tierFor(addHours(MONDAY, -1), MONDAY, options), DueReminderTier.None);
  });

  for (const [offset, expected] of [
    [0, 0],
    [-1, 1],
    [-5, 5],
    [3, 0],
  ] as const) {
    it(`counts ${expected} whole days overdue for a payback ${offset} days away`, () => {
      assert.equal(OverdueCalculator.daysOverdue(addDays(MONDAY, offset), MONDAY), expected);
    });
  }
});

describe('LoanTypes', () => {
  for (const input of ['Personal-Loan', 'Personal Loan', 'Personal', 'personal', '  PERSONAL  ']) {
    it(`normalises "${input}" to Personal`, () => assert.equal(LoanTypes.normalise(input), LoanTypes.Personal));
  }

  for (const input of ['Mortgage', 'Business-Loan', 'Emergency', 'SalaryAdvance', 'Nonsense', '', '   ', null]) {
    it(`does not recognise ${JSON.stringify(input)}`, () => assert.equal(LoanTypes.normalise(input), null));
  }

  it('does not strip "Loan" from a product that is only that word', () => assert.equal(LoanTypes.normalise('Loan'), null));
  it('offers Personal only', () => assert.deepEqual(LoanTypes.All, ['Personal']));

  it('agrees between isKnown and normalise', () => {
    assert.equal(LoanTypes.isKnown('Personal-Loan'), true);
    assert.equal(LoanTypes.isKnown('Mortgage'), false);
    assert.equal(LoanTypes.isKnown('Business'), false);
    assert.equal(LoanTypes.isKnown(null), false);
  });
});

describe('LoanApprovalStatus rules', () => {
  it('treats Disbursed and PendingRepayment as outstanding, and only those', () => {
    assert.deepEqual(
      Object.values(LoanApprovalStatus).filter(isOutstanding),
      [LoanApprovalStatus.Disbursed, LoanApprovalStatus.PendingRepayment],
    );
  });

  it('treats outstanding and repaid loans as funded', () => {
    assert.deepEqual(
      Object.values(LoanApprovalStatus).filter(isFunded),
      [LoanApprovalStatus.Disbursed, LoanApprovalStatus.PendingRepayment, LoanApprovalStatus.Repaid],
    );
  });
});

function loan(overrides: Partial<LoanRequest> = {}): LoanRequest {
  const d = (n: number | string) => new Prisma.Decimal(n);
  return {
    id: 7,
    amount: d(100_000),
    amountToPayBack: d(115_000),
    amountRepaid: d(0),
    paybackDate: addDays(new Date(), 30),
    loanPurpose: 'Rent',
    loanType: 'Personal',
    approvedBy: 'lender@baboon.test',
    approvedByUserId: null,
    disbursedAt: null,
    repaidAt: null,
    sevenDayNoticeSentAt: null,
    threeDayNoticeSentAt: null,
    twentyFourHourNoticeSentAt: null,
    overdueAccrualDays: 0,
    overdueCharge: d(0),
    lastOverdueAccrualOn: null,
    finalAmountToPay: null,
    finalAmountSetAt: null,
    overdueNoticeSentAt: null,
    finalAmountNoticeSentAt: null,
    status: LoanApprovalStatus.Disbursed,
    userId: '00000000-0000-0000-0000-000000000001',
    createdAt: new Date(),
    modifiedAt: new Date(),
    initiatedBy: 'chidi@baboon.test',
    lastModifiedBy: null,
    ...overrides,
  };
}

describe('Loan mappings', () => {
  for (const [amount, toPayBack, expected] of [
    [100_000, 115_000, 15],
    [50_000, 50_000, 0],
    [30_000, 31_000, 3.33],
  ] as const) {
    it(`proposes ${expected}% interest on ${amount} -> ${toPayBack}`, () => eq(proposedInterest(amount, toPayBack), expected));
  }

  for (const amount of [0, -5]) {
    it(`proposes zero rather than dividing by a principal of ${amount}`, () => eq(proposedInterest(amount, 100), 0));
  }

  it('computes outstanding as what is promised less what has come back', () => {
    eq(outstandingAmount(loan({ amountRepaid: new Prisma.Decimal(50_000) })), 65_000);
  });

  it('never lets outstanding go negative', () => {
    eq(outstandingAmount(loan({ amountRepaid: new Prisma.Decimal(200_000) })), 0);
  });

  it('includes the overdue charge, and uses the frozen final figure once set', () => {
    eq(outstandingAmount(loan({ overdueCharge: new Prisma.Decimal('28.75') })), '115028.75');
    eq(outstandingAmount(loan({ overdueCharge: new Prisma.Decimal('28.75'), finalAmountToPay: new Prisma.Decimal(120_000) })), 120_000);
  });

  it('marks a loan due only when outstanding and its date has arrived', () => {
    const now = new Date();
    assert.equal(isDue(loan({ paybackDate: addDays(now, -1) }), now), true);
    assert.equal(isDue(loan({ paybackDate: now }), now), true);
    assert.equal(isDue(loan({ paybackDate: addDays(now, 1) }), now), false);
    assert.equal(isDue(loan({ paybackDate: addDays(now, -1), status: LoanApprovalStatus.Repaid }), now), false);
    assert.equal(isDue(loan({ paybackDate: addDays(now, -1), status: LoanApprovalStatus.Initiated }), now), false);
  });

  it('carries no borrower email on the market projection', () => {
    const dto = toMarketDto(loan(), 'Chidi Okeke');
    assert.equal(JSON.stringify(dto).includes('@'), false);
    assert.equal(dto.borrowerName, 'Chidi Okeke');
    assert.equal(dto.proposedInterest, 15);
    assert.equal(typeof dto.amount, 'number', 'decimals cross the wire as numbers');
  });

  it('carries the repayment position on the detail projection', () => {
    const dto = toDetailsDto(loan({ amountRepaid: new Prisma.Decimal(50_000) }), 'Chidi Okeke');
    assert.equal(dto.amountRepaid, 50_000);
    assert.equal(dto.outstandingAmount, 65_000);
    assert.equal(dto.isDue, false);
  });

  it("reports what is left to collect on the lender's projection", () => {
    const dto = toFundedDto(loan({ amountRepaid: new Prisma.Decimal(15_000) }), 'Chidi Okeke');
    assert.equal(dto.loanId, 7);
    assert.equal(dto.outstandingAmount, 100_000);
  });

  it('survives a missing user', () => assert.equal(fullName(null), 'Unknown'));
});

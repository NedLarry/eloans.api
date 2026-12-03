import { addDays, daysBetweenDates, utcDate } from '../common/dates.js';
import { Money, money, round2, ZERO, type MoneyLike } from '../common/money.js';
import type { LoanScheduleOptions } from '../config/app-config.js';

/** Which reminder, if any, a loan is due for right now. */
export enum DueReminderTier {
  None = 'None',
  SevenDays = 'SevenDays',
  ThreeDays = 'ThreeDays',
  TwentyFourHours = 'TwentyFourHours',
}

/**
 * The arithmetic behind due reminders and overdue penalties. Deliberately pure - no database,
 * no clock of its own, no configuration lookups - because every figure a borrower is chased
 * for comes out of here and needs to be assertable directly. All dates are read in UTC.
 */
export const OverdueCalculator = {
  /** The configured percentage as a fraction: 0.005% -> 0.00005. */
  dailyRate(options: Pick<LoanScheduleOptions, 'overDuePercentage'>): Money {
    return new Money(options.overDuePercentage).dividedBy(100);
  },

  isWorkingDay(day: Date): boolean {
    const dow = day.getUTCDay();
    return dow !== 0 && dow !== 6;
  },

  /** Working days between two dates, counting the later one. Weekends do not accrue. */
  workingDaysBetween(from: Date, to: Date): number {
    const start = utcDate(from);
    const end = utcDate(to);
    if (end <= start) return 0;

    let days = 0;
    for (let day = addDays(start, 1); day <= end; day = addDays(day, 1)) {
      if (OverdueCalculator.isWorkingDay(day)) days++;
    }
    return days;
  },

  /**
   * The balance after `workingDays` of compounding at `dailyRate` (a fraction). Iterated in
   * exact decimal rather than with Math.pow, which would lose cents on large balances.
   */
  compoundedBalance(balance: MoneyLike, dailyRate: MoneyLike, workingDays: number): Money {
    const start = money(balance);
    const rate = money(dailyRate);

    if (start.lte(0) || workingDays <= 0 || rate.lte(0)) {
      return round2(Money.max(ZERO, start));
    }

    let compounded = start;
    for (let day = 0; day < workingDays; day++) {
      compounded = compounded.plus(compounded.times(rate));
    }
    return round2(compounded);
  },

  /** The penalty alone: the compounded balance less what was already owed. */
  accruedCharge(balance: MoneyLike, dailyRate: MoneyLike, workingDays: number): Money {
    return round2(OverdueCalculator.compoundedBalance(balance, dailyRate, workingDays).minus(money(balance)));
  },

  /**
   * Which reminder a loan falls into, given how far off its payback date is. Returns the most
   * urgent tier that applies.
   */
  tierFor(paybackDate: Date, now: Date, options: Pick<LoanScheduleOptions, 'finalReminderHours' | 'dueReminderDays'>): DueReminderTier {
    if (paybackDate <= now) return DueReminderTier.None;

    if (paybackDate.getTime() - now.getTime() <= options.finalReminderHours * 3_600_000) {
      return DueReminderTier.TwentyFourHours;
    }

    // Whole calendar days remaining, so a loan 3.4 days out still gets the three-day notice.
    const daysOut = daysBetweenDates(now, paybackDate);
    if (options.dueReminderDays.includes(daysOut)) {
      return daysOut >= 7 ? DueReminderTier.SevenDays : DueReminderTier.ThreeDays;
    }

    return DueReminderTier.None;
  },

  /** Whole days a loan is past its payback date; zero if it is not yet due. */
  daysOverdue(paybackDate: Date, now: Date): number {
    return utcDate(now) <= utcDate(paybackDate) ? 0 : daysBetweenDates(paybackDate, now);
  },
};

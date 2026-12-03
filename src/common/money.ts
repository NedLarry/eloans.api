import { Decimal } from 'decimal.js';

/**
 * Exact decimal arithmetic for money. C# `decimal` carries ~28 significant digits and
 * `decimal.Round` rounds half to even, so this clone does the same: binary floating point is
 * never used for a balance.
 */
export const Money = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_EVEN });
export type Money = InstanceType<typeof Money>;

/** Anything a monetary value can arrive as: a Prisma Decimal, a number, or a string. */
export type MoneyLike = Money | Decimal.Value | { toString(): string };

export const ZERO = new Money(0);

export function money(value: MoneyLike | null | undefined): Money {
  if (value === null || value === undefined) return ZERO;
  if (value instanceof Money) return value;
  if (typeof value === 'number' || typeof value === 'string') return new Money(value);
  return new Money(value.toString());
}

export function moneyOrNull(value: MoneyLike | null | undefined): Money | null {
  return value === null || value === undefined ? null : money(value);
}

/** decimal.Round(x, 2): half to even. */
export function round2(value: MoneyLike): Money {
  return money(value).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN);
}

/** For the wire: C# serialised decimals as JSON numbers, not strings. */
export function toNumber(value: MoneyLike | null | undefined): number {
  return money(value).toNumber();
}

export function toNumberOrNull(value: MoneyLike | null | undefined): number | null {
  return value === null || value === undefined ? null : money(value).toNumber();
}

/** For a NUMERIC(18,2) column write. */
export function toDb(value: MoneyLike): string {
  return round2(value).toFixed(2);
}

export function max(a: MoneyLike, b: MoneyLike): Money {
  return Money.max(money(a), money(b));
}

export function sum<T>(items: readonly T[], pick: (item: T) => MoneyLike): Money {
  return items.reduce<Money>((acc, item) => acc.plus(money(pick(item))), ZERO);
}

const n2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const n0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** C# "N2": thousands separators, two decimal places, e.g. 115,000.00. */
export function formatN2(value: MoneyLike): string {
  return n2.format(round2(value).toNumber());
}

/** C# "N0". */
export function formatN0(value: MoneyLike): string {
  return n0.format(money(value).toNumber());
}

/** True when the value has no more than two decimal places - nothing finer than a kobo. */
export function hasAtMostTwoDecimals(value: number): boolean {
  if (!Number.isFinite(value)) return false;
  return new Money(value).decimalPlaces() <= 2;
}

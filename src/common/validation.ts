import { Transform } from 'class-transformer';
import { ValidateBy, type ValidationOptions } from 'class-validator';
import { parseUtcDate } from './dates.js';
import { hasAtMostTwoDecimals } from './money.js';

/**
 * A FluentValidation-style rule: a predicate over the value and the whole object, with the
 * message the C# validator used. Rules on one property all run, so a caller sees every
 * failure at once.
 */
export function Rule<T = unknown, O = Record<string, unknown>>(
  name: string,
  predicate: (value: T, object: O) => boolean,
  message: string,
  options?: ValidationOptions,
): PropertyDecorator {
  return ValidateBy(
    {
      name,
      validator: {
        validate: (value, args) => predicate(value as T, (args?.object ?? {}) as O),
        defaultMessage: () => message,
      },
    },
    options,
  );
}

/**
 * Numbers arrive as JSON numbers or numeric strings (ASP.NET's web defaults read both).
 * Anything else becomes NaN so the type rule reports it.
 */
export const ToNumber = (): PropertyDecorator =>
  Transform(({ value }) => {
    if (value === null || value === undefined || value === '') return value;
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return Number.NaN;
  });

/** ISO dates, read as UTC when no zone is given. Unparseable values become null. */
export const ToUtcDate = (): PropertyDecorator => Transform(({ value }) => (value === undefined ? undefined : parseUtcDate(value)));

/** Strings stay strings; numbers sent where a string is expected are kept as text. */
export const ToText = (): PropertyDecorator =>
  Transform(({ value }) => (typeof value === 'number' || typeof value === 'boolean' ? String(value) : value));

/** Booleans as true/false or "true"/"false"/"1"/"0". */
export const ToBoolean = (): PropertyDecorator =>
  Transform(({ value }) => {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const v = value.trim().toLowerCase();
      if (v === 'true' || v === '1') return true;
      if (v === 'false' || v === '0' || v === '') return false;
    }
    return value;
  });

export const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** A money amount: a finite number with nothing finer than a kobo. */
export const MoneyAmount = (property: string, options?: ValidationOptions): PropertyDecorator =>
  Rule<unknown>(
    'moneyAmount',
    (value) => value === null || value === undefined || (isFiniteNumber(value) && hasAtMostTwoDecimals(value)),
    `${property} must be a number with at most two decimal places.`,
    options,
  );

export const OptionalText = (property: string, maxLength = 1000): PropertyDecorator =>
  Rule<unknown>(
    'optionalText',
    (value) => value === null || value === undefined || (typeof value === 'string' && value.length <= maxLength),
    `${property} must be text of at most ${maxLength} characters.`,
  );

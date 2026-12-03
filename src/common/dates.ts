const MS_PER_DAY = 86_400_000;

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** Midnight UTC of the given instant - C# `DateTime.Date` on a UTC value. */
export function utcDate(value: Date): Date {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

export function addDays(value: Date, days: number): Date {
  return new Date(value.getTime() + days * MS_PER_DAY);
}

export function addHours(value: Date, hours: number): Date {
  return new Date(value.getTime() + hours * 3_600_000);
}

export function addMinutes(value: Date, minutes: number): Date {
  return new Date(value.getTime() + minutes * 60_000);
}

/** Whole days between two UTC midnights. */
export function daysBetweenDates(from: Date, to: Date): number {
  return Math.round((utcDate(to).getTime() - utcDate(from).getTime()) / MS_PER_DAY);
}

/**
 * Reads a date sent by a client. A value with no zone designator is taken as UTC, the way the
 * C# handler applied DateTimeKind.Utc to it - JavaScript would otherwise read it as local time.
 */
export function parseUtcDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== 'string' || value.trim() === '') return null;

  let text = value.trim();
  const hasTime = /T|\s\d{1,2}:/.test(text);
  const hasZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(text);
  if (hasTime && !hasZone) text = `${text.replace(' ', 'T')}Z`;

  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** C# "d MMMM yyyy", e.g. "16 August 2026". Rendered in UTC. */
export function formatLongDate(value: Date): string {
  return `${value.getUTCDate()} ${MONTHS[value.getUTCMonth()]} ${value.getUTCFullYear()}`;
}

/** C# "HH:mm 'UTC'". */
export function formatTimeUtc(value: Date): string {
  const hh = String(value.getUTCHours()).padStart(2, '0');
  const mm = String(value.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm} UTC`;
}

/** C# "d MMMM yyyy 'at' HH:mm 'UTC'". */
export function formatTimestamp(value: Date = new Date()): string {
  return `${formatLongDate(value)} at ${formatTimeUtc(value)}`;
}

/** yyyyMMdd in UTC. */
export function compactDate(value: Date = new Date()): string {
  return `${value.getUTCFullYear()}${String(value.getUTCMonth() + 1).padStart(2, '0')}${String(value.getUTCDate()).padStart(2, '0')}`;
}

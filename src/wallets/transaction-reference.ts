import { randomUUID } from 'node:crypto';
import { compactDate } from '../common/dates.js';

/**
 * Generates the reference a user quotes back to support, e.g. `RPY-20260816-7F3A9C21`. The
 * date makes it readable at a glance; the random tail makes it unique without a round trip.
 */
export const TransactionReference = {
  create(prefix: string, now: Date = new Date()): string {
    return `${prefix}-${compactDate(now)}-${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  },
  forRepayment: () => TransactionReference.create('RPY'),
  forDisbursement: () => TransactionReference.create('DSB'),
  forFunding: () => TransactionReference.create('FND'),
  forWithdrawal: () => TransactionReference.create('WDR'),
  /** The reversal of a withdrawal is keyed on it, so it can be applied only once. */
  reversalOf: (withdrawalReference: string) => `RVS-${withdrawalReference}`,
};

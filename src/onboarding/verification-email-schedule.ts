/**
 * Decides when an unverified address is due another verification email.
 *
 * The retry job wakes every five minutes, which catches a missed sign-up email quickly; on its
 * own it would mail the same person twelve times an hour forever. This backs the retries off
 * and stops after MaximumSends - five emails spread over about fifteen hours, the registration
 * one included.
 */
export const VerificationEmailSchedule = {
  /** Total emails per address, the registration one included. */
  MaximumSends: 5,

  /** Gap required before the next send, indexed by how many have already gone out. */
  BackoffMinutes: [5, 30, 120, 720] as readonly number[],

  isDue(sendCount: number, lastSentAt: Date | null | undefined, asOf: Date): boolean {
    if (sendCount >= VerificationEmailSchedule.MaximumSends) return false;

    // Never sent - the registration email failed outright, or predates the job.
    if (sendCount <= 0 || !lastSentAt) return true;

    return asOf.getTime() - lastSentAt.getTime() >= VerificationEmailSchedule.gapMs(sendCount);
  },

  /** When the next email is due, or null once the address has had its last one. */
  nextDueAt(sendCount: number, lastSentAt: Date | null | undefined, now: Date = new Date()): Date | null {
    if (sendCount >= VerificationEmailSchedule.MaximumSends) return null;
    if (sendCount <= 0 || !lastSentAt) return now;
    return new Date(lastSentAt.getTime() + VerificationEmailSchedule.gapMs(sendCount));
  },

  gapMs(sendCount: number): number {
    const backoff = VerificationEmailSchedule.BackoffMinutes;
    return backoff[Math.min(sendCount - 1, backoff.length - 1)]! * 60_000;
  },
};

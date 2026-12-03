import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { errorMessage } from '../common/errors.js';
import { normaliseEmail, UsersService } from '../auth/users.service.js';
import { EmailManager } from '../emails/email-manager.js';
import type { User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { VerificationEmailSchedule } from './verification-email-schedule.js';

/** Issues and sends email-verification links, and counts how many have gone out. */
@Injectable()
export class EmailVerificationService {
  private readonly logger = new Logger(EmailVerificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly emails: EmailManager,
  ) {}

  /** Sends unconditionally - used at registration, where the first email is always wanted. */
  send(user: User): Promise<boolean> {
    return this.sendInternal(user, false);
  }

  /** Sends only if the schedule says this address is due. What the retry job calls. */
  sendIfDue(user: User): Promise<boolean> {
    return this.sendInternal(user, true);
  }

  /** Stamps the address as confirmed so the retry job stops considering it. */
  async markConfirmed(email: string): Promise<void> {
    const now = new Date();
    await this.prisma.emailVerification.updateMany({
      where: { email: normaliseEmail(email) },
      data: { confirmedAt: now, modifiedAt: now },
    });
  }

  private async sendInternal(user: User, respectSchedule: boolean): Promise<boolean> {
    try {
      if (user.emailConfirmed) return false;

      const email = normaliseEmail(user.email);
      const existing = await this.prisma.emailVerification.findUnique({ where: { email } });
      const now = new Date();

      if (respectSchedule && existing && !VerificationEmailSchedule.isDue(existing.sendCount, existing.lastSentAt, now)) {
        return false;
      }

      const token = this.users.generateEmailConfirmationToken(user);
      const tokenHash = createHash('sha256').update(token).digest('hex');

      // Replaced rather than accumulated: only the newest token is live. Committed BEFORE the
      // send, so a permanently failing address still backs off and eventually stops.
      const verification = await this.prisma.emailVerification.upsert({
        where: { email },
        create: { email, tokenHash, sendCount: 1, lastSentAt: now, createdAt: now, modifiedAt: now },
        update: { tokenHash, sendCount: { increment: 1 }, lastSentAt: now, modifiedAt: now },
      });

      await this.emails.sendEmailVerificationToken(token, user);

      this.logger.log(`Verification email ${verification.sendCount} of ${VerificationEmailSchedule.MaximumSends} sent to ${user.email}`);
      return true;
    } catch (error) {
      this.logger.error(`Could not send a verification token to ${user.email}: ${errorMessage(error)}`);
      return false;
    }
  }
}

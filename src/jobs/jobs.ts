import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { errorMessage } from '../common/errors.js';
import { runWithRequestContext } from '../common/request-context.js';
import { formatLongDate, utcDate } from '../common/dates.js';
import { formatN2, money, toDb } from '../common/money.js';
import { AppConfig } from '../config/app-config.js';
import { LoanApprovalStatus } from '../domain/domain.js';
import { EmailManager } from '../emails/email-manager.js';
import { Prisma, type LoanRequest, type User } from '../generated/prisma/client.js';
import { outstandingAmount } from '../loans/loan-mappings.js';
import { DueReminderTier, OverdueCalculator } from '../loans/overdue-calculator.js';
import { EmailVerificationService } from '../onboarding/email-verification.service.js';
import { USER_REGISTERED, type UserRegisteredEvent } from '../onboarding/onboarding.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PeriodicJob } from './periodic-job.js';
import { WalletProvisioningService } from './wallet-provisioning.service.js';

const OUTSTANDING = [LoanApprovalStatus.Disbursed, LoanApprovalStatus.PendingRepayment];

/**
 * The side effects of a sign-up: the virtual account and wallet, and the first verification
 * email. Both run off the request (sign-up should not sit behind a third party or an SMTP
 * round trip) and re-read the user, since the request has finished by the time they run. If
 * either fails, the jobs below pick the user up.
 */
@Injectable()
export class UserRegisteredHandlers {
  private readonly logger = new Logger(UserRegisteredHandlers.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly provisioning: WalletProvisioningService,
    private readonly verification: EmailVerificationService,
  ) {}

  @OnEvent(USER_REGISTERED, { async: true, promisify: true })
  async createAccountAndWallet(event: UserRegisteredEvent): Promise<void> {
    await runWithRequestContext({}, async () => {
      try {
        const user = await this.prisma.user.findUnique({ where: { id: event.userId } });
        if (!user) {
          this.logger.warn(`No user found with id ${event.userId}; skipping wallet creation.`);
          return;
        }
        await this.provisioning.createAccountAndWallet(user);
      } catch (error) {
        this.logger.error(`Error creating the account and wallet for ${event.email}: ${errorMessage(error)}`);
      }
    });
  }

  @OnEvent(USER_REGISTERED, { async: true, promisify: true })
  async sendVerificationEmail(event: UserRegisteredEvent): Promise<void> {
    await runWithRequestContext({}, async () => {
      try {
        const user = await this.prisma.user.findUnique({ where: { id: event.userId } });
        if (!user) {
          this.logger.warn(`No user found with id ${event.userId} while sending their verification email`);
          return;
        }
        await this.verification.send(user);
      } catch (error) {
        this.logger.error(`Error sending the verification email for ${event.email}: ${errorMessage(error)}`);
      }
    });
  }
}

/** Every ten minutes: the reconciliation net for wallets the registration handler missed. */
@Injectable()
export class CreateAccountAndWalletJob extends PeriodicJob {
  protected readonly intervalMs = 10 * 60_000;

  constructor(
    config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly provisioning: WalletProvisioningService,
  ) {
    super(config);
  }

  async runOnce(): Promise<void> {
    // false, not null: administrators carry null and are never given a wallet.
    const pending = await this.prisma.user.findMany({ where: { walletCreated: false }, orderBy: { createdAt: 'asc' } });

    for (const user of pending) {
      if (this.isStopping) return;
      await this.provisioning.createAccountAndWallet(user);
    }
  }
}

/**
 * Every five minutes: users who have not confirmed their email get another link - but only
 * when the backoff schedule says they are due, so this is not a mail loop.
 */
@Injectable()
export class SendEmailVerificationJob extends PeriodicJob {
  protected readonly intervalMs = 5 * 60_000;
  /** Cap per pass, so a backlog does not go out as one burst that reads as a spam run. */
  private static readonly BatchSize = 50;

  constructor(
    config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly verification: EmailVerificationService,
  ) {
    super(config);
  }

  async runOnce(): Promise<void> {
    const unverified = await this.prisma.user.findMany({
      where: { emailConfirmed: false },
      orderBy: { id: 'asc' },
      take: SendEmailVerificationJob.BatchSize,
    });
    if (unverified.length === 0) return;

    let sent = 0;
    for (const user of unverified) {
      if (this.isStopping) return;
      if (await this.verification.sendIfDue(user)) sent++;
    }

    this.logger.log(`${unverified.length} unverified, ${sent} sent, ${unverified.length - sent} not yet due or exhausted`);
  }
}

type LoanWithUser = LoanRequest & { user: User };

/**
 * Hourly: reminds borrowers at seven days, three days and 24 hours out. Each tier stamps its own
 * column, so each reminder goes once - and the stamp is written BEFORE sending, so a broken mail
 * server loses one nudge rather than turning into a barrage when it comes back.
 */
@Injectable()
export class LoanDueNotificationJob extends PeriodicJob {
  protected readonly intervalMs = 60 * 60_000;
  private static readonly BatchSize = 100;

  constructor(
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly emails: EmailManager,
  ) {
    super(config);
  }

  async runOnce(now: Date = new Date()): Promise<void> {
    const options = this.config.loans;

    // Only loans still owing and still ahead of their date; past-due loans belong to the overdue job.
    const upcoming = (await this.prisma.loanRequest.findMany({
      where: { status: { in: OUTSTANDING }, paybackDate: { gt: now } },
      include: { user: true },
      orderBy: { paybackDate: 'asc' },
      take: LoanDueNotificationJob.BatchSize,
    })) as LoanWithUser[];

    let sent = 0;

    for (const loan of upcoming) {
      if (this.isStopping) return;

      const tier = OverdueCalculator.tierFor(loan.paybackDate, now, options);
      const column = stampColumn(tier);
      if (!column || loan[column] !== null) continue;

      const wallet = await this.prisma.wallet.findUnique({ where: { userId: loan.userId }, include: { walletAccount: true } });

      const stamped = await this.prisma.loanRequest.updateMany({
        where: { id: loan.id, [column]: null },
        data: { [column]: now, modifiedAt: now },
      });
      // Another instance stamped it first.
      if (stamped.count === 0) continue;

      try {
        await this.emails.sendLoanDueReminder(loan.user, { loan, wallet, options, tier });
        sent++;
      } catch (error) {
        this.logger.error(`Could not send the ${tier} reminder for loan ${loan.id}: ${errorMessage(error)}`);
      }
    }

    if (sent > 0) this.logger.log(`${sent} due reminder(s) sent from ${upcoming.length} upcoming loan(s)`);
  }
}

function stampColumn(tier: DueReminderTier): 'sevenDayNoticeSentAt' | 'threeDayNoticeSentAt' | 'twentyFourHourNoticeSentAt' | null {
  switch (tier) {
    case DueReminderTier.SevenDays:
      return 'sevenDayNoticeSentAt';
    case DueReminderTier.ThreeDays:
      return 'threeDayNoticeSentAt';
    case DueReminderTier.TwentyFourHours:
      return 'twentyFourHourNoticeSentAt';
    default:
      return null;
  }
}

/**
 * Hourly sweep of loans past their payback date: accrues the late charge, blacklists the
 * borrower, and freezes the final settlement figure once the accrual window closes. One job,
 * because all three key off the same query.
 *
 * Every step is idempotent against the row it writes, so it can run twenty-four times a day
 * without charging twenty-four days of interest: accrual is derived from working days actually
 * elapsed, blacklisting checks for an active entry, and each notice stamps its own column.
 */
@Injectable()
export class OverdueLoanJob extends PeriodicJob {
  protected readonly intervalMs = 60 * 60_000;
  private static readonly BatchSize = 100;

  constructor(
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly emails: EmailManager,
  ) {
    super(config);
  }

  async runOnce(now: Date = new Date()): Promise<void> {
    const options = this.config.loans;
    const dailyRate = OverdueCalculator.dailyRate(options);

    const overdue = (await this.prisma.loanRequest.findMany({
      where: { status: { in: OUTSTANDING }, paybackDate: { lt: now } },
      include: { user: true },
      orderBy: { paybackDate: 'asc' },
      take: OverdueLoanJob.BatchSize,
    })) as LoanWithUser[];

    if (overdue.length === 0) return;

    let accrued = 0;
    let blacklisted = 0;
    let frozen = 0;

    for (const loan of overdue) {
      if (this.isStopping) return;

      try {
        const daysOverdue = OverdueCalculator.daysOverdue(loan.paybackDate, now);
        const changes: Prisma.LoanRequestUpdateInput = {};

        // ---- accrue: derived from working days elapsed, not incremented per pass, so missed
        // days are still charged after downtime and two passes compute the same figure.
        if (loan.finalAmountToPay === null) {
          const elapsed = Math.min(options.overdueAccrualWorkingDays, OverdueCalculator.workingDaysBetween(loan.paybackDate, now));
          if (elapsed > loan.overdueAccrualDays) {
            // Recomputed from the agreed repayment, so a pass cannot compound on its own output.
            const charge = OverdueCalculator.accruedCharge(loan.amountToPayBack, dailyRate, elapsed);
            loan.overdueAccrualDays = elapsed;
            loan.lastOverdueAccrualOn = utcDate(now);
            loan.overdueCharge = new Prisma.Decimal(toDb(charge));
            loan.status = LoanApprovalStatus.PendingRepayment;
            Object.assign(changes, {
              overdueAccrualDays: elapsed,
              lastOverdueAccrualOn: utcDate(now),
              overdueCharge: toDb(charge),
              status: LoanApprovalStatus.PendingRepayment,
              modifiedAt: now,
            });
            accrued++;
          }
        }

        // ---- freeze: the debt stops growing and the borrower has one number to settle against.
        let justFrozen = false;
        if (loan.finalAmountToPay === null && loan.overdueAccrualDays >= options.overdueAccrualWorkingDays) {
          const final = money(loan.amountToPayBack).plus(money(loan.overdueCharge));
          loan.finalAmountToPay = new Prisma.Decimal(toDb(final));
          loan.finalAmountSetAt = now;
          Object.assign(changes, { finalAmountToPay: toDb(final), finalAmountSetAt: now, modifiedAt: now });
          justFrozen = true;
          frozen++;
          this.logger.log(`Loan ${loan.id} final amount frozen at ${final.toFixed(2)} after ${loan.overdueAccrualDays} working days`);
        }

        // ---- blacklist: the flag every eligibility check reads, and the entry that says why.
        let justBlacklisted = false;
        if (daysOverdue >= options.blacklistAfterDaysOverdue) {
          const active = await this.prisma.blacklistEntry.count({ where: { userId: loan.userId, loanRequestId: loan.id, liftedAt: null } });
          justBlacklisted = active === 0;
        }

        const outstanding = outstandingAmount(loan);

        await this.prisma.inTransaction(async (tx) => {
          if (Object.keys(changes).length > 0) {
            await tx.loanRequest.update({ where: { id: loan.id }, data: changes });
          }
          if (justBlacklisted) {
            await tx.blacklistEntry.create({
              data: {
                userId: loan.userId,
                userEmail: loan.user.email,
                loanRequestId: loan.id,
                amountOutstanding: toDb(outstanding),
                daysOverdue,
                reason:
                  `Overdue repayment: loan #${loan.id} passed its payback date of ${formatLongDate(loan.paybackDate)} ` +
                  `by ${daysOverdue} day(s) with ${formatN2(outstanding)} outstanding.`,
                createdAt: now,
                modifiedAt: now,
              },
            });
            await tx.user.update({ where: { id: loan.userId }, data: { isBlacklisted: true } });
          }
        });

        if (justBlacklisted) {
          blacklisted++;
          this.logger.warn(`Blacklisted ${loan.user.email} - loan ${loan.id} is ${daysOverdue} day(s) overdue with ${formatN2(outstanding)} outstanding`);
        }

        await this.notify(loan, daysOverdue, justBlacklisted, justFrozen, now);
      } catch (error) {
        this.logger.error(`Could not process overdue loan ${loan.id}: ${errorMessage(error)}`);
      }
    }

    this.logger.log(`${overdue.length} overdue loan(s) - ${accrued} charged, ${blacklisted} blacklisted, ${frozen} final amount(s) set`);
  }

  /**
   * Sends whichever notice this pass earned. The final-amount notice wins where both apply: it
   * carries the settlement figure, which supersedes the general overdue warning.
   */
  private async notify(loan: LoanWithUser, daysOverdue: number, justBlacklisted: boolean, justFrozen: boolean, now: Date): Promise<void> {
    const sendFinal = justFrozen && loan.finalAmountNoticeSentAt === null;
    const sendOverdue = !sendFinal && justBlacklisted && loan.overdueNoticeSentAt === null;
    if (!sendFinal && !sendOverdue) return;

    const wallet = await this.prisma.wallet.findUnique({ where: { userId: loan.userId }, include: { walletAccount: true } });
    const model = { loan, wallet, options: this.config.loans, daysOverdue };

    // Stamped before sending, for the same reason as the due reminders.
    const column = sendFinal ? 'finalAmountNoticeSentAt' : 'overdueNoticeSentAt';
    const stamped = await this.prisma.loanRequest.updateMany({ where: { id: loan.id, [column]: null }, data: { [column]: now } });
    if (stamped.count === 0) return;

    try {
      if (sendFinal) await this.emails.sendLoanFinalAmountNotice(loan.user, model);
      else await this.emails.sendLoanOverdueNotice(loan.user, model);
    } catch (error) {
      this.logger.error(`Could not send the overdue notice for loan ${loan.id}: ${errorMessage(error)}`);
    }
  }
}

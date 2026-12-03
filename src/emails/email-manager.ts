import { Injectable, Logger } from '@nestjs/common';
import { formatLongDate, formatTimestamp, formatTimeUtc } from '../common/dates.js';
import { errorMessage } from '../common/errors.js';
import { formatN2, money, type MoneyLike } from '../common/money.js';
import { AppConfig, type LoanScheduleOptions } from '../config/app-config.js';
import type { LoanRequest, Wallet, WalletAccount } from '../generated/prisma/client.js';
import { DueReminderTier } from '../loans/overdue-calculator.js';
import { outstandingAmount } from '../loans/loan-mappings.js';
import { EmailDispatcher } from './email-dispatcher.js';
import { EmailTemplateRenderer } from './email-template-renderer.js';

/** The person an email goes to. */
export interface EmailRecipient {
  firstName: string;
  lastName: string;
  email: string;
}

/**
 * Everything the three loan notices render. The wallet details are the point of the
 * "how to pay" block: a chasing email with no account number to pay into is just an accusation.
 */
export interface LoanNoticeModel {
  loan: LoanRequest;
  wallet: (Wallet & { walletAccount: WalletAccount | null }) | null;
  options: LoanScheduleOptions;
  /** Which reminder this is; ignored by the overdue notices. */
  tier?: DueReminderTier;
  daysOverdue?: number;
}

const bankName = (m: LoanNoticeModel) => m.wallet?.walletAccount?.bankName ?? 'your eLoans wallet';
const accountNumber = (m: LoanNoticeModel) => m.wallet?.walletAccount?.bankAccountNumber ?? m.wallet?.walletIdentifier ?? '-';
const accountName = (m: LoanNoticeModel) => m.wallet?.walletAccount?.bankAccountName ?? '-';

const Money = (amount: MoneyLike) => formatN2(money(amount));
const year = () => String(new Date().getUTCFullYear());

/**
 * Composes the transactional emails and hands them to the dispatcher. Each send builds its
 * own message, and every message carries both a plain-text and an HTML part.
 */
@Injectable()
export class EmailManager {
  private readonly logger = new Logger(EmailManager.name);

  constructor(
    private readonly config: AppConfig,
    private readonly renderer: EmailTemplateRenderer,
    private readonly dispatcher: EmailDispatcher,
  ) {}

  private get baseUrl() {
    return this.config.app.baseUrl;
  }

  private get clientUrl() {
    return this.config.app.clientUrl;
  }

  private get supportEmail() {
    return this.config.app.supportEmail;
  }

  private get expiryHours() {
    return this.config.app.tokenExpiryHours;
  }

  /** The token rides in the button's URL, so confirming is one click. */
  async sendEmailVerificationToken(token: string, user: EmailRecipient): Promise<void> {
    // Escaped, not concatenated: an unescaped '+' in a query string decodes as a space, which
    // fails in a way that looks exactly like an expired token.
    const actionUrl = `${this.baseUrl}/api/Onboarding/verify-email?email=${encodeURIComponent(user.email)}&token=${encodeURIComponent(token)}`;

    const html = this.renderer.render('EmailVerification.html', {
      FirstName: user.firstName,
      Email: user.email,
      ActionUrl: actionUrl,
      ExpiryHours: this.expiryHours,
      SupportEmail: this.supportEmail,
      Year: year(),
    });

    const text =
      `Hi ${user.firstName},\n\n` +
      `Confirm your email address to finish setting up your eLoans account:\n\n${actionUrl}\n\n` +
      `This link expires in ${this.expiryHours} hours and can only be used once.\n\n` +
      `Didn't sign up? Ignore this email.\n`;

    await this.send(user, 'Verify your email address', html, text);
  }

  /**
   * Points at the reset page, not the API: email clients strip forms, so the fields live on the
   * page behind this link, which posts to /api/Onboarding/reset-password.
   */
  async sendPasswordResetToken(token: string, user: EmailRecipient): Promise<void> {
    const actionUrl = `${this.clientUrl}/reset-password.html?email=${encodeURIComponent(user.email)}&token=${encodeURIComponent(token)}`;
    const requestedAt = formatTimestamp();

    const html = this.renderer.render('PasswordReset.html', {
      FirstName: user.firstName,
      Email: user.email,
      ActionUrl: actionUrl,
      ExpiryHours: this.expiryHours,
      RequestedAt: requestedAt,
      SupportEmail: this.supportEmail,
      Year: year(),
    });

    const text =
      `Hi ${user.firstName},\n\n` +
      `A password reset was requested for ${user.email} on ${requestedAt}.\n\n` +
      `Choose a new password here:\n\n${actionUrl}\n\n` +
      `This link expires in ${this.expiryHours} hours and can only be used once.\n` +
      `Didn't ask for this? Ignore this email and your password stays as it is.\n`;

    await this.send(user, 'Reset your password', html, text);
  }

  /** A security notice: how someone finds out their account was taken over. */
  async sendPasswordResetSuccessEmail(user: EmailRecipient): Promise<void> {
    const changedAt = formatTimestamp();

    const html = this.renderer.render('PasswordResetSuccess.html', {
      FirstName: user.firstName,
      Email: user.email,
      ChangedAt: changedAt,
      SignInUrl: `${this.clientUrl}/`,
      SupportEmail: this.supportEmail,
      Year: year(),
    });

    const text =
      `Hi ${user.firstName},\n\n` +
      `The password for your eLoans account (${user.email}) was changed on ${changedAt}.\n\n` +
      `Sign in: ${this.clientUrl}/\n\n` +
      `Wasn't you? Reset your password again straight away and email ${this.supportEmail}.\n`;

    await this.send(user, 'Your password was changed', html, text);
  }

  /** One template for all three tiers; tone, colour and subject move together with urgency. */
  async sendLoanDueReminder(user: EmailRecipient, model: LoanNoticeModel): Promise<void> {
    const { loan } = model;
    const due = formatLongDate(loan.paybackDate);

    const tier =
      model.tier === DueReminderTier.SevenDays
        ? {
            eyebrow: 'Payment reminder',
            heading: 'Your loan is due in 7 days',
            subject: `Loan #${loan.id} is due in 7 days`,
            message: `A heads-up: loan #${loan.id} falls due on ${due}. Nothing to do yet if you have the balance ready - this is just so it does not creep up on you.`,
            accent: '#0e6b4f',
            preheader: `Loan #${loan.id} is due on ${due}.`,
          }
        : model.tier === DueReminderTier.ThreeDays
          ? {
              eyebrow: 'Payment due soon',
              heading: 'Your loan is due in 3 days',
              subject: `Loan #${loan.id} is due in 3 days`,
              message: `Loan #${loan.id} falls due on ${due}. If your wallet is short, move the money across now so the repayment does not fail on the day.`,
              accent: '#7a5a12',
              preheader: `Three days until loan #${loan.id} is due.`,
            }
          : {
              eyebrow: 'Due tomorrow',
              heading: 'Your loan is due in 24 hours',
              subject: `Loan #${loan.id} is due tomorrow`,
              message: `Loan #${loan.id} is due on ${due} at ${formatTimeUtc(loan.paybackDate)} - about 24 hours from now. Make sure the balance is in your wallet: after the due date a late charge of ${model.options.overDuePercentage}% per working day starts to build, and your account is restricted once it is a day overdue.`,
              accent: '#96291c',
              preheader: `Loan #${loan.id} is due in about 24 hours.`,
            };

    const repaymentUrl = `${this.clientUrl}/dashboard/loan-repayment`;

    const html = this.renderer.render('LoanDueReminder.html', {
      FirstName: user.firstName,
      Email: user.email,
      Eyebrow: tier.eyebrow,
      Heading: tier.heading,
      Preheader: tier.preheader,
      Message: tier.message,
      AccentColour: tier.accent,
      LoanId: loan.id,
      LoanType: loan.loanType ?? 'Loan',
      AmountDue: Money(outstandingAmount(loan)),
      AmountRepaid: Money(loan.amountRepaid),
      PaybackDate: due,
      BankName: bankName(model),
      AccountNumber: accountNumber(model),
      AccountName: accountName(model),
      ActionUrl: repaymentUrl,
      SupportEmail: this.supportEmail,
      Year: year(),
    });

    const text =
      `Hi ${user.firstName},\n\n${tier.message}\n\n` +
      `Loan #${loan.id} (${loan.loanType ?? ''}) - amount due ${Money(outstandingAmount(loan))}, due ${due}.\n\n` +
      `To pay: transfer to ${bankName(model)}, account ${accountNumber(model)} (${accountName(model)}), ` +
      `then repay from ${repaymentUrl}\n`;

    await this.send(user, tier.subject, html, text);
  }

  /** The loan went overdue and the account is restricted. */
  async sendLoanOverdueNotice(user: EmailRecipient, model: LoanNoticeModel): Promise<void> {
    const { loan, options } = model;
    const repaymentUrl = `${this.clientUrl}/dashboard/loan-repayment`;
    const daysOverdue = model.daysOverdue ?? 0;

    const html = this.renderer.render('LoanOverdueBlacklist.html', {
      FirstName: user.firstName,
      Email: user.email,
      LoanId: loan.id,
      LoanType: loan.loanType ?? 'Loan',
      DaysOverdue: daysOverdue,
      PaybackDate: formatLongDate(loan.paybackDate),
      AmountDue: Money(outstandingAmount(loan)),
      AmountToPayBack: Money(loan.amountToPayBack),
      OverdueCharge: Money(loan.overdueCharge),
      AmountRepaid: Money(loan.amountRepaid),
      OverDuePercentage: String(options.overDuePercentage),
      AccrualWorkingDays: options.overdueAccrualWorkingDays,
      BankName: bankName(model),
      AccountNumber: accountNumber(model),
      AccountName: accountName(model),
      ActionUrl: repaymentUrl,
      SupportEmail: this.supportEmail,
      Year: year(),
    });

    const text =
      `Hi ${user.firstName},\n\n` +
      `Loan #${loan.id} passed its payback date of ${formatLongDate(loan.paybackDate)} and is now ${daysOverdue} day(s) overdue. ` +
      `Your account has been blacklisted for overdue repayment and you cannot request a new loan until it is settled.\n\n` +
      `Balance outstanding: ${Money(outstandingAmount(loan))} ` +
      `(agreed ${Money(loan.amountToPayBack)} + late charge ${Money(loan.overdueCharge)} - repaid ${Money(loan.amountRepaid)}).\n` +
      `The late charge compounds at ${options.overDuePercentage}% per working day for up to ` +
      `${options.overdueAccrualWorkingDays} working days.\n\n` +
      `To pay: transfer to ${bankName(model)}, account ${accountNumber(model)} (${accountName(model)}), ` +
      `then repay from ${repaymentUrl}\n`;

    await this.send(user, `Loan #${loan.id} is overdue - your account has been restricted`, html, text);
  }

  /** The frozen settlement figure, once the penalty window has run its course. */
  async sendLoanFinalAmountNotice(user: EmailRecipient, model: LoanNoticeModel): Promise<void> {
    const { loan, options } = model;
    const final = Money(outstandingAmount(loan));
    const repaymentUrl = `${this.clientUrl}/dashboard/loan-repayment`;

    const html = this.renderer.render('LoanFinalAmount.html', {
      FirstName: user.firstName,
      Email: user.email,
      LoanId: loan.id,
      LoanType: loan.loanType ?? 'Loan',
      Amount: Money(loan.amount),
      PaybackDate: formatLongDate(loan.paybackDate),
      FinalAmount: final,
      FinalAmountSetAt: formatLongDate(loan.finalAmountSetAt ?? new Date()),
      AmountToPayBack: Money(loan.amountToPayBack),
      OverdueCharge: Money(loan.overdueCharge),
      AmountRepaid: Money(loan.amountRepaid),
      OverDuePercentage: String(options.overDuePercentage),
      AccrualWorkingDays: loan.overdueAccrualDays,
      BankName: bankName(model),
      AccountNumber: accountNumber(model),
      AccountName: accountName(model),
      ActionUrl: repaymentUrl,
      SupportEmail: this.supportEmail,
      Year: year(),
    });

    const text =
      `Hi ${user.firstName},\n\n` +
      `Loan #${loan.id} (${loan.loanType ?? ''}) of ${Money(loan.amount)}, due ${formatLongDate(loan.paybackDate)}, is OVERDUE.\n\n` +
      `The late charge ran for ${loan.overdueAccrualDays} working days at ${options.overDuePercentage}% per working day and has now stopped. ` +
      `The FINAL AMOUNT TO PAY to close this loan is ${final}. It will not increase further.\n\n` +
      `Made up of: agreed repayment ${Money(loan.amountToPayBack)} + late charge ${Money(loan.overdueCharge)} - already repaid ${Money(loan.amountRepaid)}.\n\n` +
      `To pay: transfer ${final} to ${bankName(model)}, account ${accountNumber(model)} (${accountName(model)}), reference LOAN-${loan.id}, ` +
      `then repay loan #${loan.id} in full from ${repaymentUrl}\n`;

    await this.send(user, `Final amount to close loan #${loan.id}`, html, text);
  }

  private async send(user: EmailRecipient, subject: string, html: string, text: string): Promise<void> {
    try {
      await this.dispatcher.send({
        from: { name: this.config.email.fromName, address: this.config.email.fromEmail },
        to: { name: `${user.firstName} ${user.lastName}`, address: user.email },
        subject,
        text,
        html,
      });
      this.logger.log(`Sent "${subject}" to ${user.email}`);
    } catch (error) {
      this.logger.error(`Could not send "${subject}" to ${user.email}: ${errorMessage(error)}`);
      throw error;
    }
  }
}

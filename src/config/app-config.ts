import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** One administrator to create at start-up. Admins are seeded, never registered. */
export interface AdminSeedAccount {
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber?: string | null;
  password?: string | null;
  stateOfResidence?: string | null;
  employmentStatus?: string | null;
}

export type EmailMode = 'Local' | 'Smtp';
export type PaymentProvider = 'Instantly' | 'Mock';
export type SecureSocketOptions = 'None' | 'Auto' | 'StartTls' | 'StartTlsWhenAvailable' | 'SslOnConnect';

/**
 * The "Loans" schedule, read once so the jobs, the eligibility rules and the emails all quote
 * the same penalty rate and accrual window.
 */
export interface LoanScheduleOptions {
  /**
   * Daily penalty as a PERCENT: 0.005 means 0.005% per working day, not 0.5%. On a 115,000
   * balance that is about 5.75 a day.
   */
  overDuePercentage: number;
  /** Working days the penalty compounds for before the total is frozen. */
  overdueAccrualWorkingDays: number;
  /** Days past the payback date before the borrower is blacklisted. */
  blacklistAfterDaysOverdue: number;
  /** Days before the payback date that a reminder goes out. */
  dueReminderDays: number[];
  /** Hours before the payback date for the final reminder (the "TwentyFourHours" tier). */
  finalReminderHours: number;
}

const DEV_JWT_SECRET = 'averyverysecretkeyFromaGalaxyfarfaraway-dev-only';

function str(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function optional(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

function int(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function num(name: string, fallback: number): number {
  const parsed = Number.parseFloat(process.env[name] ?? '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === 'true' || value === '1' || value === 'yes') return true;
  if (value === 'false' || value === '0' || value === 'no') return false;
  return fallback;
}

function oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  const raw = optional(name);
  if (raw === undefined) return fallback;
  const match = allowed.find((a) => a.toLowerCase() === raw.toLowerCase());
  if (!match) {
    throw new Error(`Unknown ${name} '${raw}'. Use ${allowed.join(', ')}.`);
  }
  return match;
}

/**
 * Typed configuration, read from the environment once at start-up. The keys mirror the C#
 * appsettings.json sections (App, Loans, Seeding, JwtSettings, EmailConnection,
 * InstantlyConnection, PaymentProvider) and default to the same values. Nomba is gone: the
 * Instantly gateway is the payment provider, and Mock is the offline stand-in for tests.
 */
@Injectable()
export class AppConfig {
  readonly nodeEnv = str('NODE_ENV', 'development');
  readonly isProduction = this.nodeEnv === 'production';
  readonly port = int('PORT', 5277);

  readonly databaseUrl = str('DATABASE_URL', '');

  readonly app = {
    /** Where the API answers - the verification link points here. */
    baseUrl: str('APP_BASE_URL', 'http://localhost:5277').replace(/\/+$/, ''),
    /** Where the reset page and sign-in live; falls back to baseUrl. */
    clientUrl: (optional('APP_CLIENT_URL') ?? str('APP_BASE_URL', 'http://localhost:5277')).replace(/\/+$/, ''),
    supportEmail: str('APP_SUPPORT_EMAIL', 'support@eloans.test'),
    /** Both the token lifespan and the expiry the emails state, so the two cannot drift. */
    tokenExpiryHours: int('APP_TOKEN_EXPIRY_HOURS', 24) > 0 ? int('APP_TOKEN_EXPIRY_HOURS', 24) : 24,
  };

  readonly jwt = {
    secret: str('JWT_SECRET', DEV_JWT_SECRET),
    issuer: str('JWT_ISSUER', 'AboveAverageConsult'),
    audience: str('JWT_AUDIENCE', 'https://www.google.com'),
    /** A missing or non-positive value falls back to 60, rather than issuing expired tokens. */
    expiresMinutes: int('JWT_EXPIRES_MINUTES', 60) > 0 ? int('JWT_EXPIRES_MINUTES', 60) : 60,
  };

  /** Signs email-confirmation and password-reset tokens. */
  readonly tokenSecret =
    optional('TOKEN_SECRET') ?? createHash('sha256').update(`user-tokens:${this.jwt.secret}`).digest('hex');

  readonly loans: LoanScheduleOptions = {
    overDuePercentage: num('LOANS_OVERDUE_PERCENTAGE', 0.005),
    overdueAccrualWorkingDays: int('LOANS_OVERDUE_ACCRUAL_WORKING_DAYS', 5),
    blacklistAfterDaysOverdue: int('LOANS_BLACKLIST_AFTER_DAYS_OVERDUE', 1),
    dueReminderDays: str('LOANS_DUE_REMINDER_DAYS', '7,3')
      .split(',')
      .map((d) => Number.parseInt(d.trim(), 10))
      .filter((d) => Number.isFinite(d)),
    finalReminderHours: int('LOANS_FINAL_REMINDER_HOURS', 24),
  };

  readonly seeding = {
    enabled: bool('SEEDING_ENABLED', !this.isProduction),
    admins: loadAdmins(),
  };

  readonly jobsEnabled = bool('JOBS_ENABLED', true);

  readonly email = {
    mode: oneOf<EmailMode>('EMAIL_MODE', ['Local', 'Smtp'], 'Local'),
    localDirectory: optional('EMAIL_LOCAL_DIRECTORY') ?? resolve(process.cwd(), 'SentEmails'),
    host: str('EMAIL_HOST', 'localhost'),
    port: int('EMAIL_PORT', 25),
    username: optional('EMAIL_USERNAME'),
    /** Set this and SMTP authentication is used; leave it out for a local catcher. */
    password: optional('EMAIL_PASSWORD'),
    secureSocketOptions: oneOf<SecureSocketOptions>(
      'EMAIL_SECURE_SOCKET_OPTIONS',
      ['None', 'Auto', 'StartTls', 'StartTlsWhenAvailable', 'SslOnConnect'],
      'Auto',
    ),
    fromName: str('EMAIL_FROM_NAME', 'eLoans'),
    fromEmail: str('EMAIL_FROM_EMAIL', 'no-reply@eloans.test').trim(),
  };

  /**
   * Instantly - the payment gateway in Instantly.gateway.api - unless set to Mock, which answers
   * locally with no network (the e2e tests use it). Mock is refused in production.
   */
  readonly paymentProvider = oneOf<PaymentProvider>('PAYMENT_PROVIDER', ['Instantly', 'Mock'], 'Instantly');

  readonly instantly = {
    /** The gateway's origin. Locally, Instantly.gateway.api on its default port. */
    baseUrl: str('INSTANTLY_BASE_URL', 'http://localhost:5139'),
    /** This merchant's sk_test_… or sk_live_… key; `npm run instantly:setup` issues one locally. */
    secretKey: str('INSTANTLY_SECRET_KEY', ''),
    /** The whsec_… secret Instantly returned when this API's webhook endpoint was set. */
    webhookSecret: str('INSTANTLY_WEBHOOK_SECRET', ''),
    signatureToleranceSeconds: int('INSTANTLY_SIGNATURE_TOLERANCE_SECONDS', 300),
    timeoutSeconds: int('INSTANTLY_TIMEOUT_SECONDS', 30),
  };

  /** Fails at start-up rather than on the first request that needs the missing value. */
  validate(): void {
    const problems: string[] = [];

    if (!this.databaseUrl) problems.push('DATABASE_URL is required');

    if (this.isProduction) {
      if (this.jwt.secret === DEV_JWT_SECRET) problems.push('JWT_SECRET must be set in production');
      if (this.paymentProvider === 'Mock') {
        problems.push('PAYMENT_PROVIDER=Mock moves no real money and is refused in production');
      }
    }

    if (Buffer.byteLength(this.jwt.secret, 'utf8') < 32) {
      problems.push('JWT_SECRET must be at least 32 bytes for HS256');
    }

    if (problems.length > 0) {
      throw new Error(`Configuration is invalid: ${problems.join('; ')}`);
    }
  }
}

/**
 * Administrators are configuration, not registration. SEED_ADMINS (inline JSON) wins over
 * SEED_ADMINS_FILE, so a password can be supplied out of source control.
 */
function loadAdmins(): AdminSeedAccount[] {
  const inline = optional('SEED_ADMINS');
  const file = str('SEED_ADMINS_FILE', 'config/seed-admins.json');

  let raw: unknown = [];
  if (inline) {
    raw = JSON.parse(inline);
  } else if (existsSync(resolve(process.cwd(), file))) {
    raw = JSON.parse(readFileSync(resolve(process.cwd(), file), 'utf8'));
  }

  if (!Array.isArray(raw)) {
    throw new Error('SEED_ADMINS / SEED_ADMINS_FILE must contain a JSON array of administrators');
  }

  return (raw as AdminSeedAccount[]).filter(
    (a) => typeof a?.email === 'string' && a.email.trim() !== '' && typeof a?.firstName === 'string' && a.firstName.trim() !== '',
  );
}

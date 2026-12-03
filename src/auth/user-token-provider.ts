import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppConfig } from '../config/app-config.js';

export type TokenPurpose = 'EmailConfirmation' | 'ResetPassword';

interface TokenPayload {
  /** user id */
  u: string;
  /** purpose */
  p: TokenPurpose;
  /** issued at, epoch ms */
  t: number;
  /** security stamp at issue */
  s: string;
}

/**
 * Issues and checks the email-confirmation and password-reset tokens, the job ASP.NET
 * Identity's DataProtectorTokenProvider did.
 *
 * A token is a signed claim of {user, purpose, issued-at, security stamp}. It expires after
 * App token-expiry hours - the same figure the emails quote - and dies early whenever the
 * user's security stamp rotates, which a password reset does. Nothing is stored server side.
 */
@Injectable()
export class UserTokenProvider {
  constructor(private readonly config: AppConfig) {}

  generate(purpose: TokenPurpose, userId: string, securityStamp: string, now = new Date()): string {
    const payload: TokenPayload = { u: userId, p: purpose, t: now.getTime(), s: securityStamp };
    const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    return `${body}.${this.sign(body)}`;
  }

  validate(purpose: TokenPurpose, token: string | null | undefined, userId: string, securityStamp: string, now = new Date()): boolean {
    if (!token) return false;

    const [body, signature] = token.trim().split('.');
    if (!body || !signature) return false;

    const expected = Buffer.from(this.sign(body));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;

    let payload: TokenPayload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
    } catch {
      return false;
    }

    const lifespanMs = this.config.app.tokenExpiryHours * 3_600_000;

    return (
      payload.p === purpose &&
      payload.u === userId &&
      payload.s === securityStamp &&
      typeof payload.t === 'number' &&
      now.getTime() - payload.t <= lifespanMs &&
      payload.t <= now.getTime() + 60_000
    );
  }

  private sign(body: string): string {
    return createHmac('sha256', this.config.tokenSecret).update(body).digest('base64url');
  }
}

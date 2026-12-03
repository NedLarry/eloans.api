import { Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppConfig } from '../config/app-config.js';

/** `t=<unix>,v1=<hex>[,v1=…]`. */
export const INSTANTLY_SIGNATURE_HEADER = 'instantly-signature';

const fixedTimeEquals = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/** An Instantly webhook whose signature has been verified. */
export interface InstantlyWebhookEvent {
  id: string;
  type: string;
  /** False when the event's test/live mode differs from the configured key's: authentic, but must not move money here. */
  modeMatches: boolean;
  data: Record<string, unknown>;
}

/**
 * Verifies Instantly's `Instantly-Signature: t=<unix>,v1=<hex>[,v1=…]`, where each v1 is
 * HMAC-SHA256(secret, "{t}.{raw body}"). Several v1 values appear during a secret rotation;
 * any one matching is enough. Fails closed: with no INSTANTLY_WEBHOOK_SECRET every delivery is
 * refused. A signed timestamp outside the tolerance is refused as a replay.
 */
@Injectable()
export class InstantlyWebhookVerifier {
  private readonly logger = new Logger(InstantlyWebhookVerifier.name);

  /** The clock the replay window is measured against. Replaced in tests. */
  now: () => Date = () => new Date();

  constructor(private readonly config: AppConfig) {}

  verify(rawBody: Buffer | string, signatureHeader: string | null | undefined): InstantlyWebhookEvent | null {
    const { webhookSecret: secret, secretKey, signatureToleranceSeconds } = this.config.instantly;

    if (!secret || secret.trim() === '') {
      this.logger.error('Instantly webhook refused: INSTANTLY_WEBHOOK_SECRET is not configured');
      return null;
    }

    const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');

    if (!signatureHeader || signatureHeader.trim() === '' || !this.signatureMatches(signatureHeader, secret, body, signatureToleranceSeconds)) {
      this.logger.warn('Instantly webhook refused: bad, stale or missing signature');
      return null;
    }

    let envelope: Record<string, unknown>;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      envelope = Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k.toLowerCase(), v]));
    } catch {
      this.logger.error('Instantly sent a correctly signed webhook that is not valid JSON');
      return null;
    }

    const { id, type, livemode, data } = envelope;
    if (typeof id !== 'string' || id === '' || typeof type !== 'string' || type === '' || !data || typeof data !== 'object' || Array.isArray(data)) {
      this.logger.error('Instantly sent a correctly signed webhook without an id, type or data');
      return null;
    }

    return { id, type, modeMatches: (livemode === true) === secretKey.startsWith('sk_live_'), data: data as Record<string, unknown> };
  }

  static compute(secret: string, timestamp: number, body: string): string {
    return createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex');
  }

  private signatureMatches(header: string, secret: string, body: string, toleranceSeconds: number): boolean {
    let timestamp: number | null = null;
    const signatures: string[] = [];

    for (const part of header.split(',')) {
      const index = part.indexOf('=');
      if (index < 0) continue;
      const key = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      if (key === 't' && /^-?\d+$/.test(value)) timestamp = Number(value);
      else if (key === 'v1') signatures.push(value);
    }

    if (timestamp === null || Math.abs(Math.floor(this.now().getTime() / 1000) - timestamp) > toleranceSeconds) {
      return false;
    }

    const expected = Buffer.from(InstantlyWebhookVerifier.compute(secret, timestamp, body), 'ascii');
    return signatures.some((s) => fixedTimeEquals(expected, Buffer.from(s, 'ascii')));
  }
}

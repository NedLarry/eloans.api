import { Injectable, Logger } from '@nestjs/common';
import { addMinutes } from '../common/dates.js';
import { PinVerificationResult } from '../common/errors.js';
import { PasswordHasher } from '../auth/password-hasher.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface PinOutcome {
  succeeded: boolean;
  message: string;
}

/**
 * Sets, changes and checks the transaction PIN.
 *
 * Only a hash is stored, and the lockout is load-bearing: a four-digit PIN is ten thousand
 * guesses, which is minutes of scripted requests without something to stop them.
 */
@Injectable()
export class TransactionPinService {
  /** Wrong attempts before the PIN locks. */
  static readonly MaximumFailedAttempts = 5;
  /** How long it stays locked. Long enough to make scripting pointless. */
  static readonly LockoutMinutes = 15;
  static readonly PinLength = 4;

  private readonly logger = new Logger(TransactionPinService.name);

  constructor(private readonly prisma: PrismaService) {}

  async hasPin(userId: string | null): Promise<boolean> {
    if (!userId) return false;
    return (await this.prisma.transactionPin.count({ where: { userId } })) > 0;
  }

  async setPin(userId: string, pin: string): Promise<PinOutcome> {
    const reason = TransactionPinService.wellFormedReason(pin);
    if (reason) return { succeeded: false, message: reason };

    // Changing a PIN has to prove knowledge of the current one. Letting Set overwrite
    // silently would turn a stolen session into a stolen wallet.
    if (await this.hasPin(userId)) {
      return { succeeded: false, message: 'You already have a transaction PIN. Use the change endpoint instead.' };
    }

    const now = new Date();
    await this.prisma.transactionPin.create({
      data: { userId, pinHash: await PasswordHasher.hash(pin), createdAt: now, modifiedAt: now },
    });

    this.logger.log(`Transaction PIN set for ${userId}`);
    return { succeeded: true, message: 'Transaction PIN created.' };
  }

  async changePin(userId: string, currentPin: string, newPin: string): Promise<PinOutcome> {
    const reason = TransactionPinService.wellFormedReason(newPin);
    if (reason) return { succeeded: false, message: reason };

    const verification = await this.verify(userId, currentPin);
    if (verification.result !== PinVerificationResult.Ok) {
      return { succeeded: false, message: verification.message };
    }

    if (currentPin === newPin) {
      return { succeeded: false, message: 'Your new PIN must be different from the current one.' };
    }

    await this.prisma.transactionPin.update({
      where: { userId },
      data: { pinHash: await PasswordHasher.hash(newPin), failedAttempts: 0, lockedOutUntil: null, modifiedAt: new Date() },
    });

    this.logger.log(`Transaction PIN changed for ${userId}`);
    return { succeeded: true, message: 'Transaction PIN changed.' };
  }

  /**
   * Checks a PIN and records the attempt: failures count towards lockout and a success clears
   * the count, so this is never a read-only call.
   */
  async verify(userId: string, pin: string | null | undefined): Promise<{ result: PinVerificationResult; message: string }> {
    const record = await this.prisma.transactionPin.findUnique({ where: { userId } });

    if (!record) {
      return {
        result: PinVerificationResult.NotSet,
        message: 'You have not set a transaction PIN yet. Set one before moving money.',
      };
    }

    const now = new Date();

    if (record.lockedOutUntil && record.lockedOutUntil > now) {
      const minutes = Math.max(1, Math.ceil((record.lockedOutUntil.getTime() - now.getTime()) / 60_000));
      return {
        result: PinVerificationResult.LockedOut,
        message: `Too many incorrect PIN attempts. Try again in ${minutes} minute(s).`,
      };
    }

    // An empty PIN is a wrong PIN, and it counts as an attempt - otherwise the lockout is
    // trivially avoided by probing with blanks.
    const verified = typeof pin === 'string' && pin.trim() !== '' && (await PasswordHasher.verify(record.pinHash, pin));

    if (!verified) {
      const attempts = record.failedAttempts + 1;
      const locked = attempts >= TransactionPinService.MaximumFailedAttempts;

      await this.prisma.transactionPin.update({
        where: { id: record.id },
        data: locked
          ? { failedAttempts: 0, lockedOutUntil: addMinutes(now, TransactionPinService.LockoutMinutes), modifiedAt: now }
          : { failedAttempts: attempts, modifiedAt: now },
      });

      this.logger.warn(`Incorrect transaction PIN for ${userId}. Locked: ${locked}`);

      return locked
        ? {
            result: PinVerificationResult.LockedOut,
            message: `Too many incorrect PIN attempts. Try again in ${TransactionPinService.LockoutMinutes} minutes.`,
          }
        : { result: PinVerificationResult.Incorrect, message: 'That transaction PIN is incorrect.' };
    }

    // A correct PIN wipes the slate, so mistyping twice then getting it right does not creep
    // towards a lockout over the course of a day.
    await this.prisma.transactionPin.update({
      where: { id: record.id },
      data: { failedAttempts: 0, lockedOutUntil: null, lastUsedAt: now, modifiedAt: now },
    });

    return { result: PinVerificationResult.Ok, message: 'PIN accepted.' };
  }

  /** Why a PIN is unacceptable, or null when it is fine. */
  static wellFormedReason(pin: string | null | undefined): string | null {
    if (!pin || pin.trim() === '' || pin.length !== TransactionPinService.PinLength || !/^[0-9]+$/.test(pin)) {
      return `Your transaction PIN must be exactly ${TransactionPinService.PinLength} digits.`;
    }

    // The first guesses anyone makes.
    if (new Set(pin).size === 1) {
      return 'That PIN is too easy to guess. Avoid repeating the same digit.';
    }

    if (TransactionPinService.isSequential(pin)) {
      return 'That PIN is too easy to guess. Avoid running sequences like 1234.';
    }

    return null;
  }

  private static isSequential(pin: string): boolean {
    let ascending = true;
    let descending = true;

    for (let i = 1; i < pin.length; i++) {
      const step = pin.charCodeAt(i) - pin.charCodeAt(i - 1);
      if (step !== 1) ascending = false;
      if (step !== -1) descending = false;
    }

    return ascending || descending;
  }
}

import { ArgumentMetadata, Injectable, Logger, PipeTransform } from '@nestjs/common';
import { PinVerificationResult, TransactionPinError } from '../common/errors.js';
import { RequestContext } from '../common/request-context.js';
import { TransactionPinService } from './transaction-pin.service.js';

const PIN_PROTECTED = Symbol('eloans:pin-protected');

/** A request body that moves money and so must carry the caller's transaction PIN. */
export interface PinProtectedBody {
  transactionPin?: string | null;
}

/**
 * Marks a request DTO as moving money. Decorating the class is the whole of the opt-in - the
 * equivalent of implementing IPinProtectedRequest - and the check then cannot be forgotten
 * in a handler or reordered after a balance has been touched.
 */
export function PinProtected(): ClassDecorator {
  return (target) => {
    Reflect.defineMetadata(PIN_PROTECTED, true, target);
  };
}

export function isPinProtected(type: unknown): boolean {
  return typeof type === 'function' && Reflect.getMetadata(PIN_PROTECTED, type) === true;
}

/**
 * Verifies the transaction PIN before any money-moving handler runs.
 *
 * Registered as a global pipe AFTER the validation pipe: malformed input is rejected before
 * a PIN attempt is counted against the lockout, and a verified PIN is the last thing before
 * the handler touches money. It runs inside the audit interceptor, so refusals are recorded.
 */
@Injectable()
export class TransactionPinPipe implements PipeTransform {
  private readonly logger = new Logger('TransactionPin');

  constructor(
    private readonly pins: TransactionPinService,
    private readonly context: RequestContext,
  ) {}

  async transform(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
    if (metadata.type !== 'body' || !isPinProtected(metadata.metatype)) {
      return value;
    }

    const userId = this.context.userId;
    if (!userId) {
      throw new TransactionPinError(PinVerificationResult.NotSet, 'You must be signed in to authorise this.');
    }

    const pin = (value as PinProtectedBody | null)?.transactionPin;
    const { result, message } = await this.pins.verify(userId, pin);

    if (result !== PinVerificationResult.Ok) {
      // The PIN itself is never logged, only the outcome.
      this.logger.warn(`PIN check ${result} for ${userId} on ${metadata.metatype?.name ?? 'request'}`);
      throw new TransactionPinError(result, message);
    }

    return value;
  }
}

import { CallHandler, ExecutionContext, Injectable, NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { from, lastValueFrom, type Observable } from 'rxjs';
import type { MoneyLike } from '../common/money.js';
import { AuditService, deriveAction } from './audit.service.js';

type Input = Record<string, unknown>;

export interface AuditOptions {
  action: string;
  entityType?: string;
  /** Read from the request (route params, query and body merged) when the id is known up front. */
  entityId?: (input: Input) => string | null | undefined;
  amount?: (input: Input) => MoneyLike | null | undefined;
}

const AUDIT = 'eloans:audit';
const AUDIT_EXEMPT = 'eloans:audit-exempt';

/**
 * Gives an endpoint a stable action name and the entity and amount a generic snapshot cannot
 * infer. Everything is audited whether or not it carries this - it only adds detail.
 */
export const Audit = (options: AuditOptions | string): MethodDecorator =>
  SetMetadata(AUDIT, typeof options === 'string' ? { action: options } : options);

/**
 * Marks an endpoint that is NOT audited: high-frequency polling reads that would bury the trail
 * in noise. A deliberate decision to keep no record, so never for anything that changes state
 * or reads someone else's data.
 */
export const AuditExempt = (): MethodDecorator => SetMetadata(AUDIT_EXEMPT, true);

/**
 * The port of AuditBehavior: audited by default, opted out of rather than in.
 *
 * Registered first among the interceptors and wrapping validation and the PIN check (both run
 * inside `next.handle()`), so refused paths - the ones an investigation cares about - are
 * recorded too.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const handler = context.getHandler();

    if (this.reflector.get<boolean>(AUDIT_EXEMPT, handler)) {
      return next.handle();
    }

    const req = context.switchToHttp().getRequest<Request>();
    const input: Input = {
      ...(req.params ?? {}),
      ...((req.query as Input) ?? {}),
      ...(req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? (req.body as Input) : {}),
    };

    const options = this.reflector.get<AuditOptions>(AUDIT, handler);
    const descriptor = options
      ? {
          action: options.action,
          entityType: options.entityType ?? null,
          entityId: options.entityId?.(input) ?? null,
          amount: options.amount?.(input) ?? null,
        }
      : { action: deriveAction(handler.name[0]!.toUpperCase() + handler.name.slice(1)) };

    return from(this.audit.run(descriptor, input, () => lastValueFrom(next.handle(), { defaultValue: undefined })));
  }
}

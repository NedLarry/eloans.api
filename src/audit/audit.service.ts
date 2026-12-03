import { Injectable, Logger } from '@nestjs/common';
import { isBaseResponse } from '../common/base-response.js';
import { errorMessage, TransactionPinError } from '../common/errors.js';
import { toDb, type MoneyLike } from '../common/money.js';
import { RequestContext } from '../common/request-context.js';
import { AuditOutcome } from '../domain/domain.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** The audit metadata for one action. */
export interface AuditDescriptor {
  /** Stable name for the action, e.g. `Loan.Repay`. Stable enough to filter on. */
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  /** Value moved, for anything financial. Reported on directly. */
  amount?: MoneyLike | null;
  /** The transaction reference, once one has been minted. */
  reference?: string | null;
}

/**
 * Substrings that mark a property as secret-bearing, matched anywhere in the name. An
 * exact-name list leaked ConfirmPin in the C# API's first attempt; substring matching fails
 * the safe way round.
 */
const SECRET_MARKERS = ['pin', 'password', 'token', 'secret', 'credential', 'otp'];

/** Exact names redacted on top of the markers - too short to match safely as substrings. */
const REDACTED_EXACT = new Set(['bvn', 'nin']);

/** Postgres text is unbounded, but an audit row is evidence, not a payload dump. */
const MAX_SNAPSHOT_LENGTH = 4000;

/** Payload properties worth lifting onto the audit row when present. */
const AMOUNT_PROPERTIES = ['amountPaid', 'amount', 'transactAmount'];

export function isSecret(propertyName: string): boolean {
  const lower = propertyName.toLowerCase();
  return REDACTED_EXACT.has(lower) || SECRET_MARKERS.some((marker) => lower.includes(marker));
}

/** `GetMyWalletQuery` -> `GetMyWallet`: the name a request gets when it declares none. */
export function deriveAction(typeName: string): string {
  for (const suffix of ['CommandHandler', 'QueryHandler', 'Command', 'Query']) {
    if (typeName.endsWith(suffix) && typeName.length > suffix.length) {
      return typeName.slice(0, -suffix.length);
    }
  }
  return typeName;
}

function truncate(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  return value.length <= max ? value : value.slice(0, max);
}

/** An amount the caller sent may be anything; a malformed one is dropped, never thrown. */
function safeAmount(value: MoneyLike | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  try {
    return toDb(value);
  } catch {
    return null;
  }
}

function safeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  // Anything richer is summarised rather than walked - a snapshot should not drag a nested
  // structure (and whatever secrets it holds) into the audit table.
  return Array.isArray(value) ? '[array]' : '[object]';
}

/** Serialises the request with every secret-bearing property replaced by `[redacted]`. */
export function snapshot(payload: unknown): string | null {
  try {
    if (payload === null || payload === undefined || typeof payload !== 'object') return null;

    const scrubbed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      scrubbed[key] = isSecret(key) ? '[redacted]' : safeValue(value);
    }

    return truncate(JSON.stringify(scrubbed), MAX_SNAPSHOT_LENGTH);
  } catch {
    return null;
  }
}

/** Reads success, message, amount and reference off a BaseResponse-shaped result. */
export function readOutcome(response: unknown): { succeeded: boolean; message: string | null; amount: MoneyLike | null; reference: string | null } {
  if (response === null || response === undefined) {
    return { succeeded: false, message: 'No response', amount: null, reference: null };
  }

  if (!isBaseResponse(response)) {
    // Not an envelope - reaching the end without throwing is the best signal available.
    return { succeeded: true, message: null, amount: null, reference: null };
  }

  const data = (response.data ?? null) as Record<string, unknown> | null;
  let amount: MoneyLike | null = null;
  let reference: string | null = null;

  if (data && typeof data === 'object') {
    for (const name of AMOUNT_PROPERTIES) {
      const value = data[name];
      if (typeof value === 'number' || typeof value === 'string') {
        amount = value;
        break;
      }
    }
    if (typeof data.reference === 'string') reference = data.reference;
  }

  return { succeeded: response.success, message: response.message ?? null, amount, reference };
}

/**
 * Writes the audit trail.
 *
 * Never throws into the caller: an audit write that fails must not roll back or block the
 * business operation. Each row is committed on its own, outside whatever transaction the
 * operation used, so a refused or rolled-back action still leaves its trace.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly context: RequestContext,
  ) {}

  /**
   * Runs an action and records it - success, refusal or exception alike. A BaseResponse with
   * `success: false` is a refusal (Denied), not a success; a PIN failure is Denied; anything
   * thrown is a Failure. The response fills in the amount and reference the request could not
   * know (a "settle in full" repayment, a server-minted reference).
   */
  async run<T>(descriptor: AuditDescriptor, payload: unknown, operation: () => Promise<T>): Promise<T> {
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);

    try {
      const response = await operation();
      const outcome = readOutcome(response);

      await this.record(
        {
          ...descriptor,
          amount: descriptor.amount ?? outcome.amount,
          reference: descriptor.reference ?? outcome.reference,
        },
        outcome.succeeded ? AuditOutcome.Success : AuditOutcome.Denied,
        outcome.message,
        payload,
        elapsed(),
      );

      return response;
    } catch (error) {
      if (error instanceof TransactionPinError) {
        // The most security-relevant thing this table records.
        await this.record(descriptor, AuditOutcome.Denied, `PIN check failed: ${error.result}`, payload, elapsed());
      } else {
        await this.record(descriptor, AuditOutcome.Failure, errorMessage(error), payload, elapsed());
      }
      throw error;
    }
  }

  /** Records an attempt. `payload` is snapshotted with its secrets redacted. */
  async record(
    descriptor: AuditDescriptor,
    outcome: AuditOutcome,
    statusMessage: string | null,
    payload?: unknown,
    durationMs = 0,
  ): Promise<void> {
    const now = new Date();

    const entry: Prisma.AuditTrailCreateInput = {
      action: descriptor.action,
      outcome,
      entityType: descriptor.entityType ?? null,
      entityId: descriptor.entityId ?? null,
      amount: safeAmount(descriptor.amount),
      reference: descriptor.reference ?? null,
      statusMessage: truncate(statusMessage, 1000),
      requestSnapshot: payload === undefined ? null : snapshot(payload),
      durationMs,
      userId: this.context.userId,
      userEmail: this.context.email,
      userRoles: this.context.roles,
      ipAddress: this.context.ipAddress,
      userAgent: truncate(this.context.userAgent, 512),
      httpMethod: this.context.httpMethod,
      path: truncate(this.context.path, 512),
      correlationId: this.context.correlationId,
      createdAt: now,
      modifiedAt: now,
      initiatedBy: this.context.email,
    };

    try {
      await this.prisma.auditTrail.create({ data: entry });
    } catch (error) {
      // Loud, because a gap in the trail is itself a compliance problem - but not thrown,
      // because failing the user's transaction over it would be worse.
      this.logger.error(
        `AUDIT WRITE FAILED for ${entry.action} by ${entry.userEmail ?? 'anonymous'}. The action itself was not affected. ${errorMessage(error)}`,
      );
    }
  }
}

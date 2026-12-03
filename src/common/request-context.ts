import { Injectable } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';

/** The signed-in caller, as read from a verified access token. */
export interface AuthUser {
  id: string;
  email: string | null;
  name: string | null;
  roles: string[];
}

export interface RequestStore {
  req?: Request;
  user?: AuthUser;
  correlationId: string;
}

const storage = new AsyncLocalStorage<RequestStore>();

/** Opens a request scope. Called by the middleware for HTTP, and by jobs for their own work. */
export function runWithRequestContext<T>(store: Partial<RequestStore>, fn: () => T): T {
  return storage.run({ correlationId: store.correlationId ?? randomUUID(), ...store }, fn);
}

export function currentStore(): RequestStore | undefined {
  return storage.getStore();
}

/**
 * Who is calling and from where - the port of IUserContext and IRequestContext.
 *
 * Every accessor returns null for an anonymous caller or outside a request rather than
 * throwing: audit and other cross-cutting code runs on unauthenticated requests too, and a
 * missing claim must never be the reason an audit row is lost.
 */
@Injectable()
export class RequestContext {
  private get store(): RequestStore | undefined {
    return storage.getStore();
  }

  private get req(): Request | undefined {
    return this.store?.req;
  }

  get user(): AuthUser | null {
    return this.store?.user ?? null;
  }

  get userId(): string | null {
    return this.user?.id ?? null;
  }

  /**
   * The caller's id, for queries that must be scoped to them. Throws rather than returning
   * null, because a missing filter value would widen the query to every user's rows.
   */
  requireUserId(): string {
    const id = this.userId;
    if (!id) throw new Error('No signed-in user on this request.');
    return id;
  }

  get email(): string | null {
    return this.user?.email ?? null;
  }

  get name(): string | null {
    return this.user?.name ?? null;
  }

  /** Comma-separated role claims, denormalised for the audit row. */
  get roles(): string | null {
    const roles = this.user?.roles ?? [];
    return roles.length > 0 ? roles.join(',') : null;
  }

  /**
   * Prefers X-Forwarded-For: behind a load balancer the socket address is the balancer's,
   * the same value for every user and useless in an audit trail.
   */
  get ipAddress(): string | null {
    const forwarded = this.req?.headers['x-forwarded-for'];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (first && first.trim() !== '') return first.split(',')[0]!.trim();
    return this.req?.socket?.remoteAddress ?? null;
  }

  get userAgent(): string | null {
    return this.req?.headers['user-agent'] ?? null;
  }

  get httpMethod(): string | null {
    return this.req?.method ?? null;
  }

  get path(): string | null {
    return this.req ? this.req.originalUrl.split('?')[0]! : null;
  }

  get correlationId(): string | null {
    return this.store?.correlationId ?? null;
  }
}

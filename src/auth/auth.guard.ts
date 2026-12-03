import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { currentStore, type AuthUser } from '../common/request-context.js';
import { AppConfig } from '../config/app-config.js';
import type { AccessTokenClaims } from './auth.service.js';

const ALLOW_ANONYMOUS = 'eloans:allow-anonymous';
const ROLES = 'eloans:roles';
const EXPIRED_TOKEN_SCHEME = 'eloans:expired-token-scheme';

/** [AllowAnonymous]: overrides any class-level requirement. */
export const AllowAnonymous = (): MethodDecorator & ClassDecorator => SetMetadata(ALLOW_ANONYMOUS, true);

/**
 * [Authorize(Roles = ...)]. With no roles, any authenticated caller. Applied at class and
 * method level, BOTH requirements must hold - as in ASP.NET - so a Loanee-only action on a
 * PlatformUsers controller admits only Loanees.
 */
export const Authorize = (...roles: string[]): MethodDecorator & ClassDecorator => SetMetadata(ROLES, roles);

/**
 * The refresh endpoint's scheme: validates the access token's signature, issuer and audience
 * but not its lifetime, because by the time a client refreshes, its token has expired. The
 * refresh token itself is then checked against the database with its own expiry.
 */
export const ExpiredTokenScheme = (): MethodDecorator => SetMetadata(EXPIRED_TOKEN_SCHEME, true);

/** .NET's default ClockSkew: tokens are honoured for five minutes past their exp claim. */
const CLOCK_SKEW_SECONDS = 300;

/**
 * Global authentication and authorisation. Endpoints require a signed-in caller unless they
 * say otherwise - every route either carries @AllowAnonymous or is authenticated, so a new
 * endpoint cannot ship open by accident.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request & { user?: AuthUser }>();
    const handler = context.getHandler();
    const controller = context.getClass();

    const expiredScheme = this.reflector.get<boolean>(EXPIRED_TOKEN_SCHEME, handler) ?? false;
    const user = await this.authenticate(req, expiredScheme);

    if (user) {
      req.user = user;
      const store = currentStore();
      if (store) store.user = user;
    }

    if (this.reflector.getAllAndOverride<boolean>(ALLOW_ANONYMOUS, [handler, controller])) {
      return true;
    }

    if (!user) {
      throw new UnauthorizedException();
    }

    for (const required of [this.reflector.get<string[]>(ROLES, controller), this.reflector.get<string[]>(ROLES, handler)]) {
      if (required && required.length > 0 && !required.some((role) => user.roles.includes(role))) {
        throw new ForbiddenException();
      }
    }

    return true;
  }

  private async authenticate(req: Request, ignoreExpiration: boolean): Promise<AuthUser | null> {
    const header = req.headers.authorization;
    if (!header || !/^Bearer\s+/i.test(header)) return null;

    const token = header.replace(/^Bearer\s+/i, '').trim();

    try {
      const claims = await this.jwt.verifyAsync<AccessTokenClaims>(token, {
        secret: this.config.jwt.secret,
        issuer: this.config.jwt.issuer,
        audience: this.config.jwt.audience,
        algorithms: ['HS256'],
        ignoreExpiration,
        clockTolerance: CLOCK_SKEW_SECONDS,
      });

      if (!claims.nameid) return null;

      const roles = claims.role === undefined ? [] : Array.isArray(claims.role) ? claims.role : [claims.role];
      return { id: claims.nameid, email: claims.email ?? null, name: claims.unique_name ?? null, roles };
    } catch {
      return null;
    }
  }
}

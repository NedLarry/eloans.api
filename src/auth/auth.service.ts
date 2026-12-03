import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { addDays } from '../common/dates.js';
import { AppConfig } from '../config/app-config.js';
import type { User } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { UsersService } from './users.service.js';

export interface LoginResponseDto {
  token: string;
  refreshToken: string;
}

/**
 * Claims as .NET's JwtSecurityTokenHandler wrote them (its outbound claim map shortens
 * ClaimTypes.Name / Email / NameIdentifier / Role), so a client that decodes the token reads
 * the same names it always has.
 */
export interface AccessTokenClaims {
  unique_name: string;
  email: string;
  nameid: string;
  role?: string | string[];
}

const REFRESH_TOKEN_DAYS = 4;

export const hashRefreshToken = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

/** The port of AuthenticationManager: credential checks, access tokens and refresh tokens. */
@Injectable()
export class AuthService {
  constructor(
    private readonly users: UsersService,
    private readonly jwt: JwtService,
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
  ) {}

  /** The user when the email and password match, otherwise null. */
  async validateUser(email: string, password: string): Promise<User | null> {
    const user = await this.users.findByEmail(email);
    if (!user) return null;
    return (await this.users.checkPassword(user, password)) ? user : null;
  }

  /** Issues an access token carrying the role claims, and a fresh refresh token. */
  async createToken(user: User): Promise<LoginResponseDto> {
    const roles = await this.users.getRoles(user.id);

    const claims: AccessTokenClaims = {
      unique_name: `${user.firstName} ${user.lastName}`,
      email: user.email,
      nameid: user.id,
    };
    // Without role claims, role-restricted endpoints can never match.
    if (roles.length > 0) claims.role = roles.length === 1 ? roles[0] : roles;

    const token = await this.jwt.signAsync(claims, {
      secret: this.config.jwt.secret,
      issuer: this.config.jwt.issuer,
      audience: this.config.jwt.audience,
      expiresIn: this.config.jwt.expiresMinutes * 60,
      algorithm: 'HS256',
    });

    return { token, refreshToken: await this.issueRefreshToken(user) };
  }

  /** The user when the refresh token is theirs and has not expired; null otherwise. */
  async validateRefreshToken(userId: string | null, refreshToken: string | null | undefined): Promise<User | null> {
    const user = await this.users.findById(userId);
    if (!user || !refreshToken || !user.refreshTokenHash || !user.refreshTokenExpiresAt) return null;
    if (user.refreshTokenExpiresAt.getTime() <= Date.now()) return null;

    const expected = Buffer.from(user.refreshTokenHash, 'hex');
    const actual = Buffer.from(hashRefreshToken(refreshToken), 'hex');
    return expected.length === actual.length && timingSafeEqual(expected, actual) ? user : null;
  }

  /** Revokes the refresh token so the session cannot be renewed. */
  async revokeRefreshToken(userId: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { refreshTokenHash: null, refreshTokenExpiresAt: null },
    });
  }

  /** 32 random bytes, base64 - only the hash is stored. */
  private async issueRefreshToken(user: User): Promise<string> {
    const refreshToken = randomBytes(32).toString('base64');

    await this.prisma.user.update({
      where: { id: user.id },
      data: { refreshTokenHash: hashRefreshToken(refreshToken), refreshTokenExpiresAt: addDays(new Date(), REFRESH_TOKEN_DAYS) },
    });

    return refreshToken;
  }
}

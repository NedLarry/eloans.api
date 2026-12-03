import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Prisma, User } from '../generated/prisma/client.js';
import { PrismaService, type Db } from '../prisma/prisma.service.js';
import { isUniqueViolation } from '../common/errors.js';
import { PasswordHasher } from './password-hasher.js';
import { UserTokenProvider } from './user-token-provider.js';

export interface IdentityResult {
  succeeded: boolean;
  errors: string[];
}

const success: IdentityResult = { succeeded: true, errors: [] };
const failed = (...errors: string[]): IdentityResult => ({ succeeded: false, errors });

/** Fields a new account is created with. Credentials and identity fields are set here. */
export type NewUser = Omit<
  Prisma.UserUncheckedCreateInput,
  'id' | 'normalizedEmail' | 'passwordHash' | 'securityStamp' | 'userName' | 'createdAt' | 'modifiedAt'
> & { email: string };

/** Identity's default allowed user-name characters. */
const USER_NAME_CHARS = /^[a-zA-Z0-9\-._@+]+$/;
const EMAIL = /^[^@\s]+@[^@\s]+$/;

export const normaliseEmail = (email: string): string => email.trim().toLowerCase();

/**
 * The parts of ASP.NET Identity's UserManager the API used: account creation with the same
 * password and uniqueness rules (and the same error wording), roles, password checks, and
 * the confirmation and reset tokens.
 */
@Injectable()
export class UsersService {
  /** Same policy as the C# ConfigureIdentity: ten characters, at least one digit. */
  static readonly passwordRules = { requiredLength: 10, requireDigit: true };

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: UserTokenProvider,
  ) {}

  findById(id: string | null | undefined, db: Db = this.prisma): Promise<User | null> {
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return Promise.resolve(null);
    return db.user.findUnique({ where: { id } });
  }

  findByEmail(email: string | null | undefined, db: Db = this.prisma): Promise<User | null> {
    if (!email || email.trim() === '') return Promise.resolve(null);
    return db.user.findUnique({ where: { normalizedEmail: normaliseEmail(email) } });
  }

  static validatePassword(password: string | null | undefined): string[] {
    const errors: string[] = [];
    const value = password ?? '';
    if (value.length < UsersService.passwordRules.requiredLength) {
      errors.push(`Passwords must be at least ${UsersService.passwordRules.requiredLength} characters.`);
    }
    if (UsersService.passwordRules.requireDigit && !/[0-9]/.test(value)) {
      errors.push("Passwords must have at least one digit ('0'-'9').");
    }
    return errors;
  }

  /** Validates the user first, then the password - Identity's order - and creates the account. */
  async create(input: NewUser, password: string, db: Db = this.prisma): Promise<{ result: IdentityResult; user: User | null }> {
    const email = input.email.trim();
    const userErrors: string[] = [];

    if (!USER_NAME_CHARS.test(email)) {
      userErrors.push(`Username '${email}' is invalid, can only contain letters or digits.`);
    }
    if (!EMAIL.test(email)) {
      userErrors.push(`Email '${email}' is invalid.`);
    }
    if (await this.findByEmail(email, db)) {
      userErrors.push(`Username '${email}' is already taken.`, `Email '${email}' is already taken.`);
    }
    if (userErrors.length > 0) return { result: failed(...userErrors), user: null };

    const passwordErrors = UsersService.validatePassword(password);
    if (passwordErrors.length > 0) return { result: failed(...passwordErrors), user: null };

    try {
      const user = await db.user.create({
        data: {
          ...input,
          email,
          userName: email,
          normalizedEmail: normaliseEmail(email),
          passwordHash: await PasswordHasher.hash(password),
          securityStamp: randomUUID(),
        },
      });
      return { result: success, user };
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { result: failed(`Username '${email}' is already taken.`, `Email '${email}' is already taken.`), user: null };
      }
      throw error;
    }
  }

  async delete(userId: string, db: Db = this.prisma): Promise<void> {
    await db.user.delete({ where: { id: userId } });
  }

  checkPassword(user: User, password: string | null | undefined): Promise<boolean> {
    return PasswordHasher.verify(user.passwordHash, password);
  }

  // ---- roles ---------------------------------------------------------------------------------

  async getRoles(userId: string, db: Db = this.prisma): Promise<string[]> {
    const rows = await db.userRole.findMany({ where: { userId }, include: { role: true } });
    return rows.map((r) => r.role.name).sort();
  }

  async isInRole(userId: string, role: string, db: Db = this.prisma): Promise<boolean> {
    const count = await db.userRole.count({ where: { userId, role: { name: role } } });
    return count > 0;
  }

  async addToRole(userId: string, roleName: string, db: Db = this.prisma): Promise<IdentityResult> {
    const role = await db.role.findUnique({ where: { name: roleName } });
    if (!role) return failed(`Role ${roleName.toUpperCase()} does not exist.`);

    try {
      await db.userRole.create({ data: { userId, roleId: role.id } });
      return success;
    } catch (error) {
      if (isUniqueViolation(error)) return failed(`User already in role '${roleName}'.`);
      throw error;
    }
  }

  async ensureRole(name: string, db: Db = this.prisma): Promise<boolean> {
    const existing = await db.role.findUnique({ where: { name } });
    if (existing) return false;
    await db.role.create({ data: { name } });
    return true;
  }

  // ---- email confirmation ------------------------------------------------------------------

  generateEmailConfirmationToken(user: User): string {
    return this.tokens.generate('EmailConfirmation', user.id, user.securityStamp);
  }

  async confirmEmail(user: User, token: string | null | undefined): Promise<IdentityResult> {
    if (!this.tokens.validate('EmailConfirmation', token, user.id, user.securityStamp)) {
      return failed('Invalid token.');
    }
    await this.prisma.user.update({ where: { id: user.id }, data: { emailConfirmed: true } });
    user.emailConfirmed = true;
    return success;
  }

  // ---- password reset ----------------------------------------------------------------------

  generatePasswordResetToken(user: User): string {
    return this.tokens.generate('ResetPassword', user.id, user.securityStamp);
  }

  /**
   * Resets the password and rotates the security stamp, so the token - and any other
   * outstanding reset link - cannot be used again.
   */
  async resetPassword(user: User, token: string | null | undefined, newPassword: string): Promise<IdentityResult> {
    if (!this.tokens.validate('ResetPassword', token, user.id, user.securityStamp)) {
      return failed('Invalid token.');
    }

    const errors = UsersService.validatePassword(newPassword);
    if (errors.length > 0) return failed(...errors);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await PasswordHasher.hash(newPassword),
        securityStamp: randomUUID(),
        // A changed password should end existing sessions too.
        refreshTokenHash: null,
        refreshTokenExpiresAt: null,
      },
    });
    return success;
  }
}

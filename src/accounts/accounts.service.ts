import { Injectable, Logger } from '@nestjs/common';
import { fail, ok, type BaseResponse } from '../common/base-response.js';
import { errorMessage } from '../common/errors.js';
import { RequestContext } from '../common/request-context.js';
import { AuthService } from '../auth/auth.service.js';
import { UsersService } from '../auth/users.service.js';
import type { Prisma, User } from '../generated/prisma/client.js';
import { toTransactionDto, TRANSACTION_PARTIES, type WalletTransactionDto } from '../loans/loan-mappings.js';
import { PhoneNumbers } from '../onboarding/phone-number.js';
import { TransactionPinService } from '../pin/transaction-pin.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { ChangeTransactionPinDto, SetTransactionPinDto, UpdateProfileDto } from './accounts.dto.js';

export interface AccountDetailsDto {
  firstName: string;
  lastName: string;
  email: string;
  imageUrl: string | null;
}

/** The caller's own profile, as the profile screen edits it. */
export interface UserProfileDto {
  userId: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string | null;
  stateOfResidence: string | null;
  employmentStatus: string | null;
  bvn: string | null;
  nin: string | null;
  emailConfirmed: boolean;
  walletCreated: boolean;
  roles: string[];
}

export interface TransactionPinStatusDto {
  hasTransactionPin: boolean;
  pinLength: number;
}

type ProfileUpdate = Prisma.UserUpdateInput;

/**
 * The only fields a user may change about themselves, by the names the client sends. Every
 * key is checked against this list: reflecting a caller-supplied name onto the record would let
 * anyone set emailConfirmed or isBlacklisted on themselves.
 */
const EDITABLE: Record<string, (user: User, value: string | null, update: ProfileUpdate) => void> = {
  firstname: (u, v, d) => void (d.firstName = v ?? u.firstName),
  lastname: (u, v, d) => void (d.lastName = v ?? u.lastName),
  phonenumber: (_u, v, d) => {
    if (v && v.trim() !== '') d.phoneNumber = PhoneNumbers.strip(v);
  },
  stateofresidence: (_u, v, d) => void (d.stateOfResidence = v),
  employmentstatus: (_u, v, d) => void (d.employmentStatus = v),
  bvn: (_u, v, d) => void (d.bvn = v),
  nin: (_u, v, d) => void (d.nin = v),
};

const MAX_TRANSACTIONS = 200;

@Injectable()
export class AccountsService {
  private readonly logger = new Logger(AccountsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly auth: AuthService,
    private readonly pins: TransactionPinService,
    private readonly context: RequestContext,
  ) {}

  /**
   * Ends the session by revoking the refresh token. The access token is stateless and runs to
   * its own expiry; revoking the refresh token is what stops the session being renewed.
   */
  async logout(): Promise<BaseResponse> {
    try {
      const user = await this.users.findById(this.context.userId);
      // Already gone as far as the caller is concerned - success, so a client can always
      // clear its own state.
      if (!user) return ok('Signed out.');

      await this.auth.revokeRefreshToken(user.id);
      this.logger.log(`User ${user.email} signed out`);
      return ok('Signed out.');
    } catch (error) {
      this.logger.error(`Error signing out: ${errorMessage(error)}`);
      return fail('An error occurred while signing you out');
    }
  }

  async accountDetailsById(userId: string | undefined): Promise<BaseResponse<AccountDetailsDto>> {
    return this.accountDetails(await this.users.findById(userId));
  }

  async accountDetailsByEmail(email: string | undefined): Promise<BaseResponse<AccountDetailsDto>> {
    return this.accountDetails(await this.users.findByEmail(email));
  }

  private accountDetails(user: User | null): BaseResponse<AccountDetailsDto> {
    if (!user) return { success: false, message: 'User not found.', data: null };

    return ok('Account details retrieved successfully.', {
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      imageUrl: null,
    });
  }

  async myProfile(): Promise<BaseResponse<UserProfileDto>> {
    try {
      const user = await this.users.findById(this.context.userId);
      if (!user) return fail('User not found');
      return ok('Profile retrieved successfully', await this.toProfile(user));
    } catch (error) {
      this.logger.error(`Error retrieving the profile: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving your profile');
    }
  }

  /**
   * Replaces the caller's own profile; the identity comes from the token. Email is not editable
   * here: it is the login identifier and what verification was issued against.
   */
  async updateProfile(request: UpdateProfileDto): Promise<BaseResponse<UserProfileDto>> {
    try {
      const user = await this.users.findById(this.context.userId);
      if (!user) return fail('User not found');

      const data: ProfileUpdate = {
        firstName: request.firstName ?? '',
        lastName: request.lastName ?? '',
        stateOfResidence: request.stateOfResidence ?? null,
        employmentStatus: request.employmentStatus ?? null,
        bvn: request.bvn ?? null,
        nin: request.nin ?? null,
      };
      if (request.phoneNumber && request.phoneNumber.trim() !== '') {
        data.phoneNumber = PhoneNumbers.strip(request.phoneNumber);
      }

      const updated = await this.prisma.user.update({ where: { id: user.id }, data });

      this.logger.log(`Profile updated for ${user.email}`);
      return ok('Profile updated successfully', await this.toProfile(updated));
    } catch (error) {
      this.logger.error(`Error updating the profile: ${errorMessage(error)}`);
      return fail('An error occurred while updating your profile');
    }
  }

  /** Single-field edits: `{ "stateOfResidence": "Lagos" }`. */
  async patchProfile(fields: Record<string, unknown> | null | undefined): Promise<BaseResponse<UserProfileDto>> {
    try {
      if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length === 0) {
        return fail('No fields to update.');
      }

      const rejected = Object.keys(fields).filter((key) => !(key.toLowerCase() in EDITABLE));
      if (rejected.length > 0) return fail(`These fields cannot be changed here: ${rejected.join(', ')}.`);

      const user = await this.users.findById(this.context.userId);
      if (!user) return fail('User not found');

      const data: ProfileUpdate = {};
      for (const [field, value] of Object.entries(fields)) {
        const text = value === null || value === undefined ? null : String(value);
        EDITABLE[field.toLowerCase()]!(user, text, data);
      }

      const updated = await this.prisma.user.update({ where: { id: user.id }, data });

      this.logger.log(`Patched ${Object.keys(fields).join(', ')} for ${user.email}`);
      return ok('Profile updated successfully', await this.toProfile(updated));
    } catch (error) {
      this.logger.error(`Error patching the profile: ${errorMessage(error)}`);
      return fail('An error occurred while updating your profile');
    }
  }

  async pinStatus(): Promise<BaseResponse<TransactionPinStatusDto>> {
    const hasPin = await this.pins.hasPin(this.context.userId);
    return ok(hasPin ? 'Transaction PIN is set.' : 'No transaction PIN set yet.', {
      hasTransactionPin: hasPin,
      pinLength: TransactionPinService.PinLength,
    });
  }

  async setPin(request: SetTransactionPinDto): Promise<BaseResponse> {
    try {
      if (request.pin !== request.confirmPin) return fail('Those two PINs do not match.');
      const { succeeded, message } = await this.pins.setPin(this.context.requireUserId(), request.pin ?? '');
      return { success: succeeded, message };
    } catch (error) {
      this.logger.error(`Error setting a PIN: ${errorMessage(error)}`);
      return fail('An error occurred while setting your PIN');
    }
  }

  async changePin(request: ChangeTransactionPinDto): Promise<BaseResponse> {
    try {
      if (request.newPin !== request.confirmNewPin) return fail('Those two PINs do not match.');
      const { succeeded, message } = await this.pins.changePin(this.context.requireUserId(), request.currentPin ?? '', request.newPin ?? '');
      return { success: succeeded, message };
    } catch (error) {
      this.logger.error(`Error changing a PIN: ${errorMessage(error)}`);
      return fail('An error occurred while changing your PIN');
    }
  }

  /** The caller's wallet statement, newest first, capped. */
  async myTransactions(take: number): Promise<BaseResponse<WalletTransactionDto[]>> {
    try {
      const userId = this.context.requireUserId();
      const transactions = await this.prisma.walletTransaction.findMany({
        where: { OR: [{ fromUserId: userId }, { toUserId: userId }] },
        include: TRANSACTION_PARTIES,
        orderBy: { createdAt: 'desc' },
        take: Math.min(MAX_TRANSACTIONS, Math.max(1, take)),
      });
      return ok('Transactions retrieved successfully', transactions.map((t) => toTransactionDto(t, userId)));
    } catch (error) {
      this.logger.error(`Error retrieving transactions: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving your transactions');
    }
  }

  private async toProfile(user: User): Promise<UserProfileDto> {
    return {
      userId: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email ?? '',
      phoneNumber: user.phoneNumber,
      stateOfResidence: user.stateOfResidence,
      employmentStatus: user.employmentStatus,
      bvn: user.bvn,
      nin: user.nin,
      emailConfirmed: user.emailConfirmed,
      walletCreated: user.walletCreated ?? false,
      roles: await this.users.getRoles(user.id),
    };
  }
}

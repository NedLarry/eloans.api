import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { fail, ok, type BaseResponse } from '../common/base-response.js';
import { errorMessage } from '../common/errors.js';
import { RequestContext } from '../common/request-context.js';
import { AuthService, type LoginResponseDto } from '../auth/auth.service.js';
import { UsersService } from '../auth/users.service.js';
import { Roles, UserRole } from '../domain/domain.js';
import { EmailManager } from '../emails/email-manager.js';
import { toBankDto, type BankDto } from '../loans/loan-mappings.js';
import { PaymentGateway, type BanksLookup } from '../payments/payment-gateway.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { EmailVerificationService } from './email-verification.service.js';
import type {
  AddBankDto,
  ForgotPasswordDto,
  LoginDto,
  RefreshTokenDto,
  RegisterUserDto,
  ResetPasswordDto,
  ValidateEmailTokenDto,
} from './onboarding.dto.js';
import { PhoneNumbers } from './phone-number.js';

export const USER_REGISTERED = 'user.registered';

/**
 * Raised once a user has been created and assigned their role. Only identifiers travel: the
 * consumers run after the request has finished and re-read the user themselves.
 */
export interface UserRegisteredEvent {
  userId: string;
  email: string;
}

export interface RegisterUserResponseDto {
  email: string;
  role: string;
  /** Always true on a fresh account: the client routes straight to PIN set-up. */
  requiresTransactionPin: boolean;
  /** Where the client should route next. */
  nextStep: string;
}

@Injectable()
export class OnboardingService {
  private readonly logger = new Logger(OnboardingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly auth: AuthService,
    private readonly emails: EmailManager,
    private readonly verification: EmailVerificationService,
    private readonly gateway: PaymentGateway,
    private readonly events: EventEmitter2,
    private readonly context: RequestContext,
  ) {}

  async register(request: RegisterUserDto): Promise<BaseResponse<RegisterUserResponseDto>> {
    try {
      const { result, user } = await this.users.create(
        {
          email: request.email,
          firstName: request.firstName,
          lastName: request.lastName,
          phoneNumber: PhoneNumbers.strip(request.phoneNumber),
          stateOfResidence: request.stateOfResidence ?? null,
          employmentStatus: request.employmentStatus ?? null,
        },
        request.password,
      );

      if (!result.succeeded || !user) {
        const errors = result.errors.join(', ');
        this.logger.warn(`User registration failed for ${request.email}: ${errors}`);
        return fail(`User registration failed: ${errors}`);
      }

      const roleName = request.role === UserRole.Loanee ? Roles.Loanee : Roles.Loaner;
      const roleResult = await this.users.addToRole(user.id, roleName);

      if (!roleResult.succeeded) {
        // A user without their role cannot be authorised for anything, so the registration is
        // rolled back rather than left half-applied.
        this.logger.error(`Could not assign role ${roleName} to ${request.email}: ${roleResult.errors.join(', ')}. Rolling back registration.`);
        await this.users.delete(user.id);
        return fail('User registration failed: could not assign the requested role.');
      }

      this.logger.log(`User ${user.email} registered successfully as ${roleName}`);

      // The account stands whatever a consumer does; its follow-up work (wallet, verification
      // email) runs in the background and is retried by the jobs if it fails.
      try {
        this.events.emit(USER_REGISTERED, { userId: user.id, email: user.email } satisfies UserRegisteredEvent);
      } catch (error) {
        this.logger.error(`Could not publish ${USER_REGISTERED} for ${user.email}: ${errorMessage(error)}`);
      }

      return ok('User registered successfully. Kindly login with your email.', {
        email: user.email,
        role: roleName,
        requiresTransactionPin: true,
        nextStep: 'set-transaction-pin',
      });
    } catch (error) {
      this.logger.error(`Error occurred while registering user: ${errorMessage(error)}`);
      return fail('An error occured creating the user');
    }
  }

  async login(request: LoginDto): Promise<BaseResponse<LoginResponseDto>> {
    try {
      const user = await this.auth.validateUser(request.email, request.password);
      if (!user) return fail('Invalid credentials entered');

      return ok('request success', await this.auth.createToken(user));
    } catch (error) {
      this.logger.error(`Error signing in: ${errorMessage(error)}`);
      return fail('an error occured');
    }
  }

  /** The caller is identified from their (possibly expired) access token. */
  async refreshToken(request: RefreshTokenDto): Promise<BaseResponse<LoginResponseDto>> {
    try {
      const user = await this.auth.validateRefreshToken(this.context.userId, request.refreshToken);
      if (!user) return fail('Refresh token is invalid');

      return ok('request success', await this.auth.createToken(user));
    } catch (error) {
      this.logger.error(`Error refreshing a token: ${errorMessage(error)}`);
      return fail('an error occured');
    }
  }

  /**
   * Idempotent on purpose: the link is a GET, and mail gateways fetch URLs in email to scan
   * them - so the token can be spent before the user clicks. An already-confirmed address is a
   * success, so the human lands on "you're verified" rather than an error they cannot act on.
   */
  async validateEmailToken(request: ValidateEmailTokenDto): Promise<BaseResponse> {
    try {
      const user = await this.users.findByEmail(request.emailAddress);
      if (!user) {
        this.logger.error(`User email to validate does not exist: ${request.emailAddress}`);
        return fail('user not found');
      }

      if (user.emailConfirmed) {
        return ok('Email already confirmed, proceed to login');
      }

      const result = await this.users.confirmEmail(user, request.emailToken);
      if (!result.succeeded) {
        this.logger.log(`Email confirmation rejected for ${request.emailAddress}: ${result.errors.join(', ')}`);
        return fail('That link is invalid or has expired.');
      }

      await this.verification.markConfirmed(user.email);

      this.logger.log(`Email confirmed for ${user.email}`);
      return ok('Email confirmed, proceed to login');
    } catch (error) {
      this.logger.error(`An error occured validating an email token: ${errorMessage(error)}`);
      return fail('an error occured');
    }
  }

  /**
   * Emails a reset link. Unlike the C# handler, the token is NOT echoed in the response:
   * returning it handed control of any account to whoever knew its email address.
   */
  async forgotPassword(request: ForgotPasswordDto): Promise<BaseResponse> {
    try {
      const user = await this.users.findByEmail(request.email);
      if (!user) {
        this.logger.error(`User with email ${request.email} not found.`);
        return fail('User with the provided email does not exist.');
      }

      const token = this.users.generatePasswordResetToken(user);
      await this.emails.sendPasswordResetToken(token, user);

      return ok('Password reset token generated successfully. Check your email for the reset link.');
    } catch (error) {
      this.logger.error(`Error sending a password reset for ${request.email}: ${errorMessage(error)}`);
      return fail('An error occurred. try again. ');
    }
  }

  async resetPassword(request: ResetPasswordDto): Promise<BaseResponse> {
    try {
      const user = await this.users.findByEmail(request.email);
      if (!user) return fail('User not found.');

      if (request.newPassword !== request.confirmPassword) return fail('Passwords do not match.');

      const result = await this.users.resetPassword(user, request.token, request.newPassword ?? '');
      if (!result.succeeded) return fail('Password reset failed.');

      await this.emails.sendPasswordResetSuccessEmail(user);

      return ok('Password reset successful.');
    } catch (error) {
      this.logger.error(`An error occurred while resetting password for ${request.email}: ${errorMessage(error)}`);
      return fail('An error occurred. try again. ');
    }
  }

  /** The provider's directory of banks, for the add-account picker. */
  async getBanks(): Promise<BaseResponse<BanksLookup>> {
    const banks = await this.gateway.getBanks();

    // A null result means the lookup failed upstream; reporting success would hide an outage.
    if (!banks) return fail('Banks could not be retrieved at this time. Please try again later.');

    return ok('Banks retrieved successfully.', banks);
  }

  /**
   * Saves a bank account the caller can withdraw to. The owner comes from the token. The
   * provider lookup is best effort: if it is unavailable the account is still saved.
   */
  async addBank(request: AddBankDto): Promise<BaseResponse<BankDto>> {
    try {
      const userId = this.context.userId;
      if (!userId) return fail('User not found');

      const accountNumber = request.accountNumber?.trim() ?? '';
      const bankCode = request.bankCode?.trim() ?? '';
      if (!accountNumber || !bankCode) return fail('Both an account number and a bank are required.');

      const alreadySaved = (await this.prisma.bank.count({ where: { userId, accountNumber, bankCode } })) > 0;
      if (alreadySaved) return fail('You have already saved this account.');

      const lookup = await this.gateway.lookupAccountName(accountNumber, bankCode);
      if (lookup?.data?.accountName) {
        this.logger.log(`Bank account ${accountNumber} resolved to ${lookup.data.accountName}`);
      } else {
        this.logger.warn(`Could not verify bank account ${accountNumber} with the provider; saving unverified`);
      }

      const now = new Date();
      const bank = await this.prisma.bank.create({
        data: {
          bankCode,
          bankName: request.bankName ?? null,
          accountNumber,
          userId,
          initiatedBy: this.context.email,
          createdAt: now,
          modifiedAt: now,
        },
      });

      this.logger.log(`Bank account saved for ${this.context.email}`);
      return ok('Bank added successfully.', toBankDto(bank));
    } catch (error) {
      this.logger.error(`Error saving a bank account: ${errorMessage(error)}`);
      return fail('An error occurred while saving your bank account');
    }
  }

  /** The caller's own saved bank accounts. */
  async myBanks(): Promise<BaseResponse<BankDto[]>> {
    try {
      const banks = await this.prisma.bank.findMany({
        where: { userId: this.context.requireUserId() },
        orderBy: { createdAt: 'desc' },
      });
      return ok('Bank accounts retrieved successfully', banks.map(toBankDto));
    } catch (error) {
      this.logger.error(`Error retrieving bank accounts: ${errorMessage(error)}`);
      return fail('An error occurred while retrieving your bank accounts');
    }
  }
}

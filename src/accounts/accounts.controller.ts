import { Body, Controller, Get, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiTags } from '@nestjs/swagger';
import { Audit, AuditExempt } from '../audit/audit.interceptor.js';
import { AllowAnonymous, Authorize } from '../auth/auth.guard.js';
import { badRequest } from '../common/http.js';
import { PLATFORM_USERS } from '../domain/domain.js';
import { LoginDto } from '../onboarding/onboarding.dto.js';
import { OnboardingService } from '../onboarding/onboarding.service.js';
import { DashboardService } from '../onboarding/dashboard.service.js';
import { ChangeTransactionPinDto, SetTransactionPinDto, UpdateProfileDto } from './accounts.dto.js';
import { AccountsService } from './accounts.service.js';

/**
 * The caller's own account. Authentication is the default and the anonymous entry points opt
 * out. Admins reach login, logout and their own profile; wallet, PIN and dashboard actions name
 * the transacting roles, because an administrator has none of those things.
 */
@ApiTags('Accounts')
@ApiBearerAuth()
@Controller('api/Accounts')
@Authorize()
export class AccountsController {
  constructor(
    private readonly accounts: AccountsService,
    private readonly onboarding: OnboardingService,
    private readonly dashboard: DashboardService,
  ) {}

  @Post('Login')
  @AllowAnonymous()
  @Audit('Account.Login')
  loginUser(@Body() request: LoginDto) {
    return this.onboarding.login(request);
  }

  /** Revokes the caller's refresh token so the session cannot be renewed. */
  @Post('logout')
  @Audit('Account.Logout')
  logout() {
    return this.accounts.logout();
  }

  @Get('userId')
  @Audit('GetAccountDetailsById')
  accountDetailsById(@Query('userId') userId?: string) {
    return this.accounts.accountDetailsById(userId);
  }

  @Get('email')
  @Audit('GetAccountDetailsByEmail')
  accountDetailsByEmail(@Query('email') email?: string) {
    return this.accounts.accountDetailsByEmail(email);
  }

  @Get('user-dashboard')
  @Authorize(...PLATFORM_USERS)
  @Audit('GetUserDashboardDetails')
  userDashboard() {
    return this.dashboard.getDashboard();
  }

  /** The caller's own profile. */
  @Get('profile')
  @Audit('GetMyProfile')
  profile() {
    return this.accounts.myProfile();
  }

  /** Replaces the caller's profile. The identity comes from the token. */
  @Put('profile')
  @Audit('Account.UpdateProfile')
  updateProfile(@Body() request: UpdateProfileDto) {
    return this.accounts.updateProfile(request);
  }

  /** Updates single fields: a flat object of field names to values, e.g. `{ "stateOfResidence": "Lagos" }`. */
  @Patch('profile')
  @Audit('PatchProfile')
  @ApiBody({ schema: { type: 'object', additionalProperties: { type: 'string', nullable: true }, example: { stateOfResidence: 'Lagos' } } })
  patchProfile(@Body() fields: Record<string, unknown>) {
    return this.accounts.patchProfile(fields);
  }

  /**
   * Whether the caller has a transaction PIN. Audit-exempt: the client polls it on every screen
   * load to decide routing, and it neither changes nor discloses anything.
   */
  @Get('transaction-pin')
  @Authorize(...PLATFORM_USERS)
  @AuditExempt()
  transactionPinStatus() {
    return this.accounts.pinStatus();
  }

  /** Creates the transaction PIN. Only works when one is not already set. */
  @Post('transaction-pin')
  @Authorize(...PLATFORM_USERS)
  @Audit('Account.SetTransactionPin')
  setTransactionPin(@Body() request: SetTransactionPinDto) {
    return this.accounts.setPin(request);
  }

  /** Changes it. Requires the current PIN. */
  @Put('transaction-pin')
  @Authorize(...PLATFORM_USERS)
  @Audit('Account.ChangeTransactionPin')
  changeTransactionPin(@Body() request: ChangeTransactionPinDto) {
    return this.accounts.changePin(request);
  }

  /** The caller's wallet statement, newest first. */
  @Get('transactions')
  @Authorize(...PLATFORM_USERS)
  @Audit('GetMyTransactions')
  transactions(@Query('take') take?: string) {
    const parsed = take === undefined || take === '' ? 50 : Number(take);
    if (!Number.isInteger(parsed)) throw badRequest(`The value '${take}' is not valid for take.`);
    return this.accounts.myTransactions(parsed);
  }
}

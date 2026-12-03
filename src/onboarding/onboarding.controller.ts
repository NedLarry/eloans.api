import { Body, Controller, Get, Header, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiProduces, ApiTags } from '@nestjs/swagger';
import { Audit, AuditExempt } from '../audit/audit.interceptor.js';
import { AuditService } from '../audit/audit.service.js';
import { AllowAnonymous, Authorize, ExpiredTokenScheme } from '../auth/auth.guard.js';
import { RawResponse } from '../common/http.js';
import { AppConfig } from '../config/app-config.js';
import { PLATFORM_USERS } from '../domain/domain.js';
import { EmailTemplateRenderer } from '../emails/email-template-renderer.js';
import {
  AddBankDto,
  ForgotPasswordDto,
  LoginDto,
  RefreshTokenDto,
  RegisterUserDto,
  ResetPasswordDto,
  ValidateEmailTokenDto,
} from './onboarding.dto.js';
import { OnboardingService } from './onboarding.service.js';

const TICK_GLYPH = '<path d="M20 6 9 17l-5-5"/>';
const CROSS_GLYPH = '<circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/>';

@ApiTags('Onboarding')
@Controller('api/Onboarding')
export class OnboardingController {
  constructor(
    private readonly onboarding: OnboardingService,
    private readonly renderer: EmailTemplateRenderer,
    private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  /** Both routes reach the same action: the client posts to /register; the original was the bare POST. */
  @Post(['', 'register'])
  @AllowAnonymous()
  @Audit('Account.Register')
  registerUser(@Body() request: RegisterUserDto) {
    return this.onboarding.register(request);
  }

  /** Alias for POST /api/Accounts/Login. */
  @Post('login')
  @AllowAnonymous()
  @Audit('Account.Login')
  login(@Body() request: LoginDto) {
    return this.onboarding.login(request);
  }

  /** Renews the session. The access token may be expired; it must still be genuine. */
  @Post('refresh-token')
  @ExpiredTokenScheme()
  @ApiBearerAuth()
  @Audit('RefreshToken')
  refreshToken(@Body() request: RefreshTokenDto) {
    return this.onboarding.refreshToken(request);
  }

  /**
   * What the verification email's button opens. A GET, because a link click is a GET, and it
   * answers with a rendered page rather than JSON - a human in a browser is on the other end.
   * Always 200: the outcome is in the page.
   */
  @Get('verify-email')
  @AllowAnonymous()
  @RawResponse()
  @Header('content-type', 'text/html; charset=utf-8')
  @ApiProduces('text/html')
  @AuditExempt()
  async verifyEmailFromLink(@Query('email') email?: string, @Query('token') token?: string): Promise<string> {
    if (!email || email.trim() === '' || !token || token.trim() === '') {
      return this.verificationPage(
        false,
        "This link isn't complete",
        'It may have been cut in half by your email client. Open the newest verification email and try again.',
      );
    }

    // The page is not an envelope, so the confirmation itself is what gets audited - the
    // same single ValidateEmailToken row the JSON endpoint writes.
    const command = { emailAddress: email, emailToken: token };
    const response = await this.audit.run({ action: 'ValidateEmailToken' }, command, () =>
      this.onboarding.validateEmailToken(command),
    );

    return this.verificationPage(
      response.success,
      response.success ? 'Email verified' : "We couldn't verify that link",
      response.success
        ? 'Your address is confirmed. You can sign in and finish setting up your account.'
        : `${response.message} A fresh link is on its way - we resend automatically until you confirm.`,
    );
  }

  /** The same confirmation as JSON, for a client that collects the token itself. */
  @Post('verify-email')
  @AllowAnonymous()
  @Audit('ValidateEmailToken')
  emailVerification(@Body() request: ValidateEmailTokenDto) {
    return this.onboarding.validateEmailToken(request);
  }

  @Post('forgot-password')
  @AllowAnonymous()
  @Audit('ForgotPassword')
  forgotPassword(@Body() request: ForgotPasswordDto) {
    return this.onboarding.forgotPassword(request);
  }

  @Post('reset-password')
  @AllowAnonymous()
  @Audit('Account.ResetPassword')
  resetPassword(@Body() request: ResetPasswordDto) {
    return this.onboarding.resetPassword(request);
  }

  /** The provider's directory of banks, for the add-account picker. */
  @Get('get-banks')
  @AllowAnonymous()
  @Audit('GetBanks')
  getBanks() {
    return this.onboarding.getBanks();
  }

  /** Saves a bank account the caller can withdraw to. */
  @Post('add-bank')
  @Authorize(...PLATFORM_USERS)
  @ApiBearerAuth()
  @Audit({ action: 'Account.AddBank', entityType: 'BankAccount' })
  addBank(@Body() request: AddBankDto) {
    return this.onboarding.addBank(request);
  }

  /** The caller's own saved bank accounts. */
  @Get('my-banks')
  @Authorize(...PLATFORM_USERS)
  @ApiBearerAuth()
  @Audit('GetMyBanks')
  myBanks() {
    return this.onboarding.myBanks();
  }

  private verificationPage(succeeded: boolean, heading: string, message: string): string {
    return this.renderer.render('VerificationResult.html', {
      State: succeeded ? 'ok' : 'bad',
      Glyph: succeeded ? TICK_GLYPH : CROSS_GLYPH,
      Heading: heading,
      Message: message,
      SignInUrl: `${this.config.app.clientUrl}/`,
      ButtonText: succeeded ? 'Sign in' : 'Back to sign in',
      Year: String(new Date().getUTCFullYear()),
    });
  }
}

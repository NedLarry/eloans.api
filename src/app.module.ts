import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { JwtModule } from '@nestjs/jwt';
import { AccountsController } from './accounts/accounts.controller.js';
import { AccountsService } from './accounts/accounts.service.js';
import { AdminController } from './admin/admin.controller.js';
import { AdminService } from './admin/admin.service.js';
import { AuditInterceptor } from './audit/audit.interceptor.js';
import { AuditService } from './audit/audit.service.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthService } from './auth/auth.service.js';
import { UserTokenProvider } from './auth/user-token-provider.js';
import { UsersService } from './auth/users.service.js';
import { EnvelopeStatusInterceptor, GlobalExceptionFilter, RequestContextMiddleware } from './common/http.js';
import { RequestContext } from './common/request-context.js';
import { AppConfig } from './config/app-config.js';
import { EmailDispatcher, FileEmailDispatcher, SmtpEmailDispatcher } from './emails/email-dispatcher.js';
import { EmailManager } from './emails/email-manager.js';
import { EmailTemplateRenderer } from './emails/email-template-renderer.js';
import {
  CreateAccountAndWalletJob,
  LoanDueNotificationJob,
  OverdueLoanJob,
  SendEmailVerificationJob,
  UserRegisteredHandlers,
} from './jobs/jobs.js';
import { WalletProvisioningService } from './jobs/wallet-provisioning.service.js';
import { LoanEligibilityService } from './loans/loan-eligibility.service.js';
import { LoanFundingService } from './loans/loan-funding.service.js';
import { LoansController } from './loans/loans.controller.js';
import { LoansService } from './loans/loans.service.js';
import { DashboardService } from './onboarding/dashboard.service.js';
import { EmailVerificationService } from './onboarding/email-verification.service.js';
import { OnboardingController } from './onboarding/onboarding.controller.js';
import { OnboardingService } from './onboarding/onboarding.service.js';
import { InstantlyGateway, validateInstantlyConfig } from './payments/instantly.gateway.js';
import { MockPaymentGateway } from './payments/mock.gateway.js';
import { PaymentGateway } from './payments/payment-gateway.js';
import { InstantlyWebhookVerifier } from './payments/webhook-verifiers.js';
import { TransactionPinPipe } from './pin/pin-protected.js';
import { TransactionPinService } from './pin/transaction-pin.service.js';
import { PrismaModule } from './prisma/prisma.service.js';
import { DatabaseSeeder } from './seed/database-seeder.js';
import { NotInProductionGuard, PaymentsController } from './wallets/payments.controller.js';
import { WalletLedgerService } from './wallets/wallet-ledger.service.js';
import { WalletsService } from './wallets/wallets.service.js';

@Module({
  imports: [PrismaModule, JwtModule.register({}), EventEmitterModule.forRoot()],
  controllers: [AccountsController, OnboardingController, LoansController, PaymentsController, AdminController],
  providers: [
    RequestContext,

    // auth
    UsersService,
    UserTokenProvider,
    AuthService,
    { provide: APP_GUARD, useClass: AuthGuard },

    // cross-cutting
    AuditService,
    AuditInterceptor,
    EnvelopeStatusInterceptor,
    GlobalExceptionFilter,
    TransactionPinService,
    TransactionPinPipe,
    NotInProductionGuard,

    // email: EMAIL_MODE picks the transport. Local is the default, so a fresh clone works
    // before anyone has been handed SMTP credentials.
    EmailTemplateRenderer,
    EmailManager,
    {
      provide: EmailDispatcher,
      inject: [AppConfig],
      useFactory: (config: AppConfig) => (config.email.mode === 'Smtp' ? new SmtpEmailDispatcher(config) : new FileEmailDispatcher(config)),
    },

    // payments: the Instantly gateway is the provider. PAYMENT_PROVIDER=Mock swaps in a local
    // stand-in for offline work and the e2e tests.
    InstantlyWebhookVerifier,
    {
      provide: PaymentGateway,
      inject: [AppConfig],
      useFactory: (config: AppConfig) => {
        if (config.paymentProvider === 'Mock') return new MockPaymentGateway();
        // Checked now, so a deployment missing its keys fails at start-up.
        validateInstantlyConfig(config);
        return new InstantlyGateway(config);
      },
    },

    // domain
    WalletLedgerService,
    WalletsService,
    LoanEligibilityService,
    LoanFundingService,
    LoansService,
    EmailVerificationService,
    OnboardingService,
    DashboardService,
    AccountsService,
    AdminService,

    // background work
    WalletProvisioningService,
    UserRegisteredHandlers,
    CreateAccountAndWalletJob,
    SendEmailVerificationJob,
    LoanDueNotificationJob,
    OverdueLoanJob,

    DatabaseSeeder,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*path');
  }
}

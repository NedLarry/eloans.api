import { Body, CanActivate, Controller, Get, Injectable, Logger, NotFoundException, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Audit, AuditExempt } from '../audit/audit.interceptor.js';
import { AuditService } from '../audit/audit.service.js';
import { AllowAnonymous, Authorize } from '../auth/auth.guard.js';
import { RawResponse } from '../common/http.js';
import { Money } from '../common/money.js';
import { AppConfig } from '../config/app-config.js';
import { PLATFORM_USERS } from '../domain/domain.js';
import { INSTANTLY_SIGNATURE_HEADER, InstantlyWebhookVerifier } from '../payments/webhook-verifiers.js';
import { FundMyWalletDto, TransferToBankDto, type ProviderCredit } from './wallet.dto.js';
import { UNKNOWN_WITHDRAWAL, WalletsService } from './wallets.service.js';

type RawRequest = Request & { rawBody?: Buffer };

/** The exact bytes the provider signed. A re-serialised object could not be verified. */
function rawBodyOf(req: RawRequest): Buffer {
  if (req.rawBody) return req.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  return Buffer.alloc(0);
}

function header(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

const text = (data: Record<string, unknown>, name: string): string | null => {
  const value = data[name];
  return typeof value === 'string' ? value : null;
};

const kobo = (data: Record<string, unknown>, name: string): number => {
  const value = data[name];
  return typeof value === 'number' && Number.isInteger(value) ? value : 0;
};

const fromKobo = (amount: number): number => new Money(amount).dividedBy(100).toNumber();

/**
 * Hides testing aids in production. A guard rather than a check in the action, because guards
 * run before pipes: a production caller must get a 404, not a PIN check counted against them.
 */
@Injectable()
export class NotInProductionGuard implements CanActivate {
  constructor(private readonly config: AppConfig) {}

  canActivate(): boolean {
    if (this.config.isProduction) throw new NotFoundException();
    return true;
  }
}

/**
 * Moves money, so it admits only the two transacting roles - back-office staff have no wallet
 * and no business moving anyone's money. Instantly's callback is anonymous (a provider cannot
 * present a bearer token) but authenticated by its signature over the raw body.
 */
@ApiTags('Payments')
@ApiBearerAuth()
@Controller('api/Payments')
@Authorize(...PLATFORM_USERS)
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name);

  constructor(
    private readonly wallets: WalletsService,
    private readonly audit: AuditService,
    private readonly instantlyVerifier: InstantlyWebhookVerifier,
  ) {}

  /** The caller's own wallet: balance plus the virtual account to pay into. */
  @Get('wallet')
  @Audit('GetMyWallet')
  wallet() {
    return this.wallets.myWallet();
  }

  /** Withdraws from the caller's wallet to one of their saved bank accounts. Requires the PIN. */
  @Post('transfer-to-bank')
  @Audit({
    action: 'Payment.TransferToBank',
    entityType: 'BankAccount',
    entityId: (i) => (typeof i.accountNumber === 'string' ? i.accountNumber : null),
    amount: (i) => i.amount as number,
  })
  transferToBank(@Body() request: TransferToBankDto) {
    return this.wallets.transferToBank(request);
  }

  /** Audits a provider credit under the same action name the C# FundWalletCommand used. */
  private creditFromProvider(credit: ProviderCredit) {
    return this.audit.run(
      { action: 'Wallet.ProviderCredit', entityType: 'Wallet', entityId: credit.bankAccountNumber, amount: credit.amount },
      credit,
      () => this.wallets.creditFromProvider(credit),
    );
  }

  /**
   * Instantly callbacks: money landing on a virtual account, and the outcome of a withdrawal it
   * accepted earlier. Verified against Instantly's timestamped signature, failing closed with no
   * secret configured. A 2xx stops Instantly retrying; a 503 asks it to try again later (it
   * retries for about three days), which is right for anything that may resolve itself.
   */
  @Post('webhooks/instantly')
  @AllowAnonymous()
  @AuditExempt()
  @RawResponse()
  async instantlyWebhook(@Req() req: RawRequest, @Res({ passthrough: true }) res: Response) {
    const webhook = this.instantlyVerifier.verify(rawBodyOf(req), header(req, INSTANTLY_SIGNATURE_HEADER));
    if (!webhook) {
      res.status(401);
      return { success: false, message: 'Invalid signature.' };
    }

    res.status(200);

    // Authentic, but from the other mode (a test event at a live deployment, or the reverse).
    // Acknowledged so it is not retried, and nothing moves.
    if (!webhook.modeMatches) {
      this.logger.warn(`Ignoring Instantly event ${webhook.id} (${webhook.type}) from the other mode`);
      return { success: true, message: 'Ignored: other mode.' };
    }

    const data = webhook.data;

    switch (webhook.type) {
      case 'virtual_account.credited': {
        // The interbank session id is the payment's identity: it makes a repeated delivery a
        // no-op. The gross amount is credited - the platform bears the collection fee.
        const credit = await this.creditFromProvider({
          bankAccountNumber: text(data, 'accountNumber') ?? '',
          amount: fromKobo(kobo(data, 'amount')),
          reference: text(data, 'sessionId'),
          narration: text(data, 'narration') ?? `Bank transfer from ${text(data, 'senderName') ?? 'a bank account'}`,
        });
        if (!credit.success) res.status(503);
        return credit;
      }

      case 'transfer.failed': {
        const failure = {
          reference: text(data, 'reference') ?? '',
          reason: text(data, 'failureReason'),
          amount: fromKobo(kobo(data, 'amount')),
        };

        const reversal = await this.audit.run(
          { action: 'Payment.ReverseWithdrawal', entityType: 'WalletTransaction', entityId: failure.reference, amount: failure.amount },
          failure,
          () => this.wallets.reverseWithdrawal(failure),
        );

        // A withdrawal that does not exist here never will; acknowledge it.
        if (!reversal.success && reversal.message !== UNKNOWN_WITHDRAWAL) res.status(503);
        return reversal;
      }

      case 'transfer.success':
        this.logger.log(`Instantly confirmed withdrawal ${text(data, 'reference')} reached the bank`);
        return { success: true, message: 'Withdrawal confirmed.' };

      default:
        return { success: true, message: `Ignored: ${webhook.type}.` };
    }
  }

  /**
   * Testing aid, confirmed with the caller's PIN: pays money into their own wallet as if from a
   * bank. With Instantly it asks the gateway to simulate a transfer into their virtual account,
   * and the money arrives a few seconds later through the real webhook - so the balance here is
   * always backed by money at Instantly. With Mock it credits the wallet directly. Not mapped in
   * production.
   */
  @Post('fund-wallet')
  @UseGuards(NotInProductionGuard)
  @ApiExcludeEndpoint(process.env.NODE_ENV === 'production')
  @Audit({ action: 'Wallet.Fund', entityType: 'Wallet', amount: (i) => i.amount as number })
  fundWallet(@Body() request: FundMyWalletDto) {
    return this.wallets.fundMyWallet(request);
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { errorMessage, isUniqueViolation } from '../common/errors.js';
import type { User } from '../generated/prisma/client.js';
import { PaymentGateway } from '../payments/payment-gateway.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Opens a user's virtual account with the provider and creates their wallet on it. Safe to
 * re-run: the provider is asked under the user's id, so a pass that crashed after the account
 * was issued gets the same account back; and the one-wallet-per-user constraint means a race
 * between the registration handler and the job cannot create two.
 */
@Injectable()
export class WalletProvisioningService {
  private readonly logger = new Logger(WalletProvisioningService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: PaymentGateway,
  ) {}

  /** True when the wallet exists afterwards. Never throws: the job retries anything left over. */
  async createAccountAndWallet(user: User): Promise<boolean> {
    this.logger.log(`Creating an account and wallet for ${user.email}`);

    try {
      const response = await this.gateway.createVirtualAccount(`${user.firstName} ${user.lastName}`, user.id, user.email);
      const data = response?.data;

      if (!data?.bankAccountNumber) {
        this.logger.warn(`The provider issued no virtual account for ${user.email}; the job will retry`);
        return false;
      }

      await this.prisma.inTransaction(async (tx) => {
        const now = new Date();
        const account = await tx.walletAccount.create({
          data: {
            providerCreatedAt: data.createdAt ? new Date(data.createdAt) : null,
            accountHolderId: data.accountHolderId,
            accountRef: data.accountRef,
            bvn: data.bvn ?? null,
            accountName: data.accountName,
            currency: data.currency,
            bankName: data.bankName,
            bankAccountNumber: data.bankAccountNumber,
            bankAccountName: data.bankAccountName,
            callbackUrl: data.callbackUrl,
            userId: user.id,
            createdAt: now,
            modifiedAt: now,
          },
        });

        await tx.wallet.create({
          data: {
            balance: '0.00',
            userId: user.id,
            walletIdentifier: data.bankAccountNumber!,
            walletAccountId: account.id,
            createdAt: now,
            modifiedAt: now,
          },
        });

        await tx.user.update({ where: { id: user.id }, data: { walletCreated: true } });
      });

      this.logger.log(`Account and wallet created for ${user.email}`);
      return true;
    } catch (error) {
      if (isUniqueViolation(error)) {
        // Someone else got there first - the user's wallet exists, which is the point.
        const existing = await this.prisma.wallet.findUnique({ where: { userId: user.id } });
        if (existing) {
          await this.prisma.user.update({ where: { id: user.id }, data: { walletCreated: true } });
          return true;
        }
        this.logger.error(`Wallet number collision for ${user.email}: ${errorMessage(error)}`);
        return false;
      }

      this.logger.error(`Error creating the account and wallet for ${user.email}: ${errorMessage(error)}`);
      return false;
    }
  }
}

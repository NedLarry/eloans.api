import { Global, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { AppConfig } from '../config/app-config.js';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';

/** Either the root client or the client of an open interactive transaction. */
export type Db = PrismaClient | Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor(config: AppConfig) {
    super({ adapter: new PrismaPg({ connectionString: config.databaseUrl }) });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    this.logger.log('Connected to Postgres');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /**
   * Runs `operation` in a transaction, committing on success and rolling back on any error.
   * Money moving between two wallets writes several rows that are only correct together: a
   * debit that commits without its matching credit is money destroyed.
   */
  inTransaction<T>(operation: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.$transaction(operation, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }
}

@Global()
@Module({
  providers: [AppConfig, PrismaService],
  exports: [AppConfig, PrismaService],
})
export class PrismaModule {}

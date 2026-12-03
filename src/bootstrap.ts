import 'reflect-metadata';
import { Logger, type LoggerService } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { join } from 'node:path';
import { AppModule } from './app.module.js';
import { AuditInterceptor } from './audit/audit.interceptor.js';
import { createValidationPipe, EnvelopeStatusInterceptor, GlobalExceptionFilter } from './common/http.js';
import { AppConfig } from './config/app-config.js';
import { TransactionPinPipe } from './pin/pin-protected.js';
import { DatabaseSeeder } from './seed/database-seeder.js';

export interface CreateAppOptions {
  logger?: LoggerService | false;
  /** Run the seeder (roles, admins, demo data) before answering, when SEEDING_ENABLED. */
  seed?: boolean;
}

/** Builds the configured application. Shared by main.ts and the end-to-end tests. */
export async function createApp(options: CreateAppOptions = {}): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // The webhooks verify signatures over the exact bytes received.
    rawBody: true,
    logger: options.logger === undefined ? undefined : options.logger === false ? false : options.logger,
  });

  const config = app.get(AppConfig);
  config.validate();

  app.useBodyParser('text', { type: 'text/*' });
  app.enableCors({ origin: true, methods: '*', allowedHeaders: '*' });
  app.useStaticAssets(join(process.cwd(), 'public'));
  app.enableShutdownHooks();

  // Order is execution order. Audit wraps everything, so refusals and thrown PIN failures are
  // recorded too; validation rejects malformed input before a PIN attempt is counted; the PIN
  // check runs last, immediately before the handler touches money.
  app.useGlobalInterceptors(app.get(AuditInterceptor), app.get(EnvelopeStatusInterceptor));
  app.useGlobalPipes(createValidationPipe(), app.get(TransactionPinPipe));
  app.useGlobalFilters(app.get(GlobalExceptionFilter));

  const document = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('eLoans API')
      .setDescription('Peer-to-peer lending: onboarding, loans, wallets and payments.')
      .setVersion('v1')
      .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Token must appear in header' })
      .build(),
  );
  SwaggerModule.setup('swagger', app, document);

  Logger.log(`Email dispatch: ${config.email.mode}. Payment provider: ${config.paymentProvider}.`, 'Bootstrap');

  // Opt-in, so a production start never inserts demo records unasked.
  if ((options.seed ?? true) && config.seeding.enabled) {
    await app.get(DatabaseSeeder).seed();
  }

  return app;
}

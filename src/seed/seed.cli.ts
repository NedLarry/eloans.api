import '../load-env.js';
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module.js';
import { DatabaseSeeder } from './database-seeder.js';

/** `npm run db:seed`: seeds without starting the HTTP server or the background jobs. */
async function main(): Promise<void> {
  process.env.JOBS_ENABLED = 'false';
  const app = await NestFactory.createApplicationContext(AppModule);
  try {
    await app.get(DatabaseSeeder).seed();
    Logger.log('Seeding complete', 'Seed');
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  Logger.error(error instanceof Error ? (error.stack ?? error.message) : String(error), 'Seed');
  process.exit(1);
});

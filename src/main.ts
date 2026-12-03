import './load-env.js';
import { Logger } from '@nestjs/common';
import { createApp } from './bootstrap.js';
import { FileLogger } from './common/file-logger.js';
import { AppConfig } from './config/app-config.js';

async function main(): Promise<void> {
  const app = await createApp({ logger: new FileLogger() });
  const config = app.get(AppConfig);

  await app.listen(config.port);
  Logger.log(`eLoans API listening on http://localhost:${config.port} (Swagger at /swagger)`, 'Bootstrap');
}

main().catch((error: unknown) => {
  Logger.error(`Application terminated unexpectedly: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`, 'Bootstrap');
  process.exit(1);
});

import { Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { errorMessage } from '../common/errors.js';
import { runWithRequestContext } from '../common/request-context.js';
import type { AppConfig } from '../config/app-config.js';

/**
 * A background job that runs once at start-up and then every `intervalMs` - the shape of the
 * C# BackgroundService + PeriodicTimer jobs.
 *
 * A failed pass is logged and never tears the host down; the next tick retries. Passes never
 * overlap: a slow one simply delays the next. Idempotency lives in the data each job writes,
 * not in memory, so a restart does not repeat work.
 */
export abstract class PeriodicJob implements OnApplicationBootstrap, OnApplicationShutdown {
  protected readonly logger = new Logger(this.constructor.name);
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  protected abstract readonly intervalMs: number;

  protected constructor(private readonly appConfig: AppConfig) {}

  /** One pass of the job. */
  abstract runOnce(): Promise<void>;

  onApplicationBootstrap(): void {
    if (!this.appConfig.jobsEnabled) return;

    // Started after the bootstrap completes, so a slow first pass never delays the API answering.
    setImmediate(() => void this.tick());
    this.timer = setInterval(() => void this.tick(), this.intervalMs);
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.running;
    this.logger.log('stopping');
  }

  private async tick(): Promise<void> {
    if (this.running || this.stopped) return;

    this.running = runWithRequestContext({}, async () => {
      try {
        await this.runOnce();
      } catch (error) {
        this.logger.error(`Error running ${this.constructor.name}: ${errorMessage(error)}`);
      }
    });

    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  protected get isStopping(): boolean {
    return this.stopped;
  }
}

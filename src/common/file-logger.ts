import { ConsoleLogger, type LogLevel } from '@nestjs/common';
import { appendFile, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { compactDate } from './dates.js';

/**
 * Console plus a daily rolling file, as the C# API's Serilog configuration did
 * (Logs/baboon-yyyyMMdd.log). Set LOG_DIRECTORY to an empty string to log to the console only.
 */
export class FileLogger extends ConsoleLogger {
  private readonly directory: string | null;

  constructor() {
    super('eLoans', { timestamp: true });
    const configured = process.env.LOG_DIRECTORY;
    this.directory = configured === '' ? null : (configured ?? join(process.cwd(), 'logs'));
    if (this.directory) mkdirSync(this.directory, { recursive: true });
  }

  protected override printMessages(messages: unknown[], context = '', logLevel: LogLevel = 'log', writeStreamType?: 'stdout' | 'stderr'): void {
    super.printMessages(messages, context, logLevel, writeStreamType);
    if (!this.directory) return;

    const stamp = new Date().toISOString();
    const lines = messages
      .map((m) => `${stamp} [${logLevel.toUpperCase()}] ${context ? `[${context}] ` : ''}${m instanceof Error ? (m.stack ?? m.message) : typeof m === 'string' ? m : JSON.stringify(m)}`)
      .join('\n');

    appendFile(join(this.directory, `eloan-${compactDate()}.log`), `${lines}\n`, () => undefined);
  }
}

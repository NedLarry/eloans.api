import type { INestApplication } from '@nestjs/common';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

/**
 * Boots the real application against a throwaway Postgres database - not an in-memory stand-in.
 * The behaviour under test is the money path, which depends on things only a real Postgres has:
 * the transactions the ledger writes inside and the row-version checks on wallets.
 *
 * The database is created, migrated with `prisma migrate deploy`, seeded by the app on start,
 * and dropped afterwards. Without a reachable Postgres the suite skips rather than failing.
 */
export interface TestApi {
  app: INestApplication;
  baseUrl: string;
  databaseUrl: string;
  db: pg.Client;
  close(): Promise<void>;
}

const adminUrl = (): URL | null => {
  const raw = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!raw) return null;
  const url = new URL(raw);
  url.pathname = '/postgres';
  url.search = '';
  return url;
};

export async function postgresReachable(): Promise<string | null> {
  const url = adminUrl();
  if (!url) return 'Set TEST_DATABASE_URL (or DATABASE_URL) to a Postgres the tests may create databases on.';
  const client = new pg.Client({ connectionString: url.toString() });
  try {
    await client.connect();
    await client.query('select 1');
    return null;
  } catch (error) {
    return `No Postgres to run against: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function onAdmin(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl()!.toString() });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

export async function startApi(env: Record<string, string> = {}): Promise<TestApi> {
  const name = `eloan_e2e_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const url = adminUrl()!;
  url.pathname = `/${name}`;
  url.search = '?schema=public';
  const databaseUrl = url.toString();

  await onAdmin(`CREATE DATABASE "${name}"`);

  const migrate = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf8',
  });
  if (migrate.status !== 0) {
    await onAdmin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    throw new Error(`prisma migrate deploy failed:\n${migrate.stdout}\n${migrate.stderr}`);
  }

  const emailDir = mkdtempSync(join(tmpdir(), 'eloan-e2e-mail-'));

  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    SEEDING_ENABLED: 'true',
    JOBS_ENABLED: 'false',
    EMAIL_MODE: 'Local',
    EMAIL_LOCAL_DIRECTORY: emailDir,
    LOG_DIRECTORY: '',
    PAYMENT_PROVIDER: 'Mock',
    JWT_SECRET: 'e2e-test-secret-0123456789abcdefghijklmnopqrstuvwxyz',
    INSTANTLY_WEBHOOK_SECRET: 'whsec_e2e_test',
    INSTANTLY_SECRET_KEY: '',
    ...env,
  });

  const { createApp } = await import('../../src/bootstrap.js');
  const app = await createApp({ logger: false });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };

  const db = new pg.Client({ connectionString: databaseUrl.replace('?schema=public', '') });
  await db.connect();

  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    databaseUrl,
    db,
    async close() {
      await db.end().catch(() => undefined);
      await app.close();
      await onAdmin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      rmSync(emailDir, { recursive: true, force: true });
    },
  };
}

export interface Reply<T = unknown> {
  status: number;
  body: { success: boolean; message: string; data?: T } & Record<string, unknown>;
  text: string;
}

/** A tiny HTTP client over fetch. */
export class Client {
  constructor(private readonly baseUrl: string) {}

  async send<T = unknown>(method: string, path: string, options: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}): Promise<Reply<T>> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.token) headers.authorization = `Bearer ${options.token}`;

    let body: string | undefined;
    if (options.raw !== undefined) {
      body = options.raw;
      headers['content-type'] ??= 'application/json';
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers['content-type'] = 'application/json';
    }

    const response = await fetch(`${this.baseUrl}${path}`, { method, headers, body });
    const text = await response.text();
    let parsed: Reply<T>['body'];
    try {
      parsed = text ? JSON.parse(text) : ({} as Reply<T>['body']);
    } catch {
      parsed = {} as Reply<T>['body'];
    }
    return { status: response.status, body: parsed, text };
  }

  get<T = unknown>(path: string, token?: string) {
    return this.send<T>('GET', path, { token });
  }

  post<T = unknown>(path: string, body: unknown, token?: string) {
    return this.send<T>('POST', path, { body, token });
  }

  async login(email: string, password = 'Password123'): Promise<string> {
    const reply = await this.post<{ token: string }>('/api/Accounts/Login', { email, password });
    if (!reply.body.data?.token) throw new Error(`could not sign ${email} in: ${reply.text}`);
    return reply.body.data.token;
  }
}

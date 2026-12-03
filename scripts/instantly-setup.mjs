// Connects this API to an Instantly gateway (Instantly.gateway.api) for local development:
//
//   1. onboards eLoans as an Instantly merchant (unless .env already holds a working key),
//   2. registers this API's webhook endpoint with Instantly,
//   3. writes PAYMENT_PROVIDER, INSTANTLY_BASE_URL, INSTANTLY_SECRET_KEY and
//      INSTANTLY_WEBHOOK_SECRET into .env.
//
// Usage:  INSTANTLY_ADMIN_API_KEY=<the gateway's ADMIN_API_KEY> npm run instantly:setup
//         (or: npm run instantly:setup -- --admin-key <key>)
//
// Safe to re-run: an existing working secret key is kept, and the webhook secret is only
// rotated when .env does not already have one. Test mode only - the keys it writes are sk_test_.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ENV_FILE = resolve(process.cwd(), '.env');

function readEnvFile() {
  if (!existsSync(ENV_FILE)) return {};
  const values = {};
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (match) values[match[1]] = match[2];
  }
  return values;
}

function writeEnvFile(updates) {
  let text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';
  for (const [key, value] of Object.entries(updates)) {
    const line = `${key}=${value}`;
    const pattern = new RegExp(`^\\s*${key}\\s*=.*$`, 'm');
    text = pattern.test(text) ? text.replace(pattern, line) : `${text.replace(/\n*$/, '\n')}${line}\n`;
  }
  writeFileSync(ENV_FILE, text);
}

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const mask = (value) => (value ? `${value.slice(0, 8)}…${value.slice(-4)}` : '(none)');

const fileEnv = readEnvFile();
const setting = (name, fallback) => process.env[name] || fileEnv[name] || fallback;

const baseUrl = (argument('base-url') ?? setting('INSTANTLY_BASE_URL', 'http://localhost:5139')).replace(/\/+$/, '');
const adminKey = argument('admin-key') ?? process.env.INSTANTLY_ADMIN_API_KEY;
const appBaseUrl = setting('APP_BASE_URL', 'http://localhost:5277').replace(/\/+$/, '');
const merchantEmail = setting('APP_SUPPORT_EMAIL', 'support@eloans.test');
const webhookUrl = `${appBaseUrl}/api/Payments/webhooks/instantly`;

async function call(method, path, key, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  return { status: response.status, json, text };
}

function fail(message) {
  console.error(`\n✖ ${message}`);
  process.exit(1);
}

async function main() {
  console.log(`Instantly gateway: ${baseUrl}`);

  const health = await fetch(`${baseUrl}/api/health`).catch(() => null);
  if (!health?.ok) {
    fail(`Instantly is not answering at ${baseUrl}/api/health. Start Instantly.gateway.api (npm run db:up && npm run dev there) or pass --base-url.`);
  }

  // 1. A merchant key: keep the one in .env if Instantly still accepts it.
  let secretKey = setting('INSTANTLY_SECRET_KEY', '');
  if (secretKey.startsWith('sk_test_') && (await call('GET', '/api/balance', secretKey)).status === 200) {
    console.log(`✔ Reusing the merchant key in .env (${mask(secretKey)})`);
  } else {
    if (!adminKey) {
      fail("No working INSTANTLY_SECRET_KEY in .env, so eLoans must be onboarded as a merchant. Set INSTANTLY_ADMIN_API_KEY to the gateway's ADMIN_API_KEY (its .env) or pass --admin-key.");
    }
    const created = await call('POST', '/api/admin/merchants', adminKey, { name: 'eLoans', email: merchantEmail });
    if (created.status !== 201 || !created.json?.keys?.testSecretKey) {
      fail(`Instantly refused to create the merchant (${created.status}): ${created.text}`);
    }
    secretKey = created.json.keys.testSecretKey;
    console.log(`✔ Onboarded eLoans as Instantly merchant ${created.json.merchant.id} (${mask(secretKey)})`);
  }

  // 2. The webhook endpoint. Instantly only reveals the secret the first time it is set.
  const endpoint = await call('PUT', '/api/webhooks/endpoint', secretKey, { url: webhookUrl });
  if (endpoint.status !== 200 && endpoint.status !== 201) {
    fail(
      `Instantly refused the webhook URL ${webhookUrl} (${endpoint.status}): ${endpoint.text}\n` +
        '  A plain-http URL is only accepted in test mode with WEBHOOKS_ALLOW_PRIVATE_NETWORKS=true in the gateway.',
    );
  }

  let webhookSecret = endpoint.json?.secret ?? null;
  if (!webhookSecret) {
    const existing = setting('INSTANTLY_WEBHOOK_SECRET', '');
    if (existing.startsWith('whsec_')) {
      webhookSecret = existing;
      console.log(`✔ Webhook endpoint already set to ${webhookUrl}; keeping the secret in .env (${mask(webhookSecret)})`);
    } else {
      const rotated = await call('POST', '/api/webhooks/endpoint/rotate-secret?graceHours=0', secretKey);
      if (rotated.status !== 200 || !rotated.json?.secret) fail(`Could not obtain a webhook secret (${rotated.status}): ${rotated.text}`);
      webhookSecret = rotated.json.secret;
      console.log(`✔ Webhook endpoint already existed; issued a new secret (${mask(webhookSecret)})`);
    }
  } else {
    console.log(`✔ Webhook endpoint set to ${webhookUrl} (${mask(webhookSecret)})`);
  }

  // 3. Into .env.
  writeEnvFile({
    PAYMENT_PROVIDER: 'Instantly',
    INSTANTLY_BASE_URL: baseUrl,
    INSTANTLY_SECRET_KEY: secretKey,
    INSTANTLY_WEBHOOK_SECRET: webhookSecret,
  });
  console.log(`✔ Wrote PAYMENT_PROVIDER, INSTANTLY_BASE_URL, INSTANTLY_SECRET_KEY and INSTANTLY_WEBHOOK_SECRET to ${ENV_FILE}`);
  console.log('\nRestart eloan.api to pick them up.');
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));

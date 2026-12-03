// tsc only emits .js, so the email templates are copied next to the compiled email module.
// Usage: node scripts/copy-assets.mjs [outRoot]   (default: dist)
import { cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const outRoot = process.argv[2] ?? 'dist';
const assets = [['src/emails/templates', join(outRoot, 'emails/templates')]];

for (const [from, to] of assets) {
  if (existsSync(from)) {
    cpSync(from, to, { recursive: true });
  }
}

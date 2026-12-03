import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Placeholders substituted verbatim. Confined to links this application builds itself -
 * HTML-encoding a URL would break the `&` between its query parameters - and markup chosen
 * from a fixed set, never anything a caller supplies.
 */
const RAW_VALUE_KEYS = new Set(['ActionUrl', 'SignInUrl', 'SupportUrl', 'Glyph']);

const TEMPLATE_DIR = fileURLToPath(new URL('./templates/', import.meta.url));

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#x27;',
  '+': '&#x2B;',
};

/** What stops a display name of "<script>" arriving as markup in someone's inbox. */
export function htmlEncode(value: string): string {
  return value.replace(/[&<>"'+]/g, (c) => ENTITIES[c]!);
}

/**
 * Renders the email bodies and the verification-result page from the templates shipped next
 * to this module, substituting `{{Placeholder}}` tokens. Every value is HTML-encoded except the
 * raw keys above; a null value renders as nothing rather than leaving the placeholder.
 */
@Injectable()
export class EmailTemplateRenderer {
  private readonly logger = new Logger(EmailTemplateRenderer.name);
  private readonly cache = new Map<string, string>();

  render(templateName: string, values: Record<string, string | number | null | undefined>): string {
    let rendered = this.load(templateName);

    for (const [key, value] of Object.entries(values)) {
      const text = value === null || value === undefined ? '' : String(value);
      rendered = rendered.split(`{{${key}}}`).join(RAW_VALUE_KEYS.has(key) ? text : htmlEncode(text));
    }

    return rendered;
  }

  private load(templateName: string): string {
    const cached = this.cache.get(templateName);
    if (cached !== undefined) return cached;

    // Only bare file names: a template name never contains a path.
    const path = `${TEMPLATE_DIR}${templateName}`;
    if (/[\\/]/.test(templateName) || !existsSync(path)) {
      const available = existsSync(TEMPLATE_DIR) ? readdirSync(TEMPLATE_DIR).join(', ') : '(template directory missing)';
      this.logger.error(`Email template ${templateName} was not found. Available: ${available}`);
      throw new Error(`Email template '${templateName}' was not found.`);
    }

    const template = readFileSync(path, 'utf8');
    this.cache.set(templateName, template);
    return template;
  }
}

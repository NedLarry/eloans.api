import { Injectable, Logger } from '@nestjs/common';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import { AppConfig } from '../config/app-config.js';

export interface Mailbox {
  name: string;
  address: string;
}

/** A composed message: multipart/alternative, plain text first, then HTML. */
export interface OutgoingEmail {
  from: Mailbox;
  to: Mailbox;
  subject: string;
  text: string;
  html: string;
}

/**
 * The transport, separated from composition so what goes in an email can be tested without a
 * mail server. Selected by EMAIL_MODE: Smtp sends, Local writes to disk.
 */
export abstract class EmailDispatcher {
  abstract send(message: OutgoingEmail): Promise<void>;
}

const toNodemailer = (message: OutgoingEmail) => ({
  from: { name: message.from.name, address: message.from.address },
  to: { name: message.to.name, address: message.to.address },
  subject: message.subject,
  // nodemailer builds multipart/alternative with text before html, which is the order that
  // matters: a client renders the last part it understands.
  text: message.text,
  html: message.html,
});

@Injectable()
export class SmtpEmailDispatcher extends EmailDispatcher {
  private readonly logger = new Logger(SmtpEmailDispatcher.name);

  constructor(private readonly config: AppConfig) {
    super();
  }

  async send(message: OutgoingEmail): Promise<void> {
    const { host, port, username, password, secureSocketOptions } = this.config.email;

    // TLS comes from configuration rather than being inferred from the port number.
    const options: SMTPTransport.Options = { host, port };
    switch (secureSocketOptions) {
      case 'None':
        options.secure = false;
        options.ignoreTLS = true;
        break;
      case 'SslOnConnect':
        options.secure = true;
        break;
      case 'StartTls':
        options.secure = false;
        options.requireTLS = true;
        break;
      case 'StartTlsWhenAvailable':
        options.secure = false;
        break;
      case 'Auto':
        options.secure = port === 465;
        break;
    }

    // Authenticate whenever a password is configured; a local catcher needs none.
    if (password) options.auth = { user: username ?? '', pass: password };

    const transport = nodemailer.createTransport(options);
    try {
      await transport.sendMail(toNodemailer(message));
    } finally {
      transport.close();
    }

    this.logger.log(`Delivered "${message.subject}" to ${message.to.address} via ${host}:${port}`);
  }
}

/**
 * Writes emails to a folder instead of sending them, and logs the action link so the
 * verification and reset flows can be clicked straight from the console.
 *
 * Each message is written twice: a .html that opens in a browser exactly as the recipient
 * would see it, and a .eml carrying the full MIME structure.
 */
@Injectable()
export class FileEmailDispatcher extends EmailDispatcher {
  private readonly logger = new Logger('LocalEmail');

  constructor(private readonly config: AppConfig) {
    super();
  }

  async send(message: OutgoingEmail): Promise<void> {
    const directory = this.config.email.localDirectory;
    await mkdir(directory, { recursive: true });

    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..*$/, '');
    const stem = `${stamp}-${String(Date.now() % 1000).padStart(3, '0')}_${sanitise(message.to.address)}_${sanitise(message.subject)}`;

    const eml = await new MailComposer(toNodemailer(message)).compile().build();
    const emlPath = join(directory, `${stem}.eml`);
    await writeFile(emlPath, eml);
    await writeFile(join(directory, `${stem}.html`), message.html, 'utf8');

    const link = /https?:\/\/\S+/.exec(message.text)?.[0];
    this.logger.log(
      link
        ? `"${message.subject}" for ${message.to.address} -> ${emlPath}\n    LINK: ${link}`
        : `"${message.subject}" for ${message.to.address} -> ${emlPath}`,
    );
  }
}

function sanitise(value: string | null | undefined): string {
  if (!value || value.trim() === '') return 'message';
  const cleaned = [...value].map((c) => (/[\p{L}\p{N}]/u.test(c) ? c : '-')).join('');
  return cleaned.length <= 60 ? cleaned : cleaned.slice(0, 60);
}

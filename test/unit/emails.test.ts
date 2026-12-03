import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { EmailDispatcher, type OutgoingEmail } from '../../src/emails/email-dispatcher.js';
import { EmailManager } from '../../src/emails/email-manager.js';
import { EmailTemplateRenderer } from '../../src/emails/email-template-renderer.js';
import { configWith } from '../support/config.js';

class RecordingDispatcher extends EmailDispatcher {
  readonly sent: OutgoingEmail[] = [];
  fail = false;

  async send(message: OutgoingEmail): Promise<void> {
    if (this.fail) throw new Error('SMTP down');
    this.sent.push(message);
  }

  get last(): OutgoingEmail {
    return this.sent.at(-1)!;
  }
}

const values = (extra: Record<string, string | null> = {}) => ({
  FirstName: 'Chidi',
  Email: 'chidi@baboon.test',
  ActionUrl: 'https://eloans.test/api/Onboarding/verify-email?email=a%40b.test&token=Xyz%2B123',
  ExpiryHours: '24',
  SupportEmail: 'support@eloans.test',
  RequestedAt: '16 August 2026 at 12:00 UTC',
  ChangedAt: '16 August 2026 at 12:00 UTC',
  SignInUrl: 'https://eloans.test/',
  Year: '2026',
  ...extra,
});

describe('EmailTemplateRenderer', () => {
  const renderer = new EmailTemplateRenderer();

  for (const template of ['EmailVerification.html', 'PasswordReset.html', 'PasswordResetSuccess.html']) {
    it(`ships and renders ${template}`, () => {
      const html = renderer.render(template, values());
      assert.match(html, /<html/);
      assert.match(html, /Chidi/);
      assert.equal(html.includes('{{'), false, 'every placeholder should have been substituted');
    });
  }

  for (const [template, buttonText] of [
    ['EmailVerification.html', 'Click here to verify your email'],
    ['PasswordReset.html', 'Reset Password'],
  ]) {
    it(`gives ${template} the agreed button wording and the link`, () => {
      const html = renderer.render(template, values());
      assert.ok(html.includes(buttonText));
      assert.ok(html.split('https://eloans.test').length - 1 >= 2, 'the URL should appear in both the anchor and the VML button');
    });
  }

  it('substitutes a URL verbatim so its query string survives', () => {
    assert.ok(renderer.render('EmailVerification.html', values()).includes('?email=a%40b.test&token=Xyz%2B123'));
  });

  it("does not let a user's own name smuggle markup into someone's inbox", () => {
    const html = renderer.render('EmailVerification.html', values({ FirstName: "<script>alert('xss')</script>" }));
    assert.equal(html.includes('<script>alert'), false);
    assert.ok(html.includes('&lt;script&gt;'));
  });

  it('renders a missing value as nothing rather than leaving the placeholder', () => {
    assert.equal(renderer.render('EmailVerification.html', values({ FirstName: null })).includes('{{FirstName}}'), false);
  });

  it('renders both outcomes of the verification result page', () => {
    const page = (state: string) =>
      renderer.render('VerificationResult.html', { State: state, Glyph: '<path/>', Heading: 'H', Message: 'M', SignInUrl: 'https://eloans.test/', ButtonText: 'Sign in', Year: '2026' });
    assert.ok(page('ok').includes('ok'));
    assert.ok(page('bad').includes('bad'));
    assert.equal(page('ok').includes('{{'), false);
  });

  it('fails loudly for a template that is not shipped', () => {
    assert.throws(() => renderer.render('Missing.html', {}));
    assert.throws(() => renderer.render('../package.json', {}));
  });
});

describe('EmailManager', () => {
  let dispatcher: RecordingDispatcher;
  let manager: EmailManager;
  const user = { firstName: 'Chidi', lastName: 'Okeke', email: 'chidi@baboon.test' };

  const build = (env: Record<string, string | undefined> = {}) => {
    dispatcher = new RecordingDispatcher();
    manager = new EmailManager(
      configWith({
        APP_BASE_URL: 'https://api.eloans.test',
        APP_CLIENT_URL: 'https://app.eloans.test',
        APP_SUPPORT_EMAIL: 'support@eloans.test',
        APP_TOKEN_EXPIRY_HOURS: '24',
        EMAIL_FROM_NAME: 'eLoans',
        EMAIL_FROM_EMAIL: 'no-reply@eloans.test',
        ...env,
      }),
      new EmailTemplateRenderer(),
      dispatcher,
    );
  };

  beforeEach(() => build());

  it('addresses and signs a verification email from configuration', async () => {
    await manager.sendEmailVerificationToken('tok', user);
    assert.equal(dispatcher.last.subject, 'Verify your email address');
    assert.deepEqual(dispatcher.last.to, { name: 'Chidi Okeke', address: 'chidi@baboon.test' });
    assert.deepEqual(dispatcher.last.from, { name: 'eLoans', address: 'no-reply@eloans.test' });
  });

  it('carries both an html and a plain-text part on every email', async () => {
    await manager.sendEmailVerificationToken('tok', user);
    await manager.sendPasswordResetToken('tok', user);
    await manager.sendPasswordResetSuccessEmail(user);
    for (const message of dispatcher.sent) {
      assert.ok(message.text.length > 0);
      assert.match(message.html, /<html/);
    }
  });

  it('does not copy the first recipient when sending twice', async () => {
    await manager.sendEmailVerificationToken('tok', user);
    await manager.sendEmailVerificationToken('tok', { ...user, email: 'ngozi@baboon.test' });
    assert.equal(dispatcher.last.to.address, 'ngozi@baboon.test');
  });

  it('points the verification link at the API and escapes the token', async () => {
    await manager.sendEmailVerificationToken('Xyz+1/2=', user);
    assert.ok(dispatcher.last.text.includes('https://api.eloans.test/api/Onboarding/verify-email?email=chidi%40baboon.test&token=Xyz%2B1%2F2%3D'));
  });

  it('points the reset link at the hosted page, not the API', async () => {
    await manager.sendPasswordResetToken('tok', user);
    assert.ok(dispatcher.last.text.includes('https://app.eloans.test/reset-password.html?email=chidi%40baboon.test&token=tok'));
  });

  it('falls back to the base URL when no client URL is configured', async () => {
    build({ APP_CLIENT_URL: undefined });
    await manager.sendPasswordResetToken('tok', user);
    assert.ok(dispatcher.last.text.includes('https://api.eloans.test/reset-password.html'));
  });

  it('states the expiry from configuration', async () => {
    build({ APP_TOKEN_EXPIRY_HOURS: '6' });
    await manager.sendEmailVerificationToken('tok', user);
    assert.ok(dispatcher.last.text.includes('expires in 6 hours'));
  });

  it('names the account in the reset confirmation and offers a way back in', async () => {
    await manager.sendPasswordResetSuccessEmail(user);
    assert.ok(dispatcher.last.text.includes('chidi@baboon.test'));
    assert.ok(dispatcher.last.text.includes('https://app.eloans.test/'));
  });

  it('cannot deliver a display name as markup', async () => {
    await manager.sendEmailVerificationToken('tok', { ...user, firstName: '<b>Chidi</b>' });
    assert.equal(dispatcher.last.html.includes('<b>Chidi</b>'), false);
  });

  it('leaves no template placeholder in a sent message', async () => {
    await manager.sendEmailVerificationToken('tok', user);
    await manager.sendPasswordResetToken('tok', user);
    await manager.sendPasswordResetSuccessEmail(user);
    for (const message of dispatcher.sent) assert.equal(message.html.includes('{{'), false, message.subject);
  });

  it('surfaces a transport failure to the caller', async () => {
    dispatcher.fail = true;
    await assert.rejects(() => manager.sendEmailVerificationToken('tok', user));
  });
});

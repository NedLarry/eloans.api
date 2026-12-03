import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getMetadataStorage } from 'class-validator';
import { deriveAction, isSecret, readOutcome, snapshot } from '../../src/audit/audit.service.js';
import { PasswordHasher } from '../../src/auth/password-hasher.js';
import { UserTokenProvider } from '../../src/auth/user-token-provider.js';
import { InstantlyWebhookVerifier } from '../../src/payments/webhook-verifiers.js';
import { ChangeTransactionPinDto, SetTransactionPinDto, UpdateProfileDto } from '../../src/accounts/accounts.dto.js';
import { FundLoanDto, LoanRequestDto, RepayLoanDto } from '../../src/loans/loan.dto.js';
import { AddBankDto, LoginDto, RegisterUserDto, ResetPasswordDto, ValidateEmailTokenDto, RefreshTokenDto } from '../../src/onboarding/onboarding.dto.js';
import { isPinProtected } from '../../src/pin/pin-protected.js';
import { FundMyWalletDto, TransferToBankDto } from '../../src/wallets/wallet.dto.js';
import { configWith } from '../support/config.js';

describe('Audit redaction', () => {
  for (const secret of ['pin', 'Pin', 'confirmPin', 'currentPin', 'newPin', 'confirmNewPin', 'transactionPin', 'password', 'newPassword', 'confirmPassword', 'token', 'refreshToken', 'emailToken', 'clientSecret', 'bvn', 'BVN', 'nin', 'otp']) {
    it(`redacts ${secret}`, () => assert.equal(isSecret(secret), true));
  }

  it('keeps the non-secret detail, and marks redacted fields rather than dropping them', () => {
    const json = JSON.parse(snapshot({ amount: 5000, transactionPin: '4826', accountNumber: '0123456789', nested: { pin: '1' } })!);
    assert.deepEqual(json, { amount: 5000, transactionPin: '[redacted]', accountNumber: '0123456789', nested: '[object]' });
  });

  for (const secret of ['4826', 'Password123', 'eyJhbGciOi.token.value']) {
    it(`never writes ${secret} into a snapshot`, () => {
      const out = snapshot({ pin: secret, confirmPin: secret, password: secret, newPassword: secret, confirmPassword: secret, token: secret })!;
      assert.equal(out.includes(secret), false, out);
    });
  }

  // Sweeps every request body the API accepts: any property whose name looks secret-bearing
  // must be one the redactor catches.
  const bodies = [
    ChangeTransactionPinDto, SetTransactionPinDto, UpdateProfileDto, FundLoanDto, LoanRequestDto, RepayLoanDto,
    AddBankDto, LoginDto, RegisterUserDto, ResetPasswordDto, ValidateEmailTokenDto, RefreshTokenDto, FundMyWalletDto, TransferToBankDto,
  ];
  for (const type of bodies) {
    it(`lets no secret-bearing property of ${type.name} escape redaction`, () => {
      const declared = getMetadataStorage()
        .getTargetValidationMetadatas(type, '', true, false)
        .map((m) => m.propertyName);
      assert.ok(declared.length > 0, `${type.name} declares no properties`);
      for (const name of declared) {
        if (/pin|password|token|secret|bvn|nin|otp/i.test(name)) assert.equal(isSecret(name), true, `${type.name}.${name}`);
      }
    });
  }
});

describe('Audit descriptors and outcomes', () => {
  for (const [typeName, expected] of [
    ['GetMyWalletQuery', 'GetMyWallet'],
    ['PatchProfileCommand', 'PatchProfile'],
    ['RefreshTokenCommand', 'RefreshToken'],
    ['SomethingHandler', 'SomethingHandler'],
  ]) {
    it(`derives ${expected} from ${typeName}`, () => assert.equal(deriveAction(typeName), expected));
  }

  it('reads success: false as a refusal, not a success', () => {
    assert.equal(readOutcome({ success: false, message: 'Wrong' }).succeeded, false);
    assert.equal(readOutcome({ success: true, message: 'OK' }).succeeded, true);
  });

  it('lifts the amount and the server-minted reference off the response', () => {
    const outcome = readOutcome({ success: true, message: 'ok', data: { amountPaid: 1500, reference: 'RPY-1' } });
    assert.equal(outcome.amount, 1500);
    assert.equal(outcome.reference, 'RPY-1');
  });
});

describe('PIN-protected requests', () => {
  it('covers every request that moves money, and nothing else', () => {
    assert.equal(isPinProtected(FundLoanDto), true);
    assert.equal(isPinProtected(RepayLoanDto), true);
    assert.equal(isPinProtected(TransferToBankDto), true);
    assert.equal(isPinProtected(FundMyWalletDto), true);
    assert.equal(isPinProtected(LoanRequestDto), false);
    assert.equal(isPinProtected(SetTransactionPinDto), false);
  });
});

describe('PasswordHasher', () => {
  it('verifies the right secret and refuses the wrong one', async () => {
    const hash = await PasswordHasher.hash('4826');
    assert.equal(await PasswordHasher.verify(hash, '4826'), true);
    assert.equal(await PasswordHasher.verify(hash, '4827'), false);
    assert.equal(await PasswordHasher.verify(hash, ''), false);
    assert.equal(await PasswordHasher.verify('garbage', '4826'), false);
  });

  it('salts every hash', async () => assert.notEqual(await PasswordHasher.hash('same'), await PasswordHasher.hash('same')));
});

describe('UserTokenProvider', () => {
  const provider = new UserTokenProvider(configWith({ APP_TOKEN_EXPIRY_HOURS: '24', TOKEN_SECRET: 'unit-test-secret' }));
  const user = '00000000-0000-0000-0000-000000000001';

  it('accepts a fresh token for its purpose, user and stamp', () => {
    assert.equal(provider.validate('ResetPassword', provider.generate('ResetPassword', user, 's1'), user, 's1'), true);
  });

  it('refuses another purpose, another user, a rotated stamp, a tampered token and an expired one', () => {
    const token = provider.generate('ResetPassword', user, 's1');
    assert.equal(provider.validate('EmailConfirmation', token, user, 's1'), false);
    assert.equal(provider.validate('ResetPassword', token, '00000000-0000-0000-0000-000000000002', 's1'), false);
    assert.equal(provider.validate('ResetPassword', token, user, 's2'), false);
    assert.equal(provider.validate('ResetPassword', `${token}x`, user, 's1'), false);
    const old = provider.generate('ResetPassword', user, 's1', new Date(Date.now() - 25 * 3_600_000));
    assert.equal(provider.validate('ResetPassword', old, user, 's1'), false);
  });
});

describe('InstantlyWebhookVerifier', () => {
  const secret = 'whsec_unit';
  const body = JSON.stringify({ id: 'evt_1', type: 'virtual_account.credited', livemode: false, data: { accountNumber: '1', amount: 100 } });
  const now = new Date(Date.UTC(2026, 7, 16, 12, 0, 0));
  const t = Math.floor(now.getTime() / 1000);

  const verifier = (configured = secret, key = 'sk_test_x') => {
    const v = new InstantlyWebhookVerifier(configWith({ INSTANTLY_WEBHOOK_SECRET: configured, INSTANTLY_SECRET_KEY: key, INSTANTLY_SIGNATURE_TOLERANCE_SECONDS: '300' }));
    v.now = () => now;
    return v;
  };
  const header = (s = secret, at = t, payload = body) => `t=${at},v1=${InstantlyWebhookVerifier.compute(s, at, payload)}`;

  it('accepts a correctly signed delivery', () => {
    const event = verifier().verify(body, header());
    assert.equal(event?.type, 'virtual_account.credited');
    assert.equal(event?.modeMatches, true);
  });

  it('refuses a body changed after signing', () => assert.equal(verifier().verify(body.replace('100', '999'), header()), null));
  it('refuses a signature made with another secret', () => assert.equal(verifier().verify(body, header('whsec_other')), null));
  it('refuses an old delivery replayed later', () => assert.equal(verifier().verify(body, header(secret, t - 301)), null));

  it('accepts either signature during a secret rotation', () => {
    const both = `t=${t},v1=${InstantlyWebhookVerifier.compute('whsec_old', t, body)},v1=${InstantlyWebhookVerifier.compute(secret, t, body)}`;
    assert.notEqual(verifier().verify(body, both), null);
  });

  for (const junk of [null, '', 'garbage', `t=${t}`, 'v1=abc']) {
    it(`refuses a missing or junk header ${JSON.stringify(junk)}`, () => assert.equal(verifier().verify(body, junk), null));
  }

  for (const configured of ['', '   ']) {
    it(`refuses everything with no secret configured (${JSON.stringify(configured)})`, () => assert.equal(verifier(configured).verify(body, header()), null));
  }

  it('flags an event from the other mode', () => assert.equal(verifier(secret, 'sk_live_x').verify(body, header())?.modeMatches, false));
});

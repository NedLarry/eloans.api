import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addMinutes } from '../../src/common/dates.js';
import { parseUtcDate } from '../../src/common/dates.js';
import { normaliseKeys } from '../../src/common/http.js';
import { formatN2 } from '../../src/common/money.js';
import { parseEnum, LOAN_STATUS_ORDINALS } from '../../src/domain/domain.js';
import { PhoneNumbers } from '../../src/onboarding/phone-number.js';
import { VerificationEmailSchedule } from '../../src/onboarding/verification-email-schedule.js';
import { deterministicAccountNumber } from '../../src/payments/mock.gateway.js';
import { toKobo } from '../../src/payments/instantly.gateway.js';
import { TransactionPinService } from '../../src/pin/transaction-pin.service.js';
import { TransactionReference } from '../../src/wallets/transaction-reference.js';
import { UsersService } from '../../src/auth/users.service.js';

describe('PhoneNumbers', () => {
  for (const number of ['08012345678', '08099887766', '+2348012345678', '2348012345678', '  08012345678  ']) {
    it(`accepts ${JSON.stringify(number)}`, () => assert.equal(PhoneNumbers.isValid(number), true));
  }

  for (const number of ['', '   ', null, '12345', 'not a phone number', '080123456789012']) {
    it(`rejects ${JSON.stringify(number)}`, () => assert.equal(PhoneNumbers.isValid(number), false));
  }

  for (const [input, expected] of [
    ['08012345678', '2348012345678'],
    ['+2348012345678', '2348012345678'],
    ['2348012345678', '2348012345678'],
    ['0801-234-5678', '2348012345678'],
  ]) {
    it(`normalises ${input} to ${expected}`, () => assert.equal(PhoneNumbers.strip(input), expected));
  }

  it('returns null for nothing', () => {
    assert.equal(PhoneNumbers.strip(null), null);
    assert.equal(PhoneNumbers.strip('   '), null);
  });

  it('keeps the digits of an unparseable number rather than losing it', () => {
    assert.equal(PhoneNumbers.strip('abc-123-def'), '123');
  });

  it('always normalises a validated number to something storable', () => {
    const asTyped = '0803 123 4567';
    assert.equal(PhoneNumbers.isValid(asTyped), true);
    assert.match(PhoneNumbers.strip(asTyped)!, /^\d+$/);
  });
});

describe('VerificationEmailSchedule', () => {
  const now = new Date(Date.UTC(2026, 7, 16, 12, 0, 0));

  it('makes an address that was never sent to due immediately', () => assert.equal(VerificationEmailSchedule.isDue(0, null, now), true));
  it('treats a send count without a timestamp as due', () => assert.equal(VerificationEmailSchedule.isDue(2, null, now), true));

  for (const [sendCount, minutesSince, expected] of [
    [1, 4, false],
    [1, 5, true],
    [2, 29, false],
    [2, 30, true],
    [3, 119, false],
    [3, 120, true],
    [4, 719, false],
    [4, 720, true],
  ] as const) {
    it(`after ${sendCount} send(s) and ${minutesSince} min it is ${expected ? '' : 'not '}due`, () => {
      assert.equal(VerificationEmailSchedule.isDue(sendCount, addMinutes(now, -minutesSince), now), expected);
    });
  }

  for (const sendCount of [5, 6, 50]) {
    it(`sends nothing more once ${sendCount} have gone, however long it has been`, () => {
      assert.equal(VerificationEmailSchedule.isDue(sendCount, addMinutes(now, -100_000), now), false);
    });
  }

  it('is five emails over about fifteen hours', () => {
    assert.equal(VerificationEmailSchedule.MaximumSends, 5);
    const total = VerificationEmailSchedule.BackoffMinutes.reduce((a, b) => a + b, 0);
    assert.ok(total >= 14 * 60 && total <= 16 * 60, `${total} minutes`);
  });

  it('reports when the following email is expected', () => {
    const last = addMinutes(now, -10);
    assert.deepEqual(VerificationEmailSchedule.nextDueAt(2, last), addMinutes(last, 30));
    assert.equal(VerificationEmailSchedule.nextDueAt(5, last), null);
  });
});

describe('TransactionReference', () => {
  it('carries its prefix and today\'s date', () => {
    const now = new Date(Date.UTC(2026, 7, 16));
    assert.match(TransactionReference.create('RPY', now), /^RPY-20260816-/);
  });

  it('ends in eight upper-case hex characters', () => assert.match(TransactionReference.forFunding(), /-[0-9A-F]{8}$/));

  it('does not collide', () => {
    const refs = new Set(Array.from({ length: 1000 }, () => TransactionReference.forRepayment()));
    assert.equal(refs.size, 1000);
  });

  it('gives each kind of movement its own prefix', () => {
    assert.match(TransactionReference.forRepayment(), /^RPY-/);
    assert.match(TransactionReference.forDisbursement(), /^DSB-/);
    assert.match(TransactionReference.forFunding(), /^FND-/);
    assert.match(TransactionReference.forWithdrawal(), /^WDR-/);
    assert.equal(TransactionReference.reversalOf('WDR-1'), 'RVS-WDR-1');
  });
});

describe('Transaction PIN rules', () => {
  for (const [pin, ok] of [
    ['4826', true],
    ['123', false],
    ['12345', false],
    ['12a4', false],
    ['1111', false],
    ['1234', false],
    ['4321', false],
    ['', false],
  ] as const) {
    it(`${ok ? 'accepts' : 'rejects'} ${JSON.stringify(pin)}`, () => assert.equal(TransactionPinService.wellFormedReason(pin) === null, ok));
  }
});

describe('Password policy', () => {
  it('matches the Identity policy: ten characters and a digit', () => {
    assert.deepEqual(UsersService.validatePassword('Password123'), []);
    assert.deepEqual(UsersService.validatePassword('short1'), ['Passwords must be at least 10 characters.']);
    assert.deepEqual(UsersService.validatePassword('longpassword'), ["Passwords must have at least one digit ('0'-'9')."]);
  });
});

describe('Money and wire formats', () => {
  it('formats like C# N2', () => assert.equal(formatN2(115000), '115,000.00'));

  it('converts naira to kobo exactly and refuses fractions of a kobo', () => {
    assert.equal(toKobo(1234.56), 123_456);
    assert.equal(toKobo('0.1'), 10);
    assert.throws(() => toKobo(1.005));
  });

  it('derives stable mock account numbers', () => {
    assert.equal(deterministicAccountNumber('Chidi Okeke'), deterministicAccountNumber('Chidi Okeke'));
    assert.match(deterministicAccountNumber('Chidi Okeke'), /^90\d{8}$/);
  });

  it('reads enums by name or ordinal, ignoring case', () => {
    assert.equal(parseEnum('repaid', LOAN_STATUS_ORDINALS), 'Repaid');
    assert.equal(parseEnum('4', LOAN_STATUS_ORDINALS), 'Repaid');
    assert.equal(parseEnum(2, LOAN_STATUS_ORDINALS), 'Disbursed');
    assert.equal(parseEnum('Nope', LOAN_STATUS_ORDINALS), undefined);
  });

  it('reads a zone-less date as UTC, as the C# handler did', () => {
    assert.equal(parseUtcDate('2026-12-01T10:00:00')!.toISOString(), '2026-12-01T10:00:00.000Z');
    assert.equal(parseUtcDate('2026-12-01')!.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal(parseUtcDate('2026-12-01T10:00:00+01:00')!.toISOString(), '2026-12-01T09:00:00.000Z');
    assert.equal(parseUtcDate('garbage'), null);
  });

  it('binds PascalCase keys the way ASP.NET did', () => {
    assert.deepEqual(normaliseKeys({ TransactionPin: '1', Email: 'a' }), { transactionPin: '1', email: 'a' });
  });
});

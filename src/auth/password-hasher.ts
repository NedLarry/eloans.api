import { randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from 'node:crypto';

const scrypt = (password: string, salt: Buffer, keylen: number, options: ScryptOptions): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scryptCallback(password, salt, keylen, options, (error, key) => (error ? reject(error) : resolve(key))),
  );

const N = 2 ** 15;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;
const MAX_MEMORY = 64 * 1024 * 1024;

/**
 * Hashes passwords and transaction PINs: scrypt with a per-record salt, compared in constant
 * time. Plays the role ASP.NET Identity's PBKDF2 IPasswordHasher played, for both secrets.
 *
 * Stored as `scrypt$N$r$p$salt$hash` so the parameters can be raised later without
 * invalidating existing hashes.
 */
export class PasswordHasher {
  static async hash(secret: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await scrypt(secret.normalize('NFC'), salt, KEY_LENGTH, { N, r: R, p: P, maxmem: MAX_MEMORY });
    return ['scrypt', N, R, P, salt.toString('base64'), key.toString('base64')].join('$');
  }

  static async verify(stored: string | null | undefined, secret: string | null | undefined): Promise<boolean> {
    if (!stored || secret === null || secret === undefined || secret === '') return false;

    const [scheme, n, r, p, saltB64, keyB64] = stored.split('$');
    if (scheme !== 'scrypt' || !n || !r || !p || !saltB64 || !keyB64) return false;

    const expected = Buffer.from(keyB64, 'base64');
    const actual = await scrypt(secret.normalize('NFC'), Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: MAX_MEMORY,
    });

    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
}

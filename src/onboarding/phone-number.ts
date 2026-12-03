import { parsePhoneNumberFromString, type PhoneNumber } from 'libphonenumber-js/max';

/**
 * Assumed when a number arrives without a country code: users type the local form,
 * "08012345678", which must not become "+08012345678", a number in no country at all.
 */
const DEFAULT_REGION = 'NG';

const ensurePlusPrefix = (phoneNumber: string): string => {
  const trimmed = phoneNumber.trim();
  return trimmed.startsWith('+') ? trimmed : `+${trimmed}`;
};

/** Parses local ("08012345678") and international ("+234…", "234…") forms alike. */
function tryParse(phoneNumber: string | null | undefined): PhoneNumber | null {
  if (!phoneNumber || phoneNumber.trim() === '') return null;

  try {
    const trimmed = phoneNumber.trim();
    // A leading 0 is the national trunk prefix: the number is local and the region supplies
    // the country code. Anything else is treated as already international.
    const parsed = trimmed.startsWith('0')
      ? parsePhoneNumberFromString(trimmed, DEFAULT_REGION)
      : parsePhoneNumberFromString(ensurePlusPrefix(trimmed));
    return parsed ?? null;
  } catch {
    return null;
  }
}

export const PhoneNumbers = {
  /** A real, dialable number for its region. */
  isValid(phoneNumber: string | null | undefined): boolean {
    return tryParse(phoneNumber)?.isValid() ?? false;
  },

  /**
   * Normalises any accepted form to country code plus national number with no punctuation -
   * "2348012345678" - which is how numbers are stored. An unparseable number keeps its
   * digits rather than storing punctuation or losing the value; nothing at all gives null.
   */
  strip(phoneNumber: string | null | undefined): string | null {
    if (!phoneNumber || phoneNumber.trim() === '') return null;

    const parsed = tryParse(phoneNumber);
    if (parsed) return parsed.number.replace(/^\+/, '');

    const digits = phoneNumber.replace(/\D/g, '');
    return digits.length === 0 ? null : digits;
  },
};

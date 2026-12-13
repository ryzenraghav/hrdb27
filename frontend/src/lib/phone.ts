// Frontend copy of backend/src/lib/phone.ts (decision Q-7, defect D-1). Keep the two identical
// above the "Frontend only" line: test/contract.test.ts runs both on the same inputs and compares.
// The backend normalises again and decides; this copy only gives early, readable form errors.
/**
 * The canonical form is exactly 10 digits, the first not 0: an Indian mobile number, or an Indian
 * landline written as STD code (without the trunk 0) plus subscriber number. It is what the
 * database stores in contacts.phone (CHECK contacts_phone_canonical, migration 0008), so the
 * unique index contacts_unique_phone compares like with like.
 *
 * Rule (Q-7 option a, with the '+' refinement below):
 *   1. Only digits, spaces and + ( ) - . are allowed; anything else (letters, "ext", "/", ",") is
 *      refused, so extensions and lists of numbers never pass.
 *   2. A '+' may appear only once, as the first character (or right after an opening bracket,
 *      "(+91)"), and must be followed by the country code 91: "+91 98765 43210". Any other '+' number is foreign or ambiguous ("+98765 43210"
 *      would be Iran) and is refused.
 *   3. The digits are then reduced:
 *        12 digits starting 91   -> drop the 91       (91 98765 43210)
 *        11 digits starting 0    -> drop the 0        (098765 43210, 044 2345 6789)
 *        10 digits               -> kept
 *      With a '+', only the 12-digit form is accepted.
 *   4. The result must be 10 digits whose first digit is not 0. Everything else is refused:
 *      foreign numbers, short numbers, "0091 …" and "+91 0 …" (13 or 14 digits), and a 10-digit
 *      string starting with 0 (a trunk 0 with a 9-digit number cannot be a valid Indian number).
 */

export type PhoneResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: PhoneRefusal };

export type PhoneRefusal = 'empty' | 'characters' | 'plus' | 'length' | 'country' | 'leading_zero';

export const PHONE_MESSAGES: Readonly<Record<PhoneRefusal, string>> = {
  empty: 'Enter a phone number',
  characters: 'Use only digits, spaces and + ( ) - .',
  plus: "A '+' may only start the number, as +91",
  length: 'Enter a 10-digit Indian number, optionally with +91 or a leading 0',
  country: 'Only Indian numbers (+91) are accepted',
  leading_zero: 'After removing +91 or the leading 0, the number cannot start with 0',
};

/** The canonical form, as the database CHECK states it. */
export const CANONICAL_PHONE = /^[1-9][0-9]{9}$/;

/** Longest input accepted before any parsing (the column was varchar(30) before 0008). */
export const MAX_PHONE_INPUT = 30;

export function normalizeIndianPhone(input: string): PhoneResult {
  const raw = input.trim();
  if (raw === '') return { ok: false, reason: 'empty' };
  if (raw.length > MAX_PHONE_INPUT || !/^[+0-9 ().-]+$/.test(raw)) return { ok: false, reason: 'characters' };
  const at = raw.indexOf('+');
  const plus = at !== -1;
  // '+' only as the first character, or right after an opening bracket: "(+91) 98765 43210".
  if (plus && !(at === 0 || (at === 1 && raw[0] === '('))) return { ok: false, reason: 'plus' };
  if (plus && raw.indexOf('+', at + 1) !== -1) return { ok: false, reason: 'plus' };
  let digits = raw.replace(/[^0-9]/g, '');
  if (plus) {
    if (!digits.startsWith('91')) return { ok: false, reason: 'country' };
    if (digits.length !== 12) return { ok: false, reason: 'length' };
    digits = digits.slice(2);
  } else if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (digits.length !== 10) return { ok: false, reason: 'length' };
  if (digits.startsWith('0')) return { ok: false, reason: 'leading_zero' };
  return { ok: true, value: digits };
}

/**
 * Display form of a canonical number. Mobiles (first digit 6-9) as "+91 98765 43210"; anything
 * else (a landline, whose STD code length varies) as "+91 " and the 10 digits, since splitting
 * it would need the STD-code table. Non-canonical input is returned unchanged.
 */
export function formatIndianPhone(canonical: string): string {
  if (!CANONICAL_PHONE.test(canonical)) return canonical;
  return /^[6-9]/.test(canonical) ? `+91 ${canonical.slice(0, 5)} ${canonical.slice(5)}` : `+91 ${canonical}`;
}

// --- Frontend only -------------------------------------------------------------------------------

/** A tel: link for a canonical number (with +91, so it dials from any phone); else the text as given. */
export function telHref(phone: string): string {
  return CANONICAL_PHONE.test(phone) ? `tel:+91${phone}` : `tel:${phone.replace(/[^0-9+]/g, '')}`
}

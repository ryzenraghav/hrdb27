import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Session tokens.
 *
 *  - token: 32 bytes from the OS CSPRNG, base64url (43 characters). It exists only in the
 *    HttpOnly cookie and in memory for the duration of one request. Never stored, never logged,
 *    never put in a response body.
 *  - token hash: SHA-256 of the token's text. This is all PostgreSQL ever receives or stores
 *    (hrdb_auth.sessions.token_hash, CHECK octet_length = 32). With 256 bits of entropy a plain,
 *    unsalted SHA-256 is sufficient; slow hashes are for guessable secrets such as passwords.
 *  - CSRF token: HMAC-SHA256 keyed with the session token. It is bound to the session, cannot be
 *    computed without the (HttpOnly, unreadable to scripts) session token, and needs no storage.
 *    The browser receives it in the sign-in and session responses and sends it back in the
 *    X-CSRF-Token header on state-changing requests.
 */

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CSRF_CONTEXT = 'hrdb-csrf-v1';

export function generateSessionToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

/** True only for strings shaped exactly like a token we issue (cheap check before hashing). */
export function isWellFormedSessionToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

export function hashSessionToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export function csrfTokenFor(sessionToken: string): string {
  return createHmac('sha256', sessionToken).update(CSRF_CONTEXT).digest('base64url');
}

/** Constant-time comparison of a presented CSRF token with the one derived from the session. */
export function isValidCsrfToken(sessionToken: string, presented: unknown): boolean {
  if (typeof presented !== 'string' || presented.length === 0 || presented.length > 128) return false;
  const expected = Buffer.from(csrfTokenFor(sessionToken), 'utf8');
  const given = Buffer.from(presented, 'utf8');
  return expected.length === given.length && timingSafeEqual(expected, given);
}

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  csrfTokenFor,
  generateSessionToken,
  hashSessionToken,
  isValidCsrfToken,
  isWellFormedSessionToken,
} from '../../src/auth/sessionToken.js';

describe('session tokens', () => {
  it('are 256-bit random, base64url, and never repeat', () => {
    const tokens = new Set(Array.from({ length: 2000 }, generateSessionToken));
    expect(tokens.size).toBe(2000);
    for (const t of tokens) {
      expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(t, 'base64url')).toHaveLength(32);
      expect(isWellFormedSessionToken(t)).toBe(true);
    }
  });

  it('rejects anything not shaped like an issued token', () => {
    for (const bad of [undefined, null, 42, '', 'abc', `${generateSessionToken()}x`, 'a'.repeat(42) + '=', '../'.repeat(15)]) {
      expect(isWellFormedSessionToken(bad)).toBe(false);
    }
  });

  it('hashes to the 32-byte SHA-256 the database stores', () => {
    const t = generateSessionToken();
    const h = hashSessionToken(t);
    expect(h).toHaveLength(32);
    expect(h.equals(createHash('sha256').update(t).digest())).toBe(true);
    expect(h.toString('utf8')).not.toContain(t);
  });
});

describe('CSRF tokens', () => {
  it('are bound to their session and differ from the session token', () => {
    const a = generateSessionToken();
    const b = generateSessionToken();
    expect(csrfTokenFor(a)).not.toBe(a);
    expect(csrfTokenFor(a)).not.toBe(csrfTokenFor(b));
    expect(csrfTokenFor(a)).toBe(csrfTokenFor(a));
    expect(isValidCsrfToken(a, csrfTokenFor(a))).toBe(true);
    expect(isValidCsrfToken(a, csrfTokenFor(b))).toBe(false);
  });

  it('reject missing, empty, oversized, truncated and non-string values', () => {
    const t = generateSessionToken();
    const good = csrfTokenFor(t);
    for (const bad of [undefined, '', 'x'.repeat(500), good.slice(0, -1), `${good}A`, [good], t]) {
      expect(isValidCsrfToken(t, bad)).toBe(false);
    }
  });
});

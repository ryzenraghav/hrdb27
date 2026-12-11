import { describe, expect, it } from 'vitest';
import { GoogleIdTokenVerifier, GoogleTokenError, isAllowedEmail, type GoogleTokenFailure } from '../../src/auth/google.js';
import { attackerKey, signIdToken, TEST_CLIENT_ID, testCerts, testVerifier } from '../helpers/googleTokens.js';

const now = () => Math.floor(Date.now() / 1000);

async function reason(token: string, verifier = testVerifier()): Promise<GoogleTokenFailure | 'accepted'> {
  try {
    await verifier.verify(token);
    return 'accepted';
  } catch (err) {
    expect(err).toBeInstanceOf(GoogleTokenError);
    const e = err as GoogleTokenError;
    // The error never carries the token or its claims (the library's own messages do).
    const payloadSegment = token.split('.')[1] ?? '';
    if (payloadSegment.length >= 20) expect(e.message).not.toContain(payloadSegment.slice(0, 20));
    expect(e.message).not.toContain('@');
    return e.reason;
  }
}

describe('GoogleIdTokenVerifier: accepted tokens', () => {
  it('returns sub and lower-cased email for a valid SVCE token', async () => {
    const id = await testVerifier().verify(signIdToken({ sub: '1234567890', email: 'Member.One@SVCE.ac.in' }));
    expect(id).toEqual({ sub: '1234567890', email: 'member.one@svce.ac.in' });
  });

  it('accepts both Google issuer spellings', async () => {
    expect(await reason(signIdToken({ iss: 'accounts.google.com' }))).toBe('accepted');
    expect(await reason(signIdToken({ iss: 'https://accounts.google.com' }))).toBe('accepted');
  });

  it('returns only sub and email (no other claim leaks through)', async () => {
    const id = await testVerifier().verify(signIdToken({ name: 'X', picture: 'https://example/p.png' }));
    expect(Object.keys(id).sort()).toEqual(['email', 'sub']);
  });
});

describe('GoogleIdTokenVerifier: signature and structure', () => {
  it.each([
    ['not a JWT', 'hello'],
    ['two segments', 'a.b'],
    ['four segments', 'a.b.c.d'],
    ['non-base64url characters', 'a+b.c/d.e='],
    ['empty string', ''],
    ['oversized', `${'a'.repeat(3000)}.${'b'.repeat(3000)}.c`],
    ['header is not JSON', `${Buffer.from('nope').toString('base64url')}.e30.sig`],
  ])('malformed: %s', async (_label, token) => {
    expect(await reason(token)).toBe('malformed');
  });

  it('rejects alg "none" and HS256 before any key lookup', async () => {
    const none = signIdToken({}, { alg: 'none' }).split('.').slice(0, 2).join('.') + '.';
    expect(await reason(none)).toBe('malformed');
    expect(await reason(signIdToken({}, { alg: 'HS256' }))).toBe('malformed');
  });

  it('rejects a token signed with a key Google did not publish', async () => {
    expect(await reason(signIdToken({}, { key: attackerKey.privateKey }))).toBe('invalid_signature');
  });

  it('rejects an unknown key id', async () => {
    expect(await reason(signIdToken({}, { kid: 'other-key' }))).toBe('invalid_signature');
  });

  it('rejects a token whose payload was altered after signing', async () => {
    const [h, , s] = signIdToken().split('.');
    const forged = Buffer.from(JSON.stringify({
      iss: 'https://accounts.google.com', aud: TEST_CLIENT_ID, sub: 'attacker', email: 'admin@svce.ac.in',
      email_verified: true, hd: 'svce.ac.in', iat: now(), exp: now() + 600,
    })).toString('base64url');
    expect(await reason(`${h}.${forged}.${s}`)).toBe('invalid_signature');
  });

  it('reports keys_unavailable when Google keys cannot be fetched', async () => {
    const v = new GoogleIdTokenVerifier({ clientId: TEST_CLIENT_ID, certsProvider: async () => { throw new Error('network'); } });
    expect(await reason(signIdToken(), v)).toBe('keys_unavailable');
  });
});

describe('GoogleIdTokenVerifier: issuer, audience and time', () => {
  it.each([['https://evil.example.com'], ['accounts.google.com.evil.com'], ['googleapis.com'], [undefined]])(
    'rejects issuer %s',
    async (iss) => {
      expect(await reason(signIdToken(iss === undefined ? {} : { iss }, iss === undefined ? { omit: ['iss'] } : {}))).toBe('invalid_issuer');
    },
  );

  it('rejects another client ID as audience (token minted for a different app)', async () => {
    expect(await reason(signIdToken({ aud: '999999999999-other.apps.googleusercontent.com' }))).toBe('invalid_audience');
    expect(await reason(signIdToken({ aud: [TEST_CLIENT_ID, 'x'] }))).toBe('invalid_audience');
  });

  it('rejects an expired token (beyond the 60 s tolerance)', async () => {
    expect(await reason(signIdToken({ iat: now() - 7200, exp: now() - 61 }))).toBe('expired');
    expect(await reason(signIdToken({ iat: now() - 7200, exp: now() - 3600 }))).toBe('expired');
  });

  it('accepts a token within 60 s of expiry tolerance', async () => {
    expect(await reason(signIdToken({ iat: now() - 3600, exp: now() - 30 }))).toBe('accepted');
  });

  it('rejects a token issued in the future', async () => {
    expect(await reason(signIdToken({ iat: now() + 120, exp: now() + 3600 }))).toBe('not_yet_valid');
  });

  it('rejects tokens without iat/exp or with an implausibly long lifetime', async () => {
    expect(await reason(signIdToken({}, { omit: ['exp'] }))).toBe('invalid_claims');
    expect(await reason(signIdToken({}, { omit: ['iat'] }))).toBe('invalid_claims');
    expect(await reason(signIdToken({ exp: now() + 30 * 24 * 3600 }))).toBe('invalid_claims');
    expect(await reason(signIdToken({ exp: 'soon' }))).toBe('invalid_claims');
  });
});

describe('GoogleIdTokenVerifier: identity claims', () => {
  it('requires email_verified to be the boolean true', async () => {
    expect(await reason(signIdToken({ email_verified: false }))).toBe('email_not_verified');
    expect(await reason(signIdToken({ email_verified: 'true' }))).toBe('email_not_verified');
    expect(await reason(signIdToken({}, { omit: ['email_verified'] }))).toBe('email_not_verified');
  });

  it.each([
    'someone@gmail.com',
    'someone@svce.ac.in.evil.com',
    'someone@mail.svce.ac.in',
    'someone@svce-ac.in',
    'someone@svce.ac.in@gmail.com',
    '@svce.ac.in',
    'svce.ac.in',
  ])('rejects email %s', async (email) => {
    expect(await reason(signIdToken({ email }))).toBe('wrong_domain');
  });

  it('requires the SVCE Workspace hosted domain (hd), not just an svce.ac.in address', async () => {
    expect(await reason(signIdToken({}, { omit: ['hd'] }))).toBe('wrong_domain');
    expect(await reason(signIdToken({ hd: 'gmail.com' }))).toBe('wrong_domain');
    expect(await reason(signIdToken({ hd: 'SVCE.AC.IN' }))).toBe('wrong_domain');
  });

  it('requires a well-formed sub (the stable identity)', async () => {
    expect(await reason(signIdToken({}, { omit: ['sub'] }))).toBe('invalid_claims');
    expect(await reason(signIdToken({ sub: '' }))).toBe('invalid_claims');
    expect(await reason(signIdToken({ sub: 'has space' }))).toBe('invalid_claims');
    expect(await reason(signIdToken({ sub: 12345 }))).toBe('invalid_claims');
    expect(await reason(signIdToken({ sub: 'x'.repeat(256) }))).toBe('invalid_claims');
  });

  it('isAllowedEmail', () => {
    expect(isAllowedEmail('a.b@svce.ac.in')).toBe(true);
    expect(isAllowedEmail('A.B@SVCE.AC.IN')).toBe(true);
    expect(isAllowedEmail('a b@svce.ac.in')).toBe(false);
    expect(isAllowedEmail(`${'a'.repeat(250)}@svce.ac.in`)).toBe(false);
    expect(isAllowedEmail(null)).toBe(false);
  });

  it('constructor refuses an empty client ID', () => {
    expect(() => new GoogleIdTokenVerifier({ clientId: '', certsProvider: testCerts })).toThrow();
  });
});

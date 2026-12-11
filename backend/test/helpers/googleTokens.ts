import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { GoogleIdTokenVerifier } from '../../src/auth/google.js';

/**
 * Test-only Google ID tokens: real RS256 JWTs signed with keys generated for the test run, so
 * the production verifier (signature, issuer, audience, expiry, claims) runs unchanged. Only the
 * key source differs: the verifier is given these public keys instead of fetching Google's.
 */

export const TEST_CLIENT_ID = '123456789012-testclientid0123456789abcdef.apps.googleusercontent.com';
export const TEST_KID = 'test-key-1';

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}

export const googleKey = keyPair();
/** A key Google never published: tokens signed with it must fail signature checks. */
export const attackerKey = keyPair();

export const testCerts = async (): Promise<Record<string, string>> => ({ [TEST_KID]: googleKey.publicPem });

export function testVerifier(): GoogleIdTokenVerifier {
  return new GoogleIdTokenVerifier({ clientId: TEST_CLIENT_ID, certsProvider: testCerts });
}

export interface IdTokenClaims {
  iss?: unknown;
  aud?: unknown;
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  hd?: unknown;
  iat?: unknown;
  exp?: unknown;
  [extra: string]: unknown;
}

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function signIdToken(
  claims: IdTokenClaims = {},
  options: { key?: KeyObject; kid?: string; alg?: string; omit?: string[] } = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: 'https://accounts.google.com',
    aud: TEST_CLIENT_ID,
    azp: TEST_CLIENT_ID,
    sub: '110000000000000000001',
    email: 'member.one@svce.ac.in',
    email_verified: true,
    hd: 'svce.ac.in',
    iat: now - 10,
    exp: now + 3600,
    ...claims,
  };
  for (const k of options.omit ?? []) delete payload[k];
  const header = { alg: options.alg ?? 'RS256', kid: options.kid ?? TEST_KID, typ: 'JWT' };
  const signingInput = `${b64(header)}.${b64(payload)}`;
  const signature = createSign('RSA-SHA256').update(signingInput).sign(options.key ?? googleKey.privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

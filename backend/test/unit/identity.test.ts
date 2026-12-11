import { describe, expect, it } from 'vitest';
import { InvalidUserIdError, isValidUserId, toTrustedUserId } from '../../src/auth/identity.js';
import { IdentityAlreadySetError, setRequestIdentity } from '../../src/auth/requestContext.js';
import type { FastifyRequest } from 'fastify';

describe('toTrustedUserId', () => {
  it('accepts a canonical UUID and normalises it to lower case', () => {
    expect(toTrustedUserId('AAAAAAAA-0000-4000-8000-0000000000AB')).toBe('aaaaaaaa-0000-4000-8000-0000000000ab');
  });

  it.each([
    ['empty string', ''],
    ['not a uuid', 'not-a-uuid'],
    ['missing hyphens', 'aaaaaaaa00004000800000000000000a'],
    ['braces', '{aaaaaaaa-0000-4000-8000-00000000000a}'],
    ['urn prefix', 'urn:uuid:aaaaaaaa-0000-4000-8000-00000000000a'],
    ['surrounding space', ' aaaaaaaa-0000-4000-8000-00000000000a'],
    ['trailing newline', 'aaaaaaaa-0000-4000-8000-00000000000a\n'],
    ['non-hex character', 'gaaaaaaa-0000-4000-8000-00000000000a'],
    ['SQL text', "x'; RESET app.user_id; --"],
    ['nil uuid', '00000000-0000-0000-0000-000000000000'],
    ['max uuid', 'ffffffff-ffff-ffff-ffff-ffffffffffff'],
    ['number', 42],
    ['null', null],
    ['undefined', undefined],
    ['object', { id: 'aaaaaaaa-0000-4000-8000-00000000000a' }],
  ])('rejects %s', (_label, value) => {
    expect(isValidUserId(value)).toBe(false);
    expect(() => toTrustedUserId(value)).toThrow(InvalidUserIdError);
  });

  it('does not echo the rejected value', () => {
    expect(() => toTrustedUserId('secret-looking-value')).toThrow(/^User id is not a valid UUID$/);
  });
});

describe('setRequestIdentity', () => {
  const fakeRequest = () => ({ auth: null }) as unknown as FastifyRequest;

  it('sets a frozen, normalised identity', () => {
    const req = fakeRequest();
    setRequestIdentity(req, 'AAAAAAAA-0000-4000-8000-0000000000AB' as never);
    expect(req.auth).toEqual({ userId: 'aaaaaaaa-0000-4000-8000-0000000000ab' });
    expect(Object.isFrozen(req.auth)).toBe(true);
  });

  it('can only be set once per request', () => {
    const req = fakeRequest();
    setRequestIdentity(req, toTrustedUserId('aaaaaaaa-0000-4000-8000-00000000000a'));
    expect(() => setRequestIdentity(req, toTrustedUserId('aaaaaaaa-0000-4000-8000-00000000000b'))).toThrow(
      IdentityAlreadySetError,
    );
    expect(req.auth?.userId).toBe('aaaaaaaa-0000-4000-8000-00000000000a');
  });

  it('re-validates at run time even if the compile-time brand is bypassed', () => {
    expect(() => setRequestIdentity(fakeRequest(), 'not-a-uuid' as never)).toThrow(InvalidUserIdError);
  });
});

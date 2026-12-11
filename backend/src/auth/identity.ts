/**
 * The authenticated HRDB user's id, as established by the backend's own authentication (B3:
 * the server-side session). It is a branded string: TypeScript will not let a plain string (for
 * example a value read from a request body, query string or header) be passed where a
 * TrustedUserId is required. The brand is compile-time only, so the value is also re-validated
 * at run time wherever it is used to set the database identity.
 */
declare const trustedUserIdBrand: unique symbol;
export type TrustedUserId = string & { readonly [trustedUserIdBrand]: true };

/** Canonical 8-4-4-4-12 hexadecimal form only (no braces, no URN prefix, no missing hyphens). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const MAX_UUID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

export class InvalidUserIdError extends Error {
  constructor() {
    // The rejected value is deliberately not included.
    super('User id is not a valid UUID');
    this.name = 'InvalidUserIdError';
  }
}

export function isValidUserId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 36) return false;
  const v = value.toLowerCase();
  return UUID_RE.test(v) && v !== NIL_UUID && v !== MAX_UUID;
}

/**
 * Validates and normalises (lower-case) a user id from a trusted server-side source.
 * Only the authentication layer should call this; never call it on request input.
 */
export function toTrustedUserId(value: unknown): TrustedUserId {
  if (!isValidUserId(value)) throw new InvalidUserIdError();
  return value.toLowerCase() as TrustedUserId;
}

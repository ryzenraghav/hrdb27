import { OAuth2Client } from 'google-auth-library';

/**
 * Google ID token verification (Sign in with Google / Google Identity Services).
 *
 * The browser obtains an ID token (the "credential") from Google and posts it to
 * POST /auth/google. Nothing in it is trusted until all of these hold:
 *   1. structure: three base64url segments, header alg RS256 with a key id;
 *   2. signature: valid under one of Google's current public keys (fetched from Google, cached);
 *   3. issuer: accounts.google.com or https://accounts.google.com (explicit list; the library's
 *      default list would also accept another issuer);
 *   4. audience: exactly our OAuth client ID;
 *   5. time: not expired (60 s clock tolerance, stricter than the library's 300 s), not issued
 *      in the future, and not valid for implausibly long;
 *   6. email_verified === true (the boolean, not a string);
 *   7. email: exactly one "@", domain exactly svce.ac.in (no subdomains or look-alikes);
 *   8. hd (hosted domain) === svce.ac.in: the account is managed by the SVCE Google Workspace,
 *      not a personal Google account that merely lists an svce.ac.in address;
 *   9. sub: present, 1-255 printable ASCII characters. This is the stable identity.
 *
 * Failures become a fixed reason code. The library's error messages include the full token and
 * its claims, so they are never logged or returned.
 */

export const ALLOWED_DOMAIN = 'svce.ac.in';
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
const CLOCK_TOLERANCE_SECONDS = 60;
const MAX_TOKEN_LIFETIME_SECONDS = 2 * 60 * 60;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const SUB_SHAPE = /^[!-~]{1,255}$/;

export interface VerifiedGoogleIdentity {
  /** Google's stable, never-reused account identifier. */
  sub: string;
  /** Lower-cased email, guaranteed to end in @svce.ac.in. */
  email: string;
}

export type GoogleTokenFailure =
  | 'malformed'          // not a JWT, wrong algorithm, or unparsable
  | 'invalid_signature'  // unknown key or bad signature
  | 'invalid_issuer'
  | 'invalid_audience'
  | 'expired'
  | 'not_yet_valid'
  | 'invalid_claims'     // missing or malformed sub/email/iat/exp
  | 'email_not_verified'
  | 'wrong_domain'
  | 'keys_unavailable';  // Google's keys could not be fetched

export class GoogleTokenError extends Error {
  readonly reason: GoogleTokenFailure;
  constructor(reason: GoogleTokenFailure) {
    super(`Google ID token rejected: ${reason}`);
    this.name = 'GoogleTokenError';
    this.reason = reason;
  }
}

export interface GoogleVerifier {
  verify(idToken: string): Promise<VerifiedGoogleIdentity>;
}

/** Source of Google's signing keys: { keyId: PEM }. */
export type CertsProvider = () => Promise<Record<string, string>>;

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

/** Maps the library's (token-bearing) error messages to a reason code. */
function classifyLibraryError(message: string): GoogleTokenFailure {
  if (message.startsWith('No pem found') || message.startsWith('Invalid token signature')) return 'invalid_signature';
  if (message.startsWith('Token used too late')) return 'expired';
  if (message.startsWith('Token used too early')) return 'not_yet_valid';
  if (message.startsWith('Expiration time too far')) return 'invalid_claims';
  if (message.startsWith('Invalid issuer')) return 'invalid_issuer';
  if (message.startsWith('Wrong recipient')) return 'invalid_audience';
  if (message.startsWith('No issue time') || message.startsWith('No expiration time') || message.includes('invalid format')) {
    return 'invalid_claims';
  }
  return 'malformed';
}

export function isAllowedEmail(email: unknown): email is string {
  if (typeof email !== 'string' || email.length > 255) return false;
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  return local.length > 0 && !/\s/.test(local) && domain.toLowerCase() === ALLOWED_DOMAIN;
}

export class GoogleIdTokenVerifier implements GoogleVerifier {
  private readonly client: OAuth2Client;
  private readonly clientId: string;
  private readonly certs: CertsProvider;
  private readonly now: () => number;

  constructor(options: { clientId: string; certsProvider?: CertsProvider; now?: () => number }) {
    if (options.clientId === '') throw new Error('Google client ID is required');
    this.clientId = options.clientId;
    this.client = new OAuth2Client({ clientId: options.clientId });
    this.certs = options.certsProvider ?? (async () => (await this.client.getFederatedSignonCertsAsync()).certs as Record<string, string>);
    this.now = options.now ?? (() => Date.now() / 1000);
  }

  async verify(idToken: string): Promise<VerifiedGoogleIdentity> {
    // 1. Structure and algorithm, before any network or crypto work.
    if (typeof idToken !== 'string' || idToken.length > 4096 || !JWT_SHAPE.test(idToken)) {
      throw new GoogleTokenError('malformed');
    }
    let header: { alg?: unknown; kid?: unknown };
    try {
      header = decodeSegment(idToken.split('.')[0]!) as typeof header;
    } catch {
      throw new GoogleTokenError('malformed');
    }
    if (header === null || typeof header !== 'object' || header.alg !== 'RS256' || typeof header.kid !== 'string') {
      throw new GoogleTokenError('malformed');
    }

    // 2-5. Signature, issuer, audience and time, by the official library.
    let certs: Record<string, string>;
    try {
      certs = await this.certs();
    } catch {
      throw new GoogleTokenError('keys_unavailable');
    }
    let payload: Record<string, unknown>;
    try {
      const ticket = await this.client.verifySignedJwtWithCertsAsync(
        idToken,
        certs,
        this.clientId,
        GOOGLE_ISSUERS,
        MAX_TOKEN_LIFETIME_SECONDS,
      );
      payload = (ticket.getPayload() ?? {}) as Record<string, unknown>;
    } catch (err) {
      throw new GoogleTokenError(classifyLibraryError(err instanceof Error ? err.message : ''));
    }

    // 5 (stricter). The library tolerates 300 s of clock skew; allow 60 s.
    const now = this.now();
    const exp = typeof payload.exp === 'number' ? payload.exp : NaN;
    const iat = typeof payload.iat === 'number' ? payload.iat : NaN;
    if (!Number.isFinite(exp) || !Number.isFinite(iat)) throw new GoogleTokenError('invalid_claims');
    if (now > exp + CLOCK_TOLERANCE_SECONDS) throw new GoogleTokenError('expired');
    if (iat > now + CLOCK_TOLERANCE_SECONDS) throw new GoogleTokenError('not_yet_valid');
    // Defence in depth: re-check the claims the library already checked.
    if (payload.aud !== this.clientId) throw new GoogleTokenError('invalid_audience');
    if (typeof payload.iss !== 'string' || !GOOGLE_ISSUERS.includes(payload.iss)) throw new GoogleTokenError('invalid_issuer');

    // 6-9. Identity claims.
    if (typeof payload.sub !== 'string' || !SUB_SHAPE.test(payload.sub)) throw new GoogleTokenError('invalid_claims');
    if (payload.email_verified !== true) throw new GoogleTokenError('email_not_verified');
    if (!isAllowedEmail(payload.email)) throw new GoogleTokenError('wrong_domain');
    if (payload.hd !== ALLOWED_DOMAIN) throw new GoogleTokenError('wrong_domain');

    return { sub: payload.sub, email: payload.email.toLowerCase() };
  }
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import type { AuthConfig } from '../config/env.js';
import { toTrustedUserId } from '../auth/identity.js';
import { setRequestIdentity } from '../auth/requestContext.js';
import { hashSessionToken, isValidCsrfToken, isWellFormedSessionToken } from '../auth/sessionToken.js';
import type { SessionStore } from '../auth/sessionStore.js';
import { HttpError, UnauthenticatedError } from '../lib/httpErrors.js';

export interface RequestSession {
  readonly id: string;
  readonly expiresAt: Date;
}

declare module 'fastify' {
  interface FastifyInstance {
    sessionStore: SessionStore;
    /** Route guard: 401 unless the request carries a valid session; CSRF-checked on unsafe methods. */
    requireAuth(request: FastifyRequest, reply: FastifyReply): Promise<void>;
    /** Like requireAuth, but an absent or invalid session is not an error (used by logout). */
    optionalAuth(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  }
  interface FastifyRequest {
    session: RequestSession | null;
  }
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * The raw session token of the current request, kept OFF the request object (so no serializer,
 * log line or response can include it by accident) and dropped with the request.
 */
const requestTokens = new WeakMap<FastifyRequest, string>();

export function sessionTokenOf(request: FastifyRequest): string | undefined {
  return requestTokens.get(request);
}

/** SHA-256 of the request's session token (what the database knows the session by), or undefined. */
export function sessionTokenHashOf(request: FastifyRequest): Buffer | undefined {
  const token = requestTokens.get(request);
  return token === undefined ? undefined : hashSessionToken(token);
}

export class ForbiddenOriginError extends HttpError {
  constructor() {
    super(403, 'origin_not_allowed', 'Request origin is not allowed');
  }
}

export class CsrfError extends HttpError {
  constructor() {
    super(403, 'csrf_failed', 'Missing or invalid CSRF token');
  }
}

export function cookieOptions(auth: AuthConfig) {
  return { path: '/', httpOnly: true, secure: auth.cookieSecure, sameSite: 'strict' as const };
}

export function setSessionCookie(reply: FastifyReply, auth: AuthConfig, token: string, expiresAt: Date): void {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  reply.setCookie(auth.cookieName, token, { ...cookieOptions(auth), maxAge, expires: expiresAt });
}

export function clearSessionCookie(reply: FastifyReply, auth: AuthConfig): void {
  reply.clearCookie(auth.cookieName, cookieOptions(auth));
}

/**
 * Authentication plumbing on the root instance:
 *  - cookie parsing (cookies are not signed: the token is random and verified server-side);
 *  - origin check on every state-changing request (POST/PUT/PATCH/DELETE): the Origin header
 *    must be present and in ALLOWED_ORIGINS. With SameSite=Strict cookies this stops cross-site
 *    requests, including login CSRF on POST /auth/google;
 *  - requireAuth / optionalAuth guards: resolve the session cookie through
 *    hrdb_auth.resolve_session (validity, expiry, idle timeout, active user - on every request),
 *    set request.auth via setRequestIdentity (the ONLY source of the database identity), and on
 *    unsafe methods require the X-CSRF-Token header derived from the session.
 */
export async function registerAuth(
  app: FastifyInstance,
  opts: { auth: AuthConfig; store: SessionStore },
): Promise<void> {
  const { auth, store } = opts;
  const allowedOrigins = new Set(auth.allowedOrigins);

  await app.register(cookie, { hook: 'onRequest' });
  app.decorate('sessionStore', store);
  app.decorateRequest('session', null);

  app.addHook('onRequest', async (request) => {
    if (!UNSAFE_METHODS.has(request.method)) return;
    const origin = request.headers.origin;
    if (typeof origin !== 'string' || !allowedOrigins.has(origin)) throw new ForbiddenOriginError();
  });

  async function resolveSession(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (request.session !== null) return true;
    const presented = request.cookies[auth.cookieName];
    if (presented === undefined) return false;
    if (!isWellFormedSessionToken(presented)) {
      clearSessionCookie(reply, auth);
      return false;
    }
    const resolved = await store.resolve(hashSessionToken(presented));
    if (resolved === null) {
      // Expired, revoked, unknown, or the user is inactive: drop the cookie.
      clearSessionCookie(reply, auth);
      return false;
    }
    requestTokens.set(request, presented);
    setRequestIdentity(request, toTrustedUserId(resolved.userId));
    request.session = Object.freeze({ id: resolved.sessionId, expiresAt: resolved.expiresAt });
    return true;
  }

  function checkCsrf(request: FastifyRequest): void {
    if (!UNSAFE_METHODS.has(request.method)) return;
    const token = requestTokens.get(request);
    if (token === undefined || !isValidCsrfToken(token, request.headers['x-csrf-token'])) throw new CsrfError();
  }

  app.decorate('requireAuth', async (request: FastifyRequest, reply: FastifyReply) => {
    if (!(await resolveSession(request, reply))) throw new UnauthenticatedError();
    checkCsrf(request);
  });

  app.decorate('optionalAuth', async (request: FastifyRequest, reply: FastifyReply) => {
    if (await resolveSession(request, reply)) checkCsrf(request);
  });
}

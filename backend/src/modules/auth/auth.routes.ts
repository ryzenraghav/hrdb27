import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AuthConfig } from '../../config/env.js';
import { GoogleTokenError, type GoogleVerifier } from '../../auth/google.js';
import { toTrustedUserId } from '../../auth/identity.js';
import type { SessionStore } from '../../auth/sessionStore.js';
import {
  csrfTokenFor,
  generateSessionToken,
  hashSessionToken,
  isWellFormedSessionToken,
} from '../../auth/sessionToken.js';
import { HttpError, UnauthenticatedError } from '../../lib/httpErrors.js';
import { clearSessionCookie, sessionTokenOf, setSessionCookie } from '../../plugins/auth.js';
import type { ProfileLoader, UserProfile } from './profile.js';

export interface AuthRoutesOptions {
  auth: AuthConfig;
  store: SessionStore;
  /** null when GOOGLE_CLIENT_ID is not configured: sign-in answers 503. */
  verifier: GoogleVerifier | null;
  loadProfile: ProfileLoader;
}

const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

const UserBody = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string(),
  role: z.enum(['member', 'ed', 'admin']),
  teamId: z.string().nullable(),
});

const SessionBody = z.object({
  user: UserBody,
  session: z.object({ expiresAt: z.string() }),
  /** Send back in the X-CSRF-Token header on every POST/PUT/PATCH/DELETE. Not the session token. */
  csrfToken: z.string(),
});

const GoogleSignInBody = z.object({
  /** The ID token ("credential") returned to the browser by Google Identity Services. */
  credential: z.string().min(1).max(4096),
});

/** Sign-in refusals. Each tells the user only about their own Google account. */
const REFUSALS = {
  not_registered: [403, 'not_registered', 'This Google account is not registered in HRDB. Ask the administrator to add you.'],
  inactive: [403, 'account_inactive', 'This HRDB account is inactive.'],
  identity_conflict: [403, 'account_link_conflict', 'This HRDB account is linked to a different Google account. Contact the administrator.'],
  email_mismatch: [403, 'account_link_conflict', 'This Google account is linked to an HRDB account with a different email. Contact the administrator.'],
  ambiguous_email: [403, 'account_link_conflict', 'More than one HRDB account has this email. Contact the administrator.'],
} as const;

function googleFailure(err: GoogleTokenError): HttpError {
  switch (err.reason) {
    case 'email_not_verified':
      return new HttpError(403, 'email_not_verified', 'The Google account email is not verified.');
    case 'wrong_domain':
      return new HttpError(403, 'domain_not_allowed', 'Sign in with your @svce.ac.in Google account.');
    case 'keys_unavailable':
      return new HttpError(503, 'google_unavailable', 'Google sign-in is temporarily unavailable. Try again.');
    default:
      return new HttpError(401, 'invalid_google_token', 'The Google sign-in token is invalid or expired.');
  }
}

function toUserBody(p: UserProfile) {
  return { id: p.id, name: p.name, email: p.email, role: p.role, teamId: p.teamId };
}

export const authRoutes: FastifyPluginAsync<AuthRoutesOptions> = async (root, opts) => {
  const app = root.withTypeProvider<ZodTypeProvider>();
  const { auth, store, verifier, loadProfile } = opts;

  async function sessionResponse(userId: string, token: string, expiresAt: Date) {
    const profile = await loadProfile(toTrustedUserId(userId), hashSessionToken(token));
    if (profile === null) return null;
    return { user: toUserBody(profile), session: { expiresAt: expiresAt.toISOString() }, csrfToken: csrfTokenFor(token) };
  }

  app.post(
    '/auth/google',
    {
      schema: {
        tags: ['auth'],
        summary: 'Sign in with a Google ID token',
        description:
          'Verifies the Google ID token, signs in the pre-registered HRDB user and sets the HttpOnly session cookie. ' +
          'Requires an allowed Origin header.',
        body: GoogleSignInBody,
        response: { 200: SessionBody, 401: ErrorBody, 403: ErrorBody, 503: ErrorBody },
      },
    },
    async (request, reply) => {
      if (verifier === null) throw new HttpError(503, 'auth_not_configured', 'Google sign-in is not configured.');

      let identity;
      try {
        identity = await verifier.verify(request.body.credential);
      } catch (err) {
        if (err instanceof GoogleTokenError) {
          request.log.info({ reason: err.reason }, 'google sign-in rejected');
          throw googleFailure(err);
        }
        throw err;
      }

      // A browser that already holds a session gets a fresh one: end the old session first.
      const previous = request.cookies[auth.cookieName];
      if (isWellFormedSessionToken(previous)) await store.revoke(hashSessionToken(previous));

      const token = generateSessionToken();
      const result = await store.login({
        googleSub: identity.sub,
        email: identity.email,
        tokenHash: hashSessionToken(token),
        lifetimeMinutes: auth.sessionTtlMinutes,
        idleMinutes: auth.sessionIdleMinutes,
        userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'].slice(0, 512) : null,
        ip: request.ip,
      });

      if (result.outcome !== 'ok') {
        request.log.info({ outcome: result.outcome }, 'google sign-in refused');
        // Q-35 (Stage 7): the refusal is recorded in the audit log with the attempted email. A
        // failure to record it is logged and does not change the response.
        await (store.recordSignInDenied?.(identity.email, result.outcome) ?? Promise.resolve()).catch((err: { code?: string }) => {
          request.log.warn({ dbError: { code: err.code } }, 'could not record the refused sign-in');
        });
        clearSessionCookie(reply, auth);
        const [status, code, message] = REFUSALS[result.outcome];
        throw new HttpError(status, code, message);
      }

      const body = await sessionResponse(result.userId, token, result.expiresAt);
      if (body === null) {
        await store.revoke(hashSessionToken(token));
        throw new HttpError(403, 'account_inactive', REFUSALS.inactive[2]);
      }
      setSessionCookie(reply, auth, token, result.expiresAt);
      request.log.info({ userId: result.userId, sessionId: result.sessionId }, 'signed in');
      return body;
    },
  );

  app.get(
    '/auth/session',
    {
      preHandler: app.requireAuth,
      schema: {
        tags: ['auth'],
        summary: 'The signed-in user, session expiry and CSRF token',
        response: { 200: SessionBody, 401: ErrorBody },
      },
    },
    async (request, reply) => {
      const token = sessionTokenOf(request);
      const session = request.session;
      if (token === undefined || session === null || request.auth === null) throw new UnauthenticatedError();
      const body = await sessionResponse(request.auth.userId, token, session.expiresAt);
      if (body === null) {
        clearSessionCookie(reply, auth);
        throw new UnauthenticatedError();
      }
      return body;
    },
  );

  app.post(
    '/auth/logout',
    {
      preHandler: app.optionalAuth,
      schema: {
        tags: ['auth'],
        summary: 'Sign out this browser',
        description: 'Revokes the current session (X-CSRF-Token required when signed in) and clears the cookie. Always 204.',
        response: { 204: z.null(), 403: ErrorBody },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const token = sessionTokenOf(request);
      if (token !== undefined) {
        await store.revoke(hashSessionToken(token));
        request.log.info({ userId: request.auth?.userId, sessionId: request.session?.id }, 'signed out');
      }
      clearSessionCookie(reply, auth);
      return reply.status(204).send(null);
    },
  );

  app.post(
    '/auth/logout-all',
    {
      preHandler: app.requireAuth,
      schema: {
        tags: ['auth'],
        summary: 'Sign out everywhere',
        description: 'Revokes every active session of the signed-in user, including this one. X-CSRF-Token required.',
        response: { 200: z.object({ revokedSessions: z.number().int() }), 401: ErrorBody, 403: ErrorBody },
      },
    },
    async (request, reply) => {
      const revokedSessions = await request.withUserTransaction((tx) => store.revokeAllForCurrentUser(tx));
      clearSessionCookie(reply, auth);
      request.log.info({ userId: request.auth?.userId, revokedSessions }, 'signed out everywhere');
      return { revokedSessions };
    },
  );
};

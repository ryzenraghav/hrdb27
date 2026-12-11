/**
 * Sign-in, session, logout and protected-route behaviour over HTTP (app.inject), with the real
 * Google verifier (test-signed tokens), the real cookie/CSRF/origin plumbing, and an in-memory
 * session store that follows the hrdb_auth rules. No database is contacted.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyPluginAsync } from 'fastify';
import { buildApp, type App } from '../../src/app.js';
import type { GoogleVerifier } from '../../src/auth/google.js';
import { hashSessionToken } from '../../src/auth/sessionToken.js';
import type { DbPool } from '../../src/db/pool.js';
import { unitConfig } from '../helpers/config.js';
import { signIdToken, testVerifier } from '../helpers/googleTokens.js';
import { MemoryAuth } from '../helpers/memoryAuth.js';

const ORIGIN = 'http://localhost:5173';
const COOKIE = 'hrdb_session';

const noDatabase = {
  connect: vi.fn(async () => {
    throw new Error('unit tests must not reach the database');
  }),
  query: vi.fn(async () => {
    throw new Error('unit tests must not reach the database');
  }),
  end: vi.fn(async () => undefined),
  on: vi.fn(),
} as unknown as DbPool;

/** Test-only routes guarded by the production middleware. */
const protectedRoutes: FastifyPluginAsync = async (app) => {
  app.get('/test/protected', { preHandler: app.requireAuth }, async (request) => ({ userId: request.auth?.userId }));
  app.post('/test/protected', { preHandler: app.requireAuth }, async (request) => ({ userId: request.auth?.userId, ok: true }));
};

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function setup(opts: { env?: Record<string, string>; verifier?: GoogleVerifier | null } = {}) {
  const mem = new MemoryAuth();
  const verifier = opts.verifier === undefined ? testVerifier() : opts.verifier;
  app = await buildApp({
    config: unitConfig(opts.env),
    pool: noDatabase,
    sessionStore: mem,
    googleVerifier: verifier,
    profileLoader: mem.profileLoader,
    extraPlugins: [protectedRoutes],
  });
  return { app, mem };
}

function signIn(a: App, credential: string, headers: Record<string, string> = { origin: ORIGIN }) {
  return a.inject({ method: 'POST', url: '/auth/google', headers, payload: { credential } });
}

/** Signs in and returns the cookie value (the raw token, held only by the "browser") and CSRF token. */
async function signedIn(a: App, mem: MemoryAuth, email = 'member.one@svce.ac.in', sub = '110000000000000000001') {
  if (![...mem.users.values()].some((u) => u.email === email)) mem.addUser({ email });
  const res = await signIn(a, signIdToken({ email, sub }));
  expect(res.statusCode).toBe(200);
  const token = res.cookies.find((c) => c.name === COOKIE)!.value;
  return { token, csrf: (res.json() as { csrfToken: string }).csrfToken, res };
}

const withCookie = (token: string, extra: Record<string, string> = {}) => ({ cookie: `${COOKIE}=${token}`, ...extra });

describe('POST /auth/google: successful sign-in', () => {
  it('signs in a pre-registered active user, links google_sub and sets a hardened cookie', async () => {
    const { app, mem } = await setup();
    const user = mem.addUser({ email: 'member.one@svce.ac.in', role: 'ed', name: 'Member One' });
    const res = await signIn(app, signIdToken({ email: 'Member.One@svce.ac.in', sub: 'sub-123' }));

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user).toEqual({ id: user.id, name: 'Member One', email: 'member.one@svce.ac.in', role: 'ed', teamId: null });
    expect(typeof body.csrfToken).toBe('string');
    expect(new Date(body.session.expiresAt).getTime()).toBeGreaterThan(Date.now() + 11 * 3600_000);
    expect(user.googleSub).toBe('sub-123');

    const cookie = res.cookies.find((c) => c.name === COOKIE)!;
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe('Strict');
    expect(cookie.path).toBe('/');
    expect(cookie.secure).toBeUndefined(); // development/test; see the secure-cookie test
    expect(cookie.maxAge).toBeGreaterThan(719 * 60);
    expect(cookie.maxAge).toBeLessThanOrEqual(720 * 60);

    // The token is only in Set-Cookie: not in the body, and the store received only its hash.
    expect(res.body).not.toContain(cookie.value);
    expect(body.csrfToken).not.toBe(cookie.value);
    const call = mem.loginCalls[0]!;
    expect(call.tokenHash.equals(hashSessionToken(cookie.value))).toBe(true);
    expect(JSON.stringify(call)).not.toContain(cookie.value);
    expect(call).toMatchObject({ googleSub: 'sub-123', email: 'member.one@svce.ac.in', lifetimeMinutes: 720, idleMinutes: 120 });
  });

  it('issues a new random token on every sign-in and ends the previous session', async () => {
    const { app, mem } = await setup();
    const first = await signedIn(app, mem);
    const res = await app.inject({
      method: 'POST', url: '/auth/google', headers: withCookie(first.token, { origin: ORIGIN }),
      payload: { credential: signIdToken() },
    });
    expect(res.statusCode).toBe(200);
    const second = res.cookies.find((c) => c.name === COOKIE)!.value;
    expect(second).not.toBe(first.token);
    expect(mem.sessionByHash(hashSessionToken(first.token))!.revoked).toBe('logout');
    expect((await app.inject({ url: '/auth/session', headers: withCookie(first.token) })).statusCode).toBe(401);
    expect((await app.inject({ url: '/auth/session', headers: withCookie(second) })).statusCode).toBe(200);
  });

  it('uses a Secure __Host- cookie when COOKIE_SECURE is on', async () => {
    const { app, mem } = await setup({ env: { COOKIE_SECURE: 'true' } });
    mem.addUser({ email: 'member.one@svce.ac.in' });
    const res = await signIn(app, signIdToken());
    const cookie = res.cookies.find((c) => c.name === '__Host-hrdb_session')!;
    expect(cookie).toBeDefined();
    expect(cookie.secure).toBe(true);
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.path).toBe('/');
    expect(cookie.domain).toBeUndefined();
  });
});

describe('POST /auth/google: refused sign-ins create no session', () => {
  async function refused(credential: string, status: number, code: string, prepare?: (m: MemoryAuth) => void) {
    const { app, mem } = await setup();
    mem.addUser({ email: 'member.one@svce.ac.in' });
    prepare?.(mem);
    const before = mem.sessions.size;
    const res = await signIn(app, credential);
    expect(res.statusCode).toBe(status);
    expect(res.json().error.code).toBe(code);
    expect(mem.sessions.size).toBe(before);
    expect(res.cookies.find((c) => c.name === COOKIE && c.value !== '')).toBeUndefined();
    return { res, mem };
  }

  it.each([
    ['garbage', 'not-a-token'],
    ['bad signature', signIdToken({}, { kid: 'unknown' })],
    ['wrong audience', signIdToken({ aud: '1-other.apps.googleusercontent.com' })],
    ['wrong issuer', signIdToken({ iss: 'https://evil.example' })],
    ['expired', signIdToken({ iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 })],
  ])('invalid Google token (%s) -> 401, login never attempted', async (_l, token) => {
    const { mem } = await refused(token, 401, 'invalid_google_token');
    expect(mem.loginCalls).toHaveLength(0);
  });

  it('unverified email -> 403 email_not_verified', async () => {
    await refused(signIdToken({ email_verified: false }), 403, 'email_not_verified');
  });

  it.each([['someone@gmail.com', 'gmail.com'], ['someone@svce.ac.in.evil.com', 'svce.ac.in'], ['member.one@svce.ac.in', undefined]])(
    'wrong domain (%s, hd=%s) -> 403 domain_not_allowed',
    async (email, hd) => {
      const { mem } = await refused(signIdToken({ email, hd }, hd === undefined ? { omit: ['hd'] } : {}), 403, 'domain_not_allowed');
      expect(mem.loginCalls).toHaveLength(0);
    },
  );

  it('unknown (unregistered) user -> 403 not_registered', async () => {
    await refused(signIdToken({ email: 'stranger@svce.ac.in' }), 403, 'not_registered');
  });

  it('inactive user -> 403 account_inactive, google_sub not linked', async () => {
    const { mem } = await refused(signIdToken({ email: 'gone@svce.ac.in' }), 403, 'account_inactive', (m) => {
      m.addUser({ email: 'gone@svce.ac.in', isActive: false });
    });
    expect([...mem.users.values()].find((u) => u.email === 'gone@svce.ac.in')!.googleSub).toBeNull();
  });

  it('HRDB account already linked to another Google account -> 403 account_link_conflict', async () => {
    const { mem } = await refused(signIdToken({ email: 'taken@svce.ac.in', sub: 'new-sub' }), 403, 'account_link_conflict', (m) => {
      m.addUser({ email: 'taken@svce.ac.in', googleSub: 'original-sub' });
    });
    expect([...mem.users.values()].find((u) => u.email === 'taken@svce.ac.in')!.googleSub).toBe('original-sub');
  });

  it('one Google account cannot be linked to a second HRDB user (email mismatch) -> 403', async () => {
    const { mem } = await refused(signIdToken({ email: 'second@svce.ac.in', sub: 'shared-sub' }), 403, 'account_link_conflict', (m) => {
      m.addUser({ email: 'first@svce.ac.in', googleSub: 'shared-sub' });
      m.addUser({ email: 'second@svce.ac.in' });
    });
    expect([...mem.users.values()].find((u) => u.email === 'second@svce.ac.in')!.googleSub).toBeNull();
  });

  it('duplicate registrations of one email -> 403 account_link_conflict', async () => {
    await refused(signIdToken({ email: 'dup@svce.ac.in' }), 403, 'account_link_conflict', (m) => {
      m.addUser({ email: 'dup@svce.ac.in' });
      m.addUser({ email: 'DUP@svce.ac.in ' });
    });
  });

  it('missing or oversized credential -> 400 validation_failed', async () => {
    const { app } = await setup();
    for (const payload of [{}, { credential: '' }, { credential: 'x'.repeat(5000) }, { credential: 42 }]) {
      const res = await app.inject({ method: 'POST', url: '/auth/google', headers: { origin: ORIGIN }, payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
    }
  });

  it('Google sign-in not configured -> 503 auth_not_configured', async () => {
    const { app } = await setup({ verifier: null });
    const res = await signIn(app, signIdToken());
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('auth_not_configured');
  });

  it('Google keys unreachable -> 503 google_unavailable', async () => {
    const { app } = await setup({ verifier: { verify: async () => { const { GoogleTokenError } = await import('../../src/auth/google.js'); throw new GoogleTokenError('keys_unavailable'); } } });
    const res = await signIn(app, signIdToken());
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('google_unavailable');
  });
});

describe('Origin protection on state-changing requests', () => {
  it.each([
    ['no Origin header', {}],
    ['foreign origin', { origin: 'https://evil.example' }],
    ['look-alike origin', { origin: 'http://localhost:5173.evil.example' }],
    ['null origin', { origin: 'null' }],
    ['origin with path', { origin: 'http://localhost:5173/' }],
  ])('sign-in with %s -> 403 before the token is even verified', async (_l, headers) => {
    const verify = vi.fn();
    const { app } = await setup({ verifier: { verify } });
    const res = await signIn(app, signIdToken(), headers as Record<string, string>);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('origin_not_allowed');
    expect(verify).not.toHaveBeenCalled();
  });

  it('logout and protected POSTs also need an allowed origin, even with a valid CSRF token', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);
    for (const url of ['/auth/logout', '/test/protected', '/auth/logout-all']) {
      const res = await app.inject({ method: 'POST', url, headers: withCookie(s.token, { 'x-csrf-token': s.csrf, origin: 'https://evil.example' }) });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('origin_not_allowed');
    }
    expect(mem.sessionByHash(hashSessionToken(s.token))!.revoked).toBeNull();
  });

  it('GET requests do not need an Origin header', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);
    expect((await app.inject({ url: '/auth/session', headers: withCookie(s.token) })).statusCode).toBe(200);
  });
});

describe('GET /auth/session', () => {
  it('returns the user, expiry and the same CSRF token', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);
    const res = await app.inject({ url: '/auth/session', headers: withCookie(s.token) });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.email).toBe('member.one@svce.ac.in');
    expect(res.json().csrfToken).toBe(s.csrf);
    expect(res.body).not.toContain(s.token);
  });

  it('401 without a cookie; 401 and cookie cleared for malformed or unknown tokens', async () => {
    const { app, mem } = await setup();
    await signedIn(app, mem);
    const none = await app.inject({ url: '/auth/session' });
    expect(none.statusCode).toBe(401);
    expect(none.json().error.code).toBe('unauthenticated');
    for (const bad of ['short', 'A'.repeat(43), `${'A'.repeat(42)}%3D`]) {
      const res = await app.inject({ url: '/auth/session', headers: withCookie(bad) });
      expect(res.statusCode).toBe(401);
      const cleared = res.cookies.find((c) => c.name === COOKIE)!;
      expect(cleared.value).toBe('');
      expect(cleared.expires!.getTime()).toBeLessThan(Date.now());
    }
  });

  it('expired session (absolute lifetime) -> 401, cookie cleared', async () => {
    const { app, mem } = await setup({ env: { SESSION_TTL_MINUTES: '60', SESSION_IDLE_MINUTES: '60' } });
    const s = await signedIn(app, mem);
    for (let i = 0; i < 6; i += 1) {
      mem.advance(10 * 60_000 - 1); // keep it active
      expect((await app.inject({ url: '/auth/session', headers: withCookie(s.token) })).statusCode).toBe(200);
    }
    mem.advance(60_000);
    const res = await app.inject({ url: '/auth/session', headers: withCookie(s.token) });
    expect(res.statusCode).toBe(401);
    expect(res.cookies.find((c) => c.name === COOKIE)!.value).toBe('');
  });

  it('idle session (no request for longer than the idle timeout) -> 401', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);
    mem.advance(119 * 60_000);
    expect((await app.inject({ url: '/auth/session', headers: withCookie(s.token) })).statusCode).toBe(200);
    mem.advance(120 * 60_000);
    expect((await app.inject({ url: '/auth/session', headers: withCookie(s.token) })).statusCode).toBe(401);
  });

  it('revoked session -> 401', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);
    await mem.revoke(hashSessionToken(s.token));
    expect((await app.inject({ url: '/auth/session', headers: withCookie(s.token) })).statusCode).toBe(401);
  });

  it('user deactivated after sign-in -> next request 401 and the session is revoked', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);
    [...mem.users.values()][0]!.isActive = false;
    expect((await app.inject({ url: '/auth/session', headers: withCookie(s.token) })).statusCode).toBe(401);
    expect(mem.sessionByHash(hashSessionToken(s.token))!.revoked).toBe('user_inactive');
    [...mem.users.values()][0]!.isActive = true;
    expect((await app.inject({ url: '/auth/session', headers: withCookie(s.token) })).statusCode).toBe(401);
  });
});

describe('POST /auth/logout', () => {
  it('requires the CSRF token when signed in; then revokes the session and clears the cookie', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);

    const noCsrf = await app.inject({ method: 'POST', url: '/auth/logout', headers: withCookie(s.token, { origin: ORIGIN }) });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json().error.code).toBe('csrf_failed');
    expect((await app.inject({ url: '/auth/session', headers: withCookie(s.token) })).statusCode).toBe(200);

    const res = await app.inject({ method: 'POST', url: '/auth/logout', headers: withCookie(s.token, { origin: ORIGIN, 'x-csrf-token': s.csrf }) });
    expect(res.statusCode).toBe(204);
    expect(res.cookies.find((c) => c.name === COOKIE)!.value).toBe('');
    expect(mem.sessionByHash(hashSessionToken(s.token))!.revoked).toBe('logout');
    expect((await app.inject({ url: '/auth/session', headers: withCookie(s.token) })).statusCode).toBe(401);
  });

  it('is idempotent: without a (valid) session it just clears the cookie', async () => {
    const { app } = await setup();
    for (const headers of [{ origin: ORIGIN }, withCookie('A'.repeat(43), { origin: ORIGIN })]) {
      const res = await app.inject({ method: 'POST', url: '/auth/logout', headers });
      expect(res.statusCode).toBe(204);
    }
  });

  it("another session's CSRF token is refused", async () => {
    const { app, mem } = await setup();
    const a = await signedIn(app, mem, 'a@svce.ac.in', 'sub-a');
    const b = await signedIn(app, mem, 'b@svce.ac.in', 'sub-b');
    const res = await app.inject({ method: 'POST', url: '/auth/logout', headers: withCookie(a.token, { origin: ORIGIN, 'x-csrf-token': b.csrf }) });
    expect(res.statusCode).toBe(403);
    expect(mem.sessionByHash(hashSessionToken(a.token))!.revoked).toBeNull();
  });

  it('logout of one session leaves the same user\'s other sessions active', async () => {
    const { app, mem } = await setup();
    const one = await signedIn(app, mem);
    const two = await signedIn(app, mem);
    await app.inject({ method: 'POST', url: '/auth/logout', headers: withCookie(one.token, { origin: ORIGIN, 'x-csrf-token': one.csrf }) });
    expect((await app.inject({ url: '/auth/session', headers: withCookie(two.token) })).statusCode).toBe(200);
  });
});

describe('Protected routes (requireAuth)', () => {
  it('GET: 401 without a session; the identity comes only from the session', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);
    const userId = [...mem.users.values()][0]!.id;
    expect((await app.inject({ url: '/test/protected' })).statusCode).toBe(401);
    const forged = await app.inject({ url: '/test/protected?userId=x', headers: { 'x-user-id': userId, 'x-hrdb-user': userId } });
    expect(forged.statusCode).toBe(401);
    const ok = await app.inject({ url: '/test/protected', headers: withCookie(s.token, { 'x-user-id': '00000000-0000-4000-8000-000000000001' }) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ userId });
  });

  it('POST: needs session + allowed origin + CSRF token', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);
    const post = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/test/protected', headers, payload: {} });
    expect((await post({ origin: ORIGIN, 'x-csrf-token': s.csrf })).statusCode).toBe(401);
    expect((await post(withCookie(s.token, { origin: ORIGIN }))).json().error.code).toBe('csrf_failed');
    expect((await post(withCookie(s.token, { origin: ORIGIN, 'x-csrf-token': 'wrong' }))).statusCode).toBe(403);
    expect((await post(withCookie(s.token, { origin: ORIGIN, 'x-csrf-token': s.token }))).statusCode).toBe(403);
    const ok = await post(withCookie(s.token, { origin: ORIGIN, 'x-csrf-token': s.csrf }));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().ok).toBe(true);
  });

  it('logout-all needs a session and CSRF before reaching the database', async () => {
    const { app, mem } = await setup();
    const s = await signedIn(app, mem);
    expect((await app.inject({ method: 'POST', url: '/auth/logout-all', headers: { origin: ORIGIN } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/auth/logout-all', headers: withCookie(s.token, { origin: ORIGIN }) })).statusCode).toBe(403);
  });
});

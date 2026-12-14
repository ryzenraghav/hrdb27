/**
 * The B3 code against the live hrdb27 database as hrdb_app, using only calls that cannot create
 * or change data: hrdb27 has no users, so every sign-in is refused before anything is written,
 * and every token is unknown. Successful sign-in, linking, expiry and revocation against real
 * PostgreSQL run in the end-to-end suite on a throwaway database (test/e2e).
 *
 * From migration 0011 sign-in runs on the hrdb_login role (LOGIN_DATABASE_URL), exactly as the app
 * wires it; hrdb_app alone can no longer sign anyone in, and a hand-set app.user_id is no identity.
 * A run at 0011 therefore needs LOGIN_DATABASE_URL (a throwaway's hrdb_login), and checks both rules.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { PgSessionStore } from '../../src/auth/sessionStore.js';
import { generateSessionToken, hashSessionToken } from '../../src/auth/sessionToken.js';
import { SessionNotVerifiedError, withUserTransaction } from '../../src/db/transaction.js';
import { SignInNotConfiguredError } from '../../src/auth/sessionStore.js';
import { integrationConfig } from '../helpers/config.js';
import { signIdToken, testVerifier } from '../helpers/googleTokens.js';
import { newUserId } from '../helpers/ids.js';
import { hasVerifiedIdentity } from '../helpers/migration.js';

const ORIGIN = 'http://localhost:5173';
let app: App;
let store: PgSessionStore;
/** Migration 0011 applied (verified identity; sign-in only through hrdb_login). */
let verified = false;

beforeAll(async () => {
  app = await buildApp({ config: integrationConfig(), googleVerifier: testVerifier() });
  verified = await hasVerifiedIdentity(app.db);
  if (verified && app.loginDb === null) {
    throw new Error('migration 0011 is applied: set LOGIN_DATABASE_URL (the throwaway\'s hrdb_login) to run the sign-in tests');
  }
  // As the app does (app.ts): sign-in on the login pool when there is one.
  store = new PgSessionStore(app.db, app.loginDb);
});
afterAll(async () => {
  await app.close();
});

const params = (over: Partial<Parameters<PgSessionStore['login']>[0]> = {}) => ({
  googleSub: `probe-${randomBytes(6).toString('hex')}`,
  email: `nobody-${randomBytes(4).toString('hex')}@svce.ac.in`,
  tokenHash: hashSessionToken(generateSessionToken()),
  lifetimeMinutes: 720,
  idleMinutes: 120,
  userAgent: 'vitest',
  ip: '127.0.0.1',
  ...over,
});

describe('PgSessionStore over hrdb_auth (hrdb_app)', () => {
  it('login: an unregistered @svce.ac.in user is refused', async () => {
    expect(await store.login(params())).toEqual({ outcome: 'not_registered' });
  });

  it('login: the database itself refuses bad input (defence in depth)', async () => {
    await expect(store.login(params({ email: 'x@gmail.com' }))).rejects.toMatchObject({ code: '22023' });
    await expect(store.login(params({ tokenHash: Buffer.from('raw-token') }))).rejects.toMatchObject({ code: '22023' });
    await expect(store.login(params({ lifetimeMinutes: 31 * 24 * 60 }))).rejects.toMatchObject({ code: '22023' });
    await expect(store.login(params({ idleMinutes: 800 }))).rejects.toMatchObject({ code: '22023' });
    await expect(store.login(params({ googleSub: 'has space' }))).rejects.toMatchObject({ code: '22023' });
  });

  it('resolve: unknown, zero and malformed hashes find nothing', async () => {
    expect(await store.resolve(hashSessionToken(generateSessionToken()))).toBeNull();
    expect(await store.resolve(Buffer.alloc(32))).toBeNull();
    expect(await store.resolve(Buffer.from([0]))).toBeNull();
  });

  it('revoke: an unknown token revokes nothing', async () => {
    expect(await store.revoke(hashSessionToken(generateSessionToken()))).toBe(false);
  });

  it('revokeAllForCurrentUser runs inside the user transaction: before 0011 as the hand-set identity; from 0011 a hand-set identity is refused', async () => {
    const run = withUserTransaction(app.db, newUserId(), (tx) => store.revokeAllForCurrentUser(tx));
    if (!verified) {
      expect(await run).toBe(0);
      return;
    }
    // 0011: app.user_id set by hand is no identity, so the database refuses to revoke anything.
    await expect(run).rejects.toThrow(/no user identity in this transaction/);
    // And a session the database does not know gives no identity at all: 401 before any work.
    let ran = false;
    await expect(
      withUserTransaction(app.db, newUserId(), async () => { ran = true; }, { tokenHash: hashSessionToken(generateSessionToken()) }),
    ).rejects.toBeInstanceOf(SessionNotVerifiedError);
    expect(ran).toBe(false);
  });

  it('from 0011, hrdb_app alone cannot sign anyone in: login_google is executable only by hrdb_login', async () => {
    const appOnly = new PgSessionStore(app.db);
    if (!verified) {
      expect(await appOnly.login(params())).toEqual({ outcome: 'not_registered' });
      return;
    }
    await expect(appOnly.login(params())).rejects.toBeInstanceOf(SignInNotConfiguredError);
  });

  it('cleanup has nothing to delete', async () => {
    expect(await store.cleanup()).toBe(0);
  });

  it('hrdb_app still cannot read the sessions table directly', async () => {
    await expect(app.db.query('SELECT count(*) FROM hrdb_auth.sessions')).rejects.toMatchObject({ code: '42501' });
  });
});

describe('HTTP against hrdb27', () => {
  it('a valid SVCE Google token for an unregistered user -> 403 not_registered, no cookie', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/auth/google',
      headers: { origin: ORIGIN },
      payload: { credential: signIdToken({ email: `nobody-${randomBytes(4).toString('hex')}@svce.ac.in` }) },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('not_registered');
    expect(res.cookies.filter((c) => c.value !== '')).toHaveLength(0);
  });

  it('an unknown session cookie -> 401 on /auth/session; logout still 204', async () => {
    const cookie = `hrdb_session=${generateSessionToken()}`;
    expect((await app.inject({ url: '/auth/session', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie, origin: ORIGIN } })).statusCode).toBe(204);
  });
});

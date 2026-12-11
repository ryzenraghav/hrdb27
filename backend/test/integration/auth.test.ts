/**
 * The B3 code against the live hrdb27 database as hrdb_app, using only calls that cannot create
 * or change data: hrdb27 has no users, so every sign-in is refused before anything is written,
 * and every token is unknown. Successful sign-in, linking, expiry and revocation against real
 * PostgreSQL run in the end-to-end suite on a throwaway database (test/e2e).
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { PgSessionStore } from '../../src/auth/sessionStore.js';
import { generateSessionToken, hashSessionToken } from '../../src/auth/sessionToken.js';
import { withUserTransaction } from '../../src/db/transaction.js';
import { integrationConfig } from '../helpers/config.js';
import { signIdToken, testVerifier } from '../helpers/googleTokens.js';
import { newUserId } from '../helpers/ids.js';

const ORIGIN = 'http://localhost:5173';
let app: App;
let store: PgSessionStore;

beforeAll(async () => {
  app = await buildApp({ config: integrationConfig(), googleVerifier: testVerifier() });
  store = new PgSessionStore(app.db);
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

  it('revokeAllForCurrentUser runs inside the user transaction (identity from app.user_id)', async () => {
    const n = await withUserTransaction(app.db, newUserId(), (tx) => store.revokeAllForCurrentUser(tx));
    expect(n).toBe(0);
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

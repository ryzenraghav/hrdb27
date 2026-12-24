/**
 * Bulk member import end to end, on a THROWAWAY database only (same rules as authz.e2e.test.ts:
 * skipped unless HRDB_E2E_DATABASE_URL / HRDB_E2E_ADMIN_URL point at hrdb_e2e on 127.0.0.1, never port
 * 5433). It starts from production's shape: 2 admins, 6 EDs leading 6 teams, no members.
 *
 * Real chain: sign-in -> cookie + CSRF -> route -> transaction as hrdb_app -> RLS, grants, triggers.
 */
import pg from 'pg';
import type { FastifyPluginAsync } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { e2eLoginOverride, integrationConfig } from '../helpers/config.js';
import { signIdToken, testVerifier } from '../helpers/googleTokens.js';

const APP_URL = process.env.HRDB_E2E_DATABASE_URL;
const ADMIN_URL = process.env.HRDB_E2E_ADMIN_URL;
const ORIGIN = 'http://localhost:5173';
const id = (n: number) => `eeeeeeee-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ADMIN = id(1);
const ADMIN2 = id(2);
const edOf = (t: number) => id(10 + t);
const teamOf = (t: number) => id(30 + t);
const TEAMS = [1, 2, 3, 4, 5, 6];

function assertThrowaway(raw: string, role: string): void {
  const u = new URL(raw);
  if (u.hostname !== '127.0.0.1' || u.port === '5433' || u.port === '' || u.pathname !== '/hrdb_e2e' || decodeURIComponent(u.username) !== role) {
    throw new Error(`refusing to run end-to-end tests against ${u.hostname}:${u.port}${u.pathname} as ${u.username}`);
  }
}

/** Test-only: the import's INSERT without the backend's checks, to show the DATABASE refuses by itself. */
const rawRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: { teamId: string; names: string[]; emails: string[]; role: string } }>('/e2e-members/raw-insert', { preHandler: app.requireAuth }, (req) =>
    req.withActor(async (tx) => {
      await tx.query(
        `INSERT INTO public.users (name, email, role, team_id, is_active)
         SELECT r.name, r.email, $4::public.user_role, $1::uuid, true FROM unnest($2::text[], $3::text[]) AS r(name, email)`,
        [req.body.teamId, req.body.names, req.body.emails, req.body.role]);
      return { inserted: true };
    }));
};

describe.skipIf(APP_URL === undefined || ADMIN_URL === undefined)('bulk member import on a throwaway database', () => {
  let app: App;
  let admin: pg.Client;
  const sessions = new Map<string, { token: string; csrf: string }>();
  const q = async <R extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await admin.query<R>(sql, params)).rows;

  const mail = (t: number, n: number) => `2024cs${t}${String(n).padStart(3, '0')}@svce.ac.in`;
  const roster = (t: number, n = 14, from = 1) =>
    ['name,email', ...Array.from({ length: n }, (_, i) => `Member ${t} ${String.fromCharCode(64 + from + i)},${mail(t, from + i)}`)].join('\r\n');

  async function signIn(userId: string, email: string) {
    const res = await app.inject({ method: 'POST', url: '/auth/google', headers: { origin: ORIGIN }, payload: { credential: signIdToken({ email, sub: `sub-${email}` }) } });
    expect(res.statusCode, `sign-in ${email}`).toBe(200);
    sessions.set(userId, { token: res.cookies.find((c) => c.name === 'hrdb_session')!.value, csrf: res.json().csrfToken as string });
    return res;
  }
  const call = (who: string, method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = {}) => {
    const s = sessions.get(who)!;
    return app.inject({ method, url, headers: { cookie: `hrdb_session=${s.token}`, origin: ORIGIN, 'x-csrf-token': s.csrf, ...headers }, ...(payload ? { payload } : {}) });
  };
  const preview = (t: number, csv: string, who = ADMIN) => call(who, 'POST', '/api/users/import/preview', { teamId: teamOf(t), csv, fileName: 'm.csv' });
  const commit = (t: number, csv: string, token: string, who = ADMIN) => call(who, 'POST', '/api/users/import', { teamId: teamOf(t), csv, fileName: 'm.csv', token });
  const importOk = async (t: number, csv: string, who = ADMIN) => {
    const p = (await preview(t, csv, who)).json();
    expect(p.canImport, JSON.stringify(p)).toBe(true);
    const r = await commit(t, csv, p.token, who);
    expect(r.statusCode, r.body).toBe(200);
    return r.json() as { added: number; team: { activeMembers: number }; members: { id: string; email: string }[] };
  };
  const err = (r: { statusCode: number; json: () => { error?: { code: string } } }) => [r.statusCode, r.json().error?.code];
  const memberCount = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM public.users WHERE role = 'member'"))[0]!.n;
  const auditCount = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM public.audit_log'))[0]!.n;
  /** Everything about the admins, EDs and teams, timestamps included: must never change. */
  const staff = async () => JSON.stringify([
    await q("SELECT to_jsonb(u) AS u FROM public.users u WHERE role <> 'member' ORDER BY id"),
    await q('SELECT to_jsonb(t) AS t FROM public.teams t ORDER BY id'),
  ]);

  beforeAll(async () => {
    assertThrowaway(APP_URL!, 'hrdb_app');
    assertThrowaway(ADMIN_URL!, 'postgres');
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await q('TRUNCATE hrdb_auth.sessions, public.status_history, public.contacts, public.uploads, public.hr_pitch, public.teams, public.users CASCADE');
    await q(`INSERT INTO public.users (id, name, email, role) VALUES ($1, 'I:admin', 'i-admin@svce.ac.in', 'admin'), ($2, 'I:admin2', 'i-admin2@svce.ac.in', 'admin')`, [ADMIN, ADMIN2]);
    for (const t of TEAMS) {
      await q(`INSERT INTO public.users (id, name, email, role) VALUES ($1, $2, $3, 'ed')`, [edOf(t), `I:ed ${t}`, `i-ed-${t}@svce.ac.in`]);
      await q('INSERT INTO public.teams (id, name, ed_id) VALUES ($1, $2, $3)', [teamOf(t), `Team ${t}`, edOf(t)]);
      await q('UPDATE public.users SET team_id = $1 WHERE id = $2', [teamOf(t), edOf(t)]);
    }
    app = await buildApp({ config: integrationConfig({ DATABASE_URL: APP_URL!, ...e2eLoginOverride() }), googleVerifier: testVerifier(), extraPlugins: [rawRoutes] });
    await signIn(ADMIN, 'i-admin@svce.ac.in');
    await signIn(ADMIN2, 'i-admin2@svce.ac.in');
    for (const t of TEAMS) await signIn(edOf(t), `i-ed-${t}@svce.ac.in`);
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await admin?.end();
  });
  beforeEach(async () => {
    // As postgres; members own nothing here. The audit log is append-only, so tests compare counts.
    await q("DELETE FROM hrdb_auth.sessions s USING public.users u WHERE u.id = s.user_id AND u.role = 'member'");
    await q("DELETE FROM public.users WHERE role = 'member'");
    if ((await q<{ there: boolean }>("SELECT to_regclass('hrdb_auth.rate_limit_hits') IS NOT NULL AS there"))[0]!.there) await q('DELETE FROM hrdb_auth.rate_limit_hits');
  });

  it('imports 84 members into the six teams; admins, EDs and teams are byte for byte unchanged', async () => {
    const [before, audit0] = [await staff(), await auditCount()];
    const maxAudit = (await q<{ m: string }>('SELECT coalesce(max(id), 0)::text AS m FROM public.audit_log'))[0]!.m;
    for (const t of TEAMS) expect(await importOk(t, roster(t))).toMatchObject({ added: 14, team: { activeMembers: 14 } });

    expect(await staff()).toBe(before);
    expect(await q('SELECT team_id::text AS t, role::text AS r, is_active AS a, count(*)::int AS n, count(google_sub)::int AS linked FROM public.users WHERE role = \'member\' GROUP BY 1, 2, 3 ORDER BY 1'))
      .toEqual(TEAMS.map((t) => ({ t: teamOf(t), r: 'member', a: true, n: 14, linked: 0 })));
    // One user.created per member, by the signed-in admin, stamped by the database.
    expect(await auditCount()).toBe(audit0 + 84);
    expect(await q(`SELECT action, actor_id::text AS actor, after ->> 'role' AS role, count(DISTINCT entity_id)::int AS n FROM public.audit_log WHERE id > $1 GROUP BY 1, 2, 3`, [maxAudit]))
      .toEqual([{ action: 'user.created', actor: ADMIN, role: 'member', n: 84 }]);
    // Every team is now full.
    expect((await preview(1, 'name,email\nOne More,2024cs1999@svce.ac.in')).json()).toMatchObject({ canImport: false, fileErrors: [{ code: 'team_full' }] });
  }, 60_000);

  it('a preview writes nothing, not even rows that are rolled back', async () => {
    // The audit id sequence moves for every attempted insert, rolled back or not: it must stand still.
    const audited = async () => (await q<{ v: string }>("SELECT pg_sequence_last_value(pg_get_serial_sequence('public.audit_log', 'id')::regclass)::text AS v"))[0]!.v;
    const [m0, a0, s0] = [await memberCount(), await auditCount(), await audited()];
    const res = await preview(1, roster(1));
    expect(res.json()).toMatchObject({ canImport: true, totals: { rows: 14, ready: 14 }, team: { name: 'Team 1', activeMembers: 0, capacity: 14 } });
    expect([await memberCount(), await auditCount(), await audited()]).toEqual([m0, a0, s0]);
  });

  it('reports each bad row; the commit then adds nobody, not even the good rows', async () => {
    await importOk(2, roster(2, 1));
    const csv = ['name,email,team,role', `Good One,${mail(1, 1)},Team 1,member`, `,${mail(1, 2)},,`, 'Personal,x@gmail.com,,', `Twice,${mail(1, 1)},,`,
      `Known,${mail(2, 1)},,`, 'The Ed,i-ed-1@svce.ac.in,,', 'The Admin,I-ADMIN@svce.ac.in,,', `Wrong Team,${mail(1, 3)},Team 2,`, `Boss,${mail(1, 4)},,ED`].join('\n');
    const p = (await preview(1, csv)).json();
    expect(p.rows.map((r: { row: number; errors: { code: string }[] }) => [r.row, ...r.errors.map((e) => e.code)])).toEqual([
      [2], [3, 'required'], [4, 'not_svce_email'], [5, 'duplicate_in_file'], [6, 'already_in_hrdb'], [7, 'already_in_hrdb'], [8, 'already_in_hrdb'],
      [9, 'team_mismatch'], [10, 'role_not_allowed'],
    ]);
    expect(p).toMatchObject({ canImport: false, totals: { rows: 9, ready: 1, withErrors: 8 } });
    const [before, m0, a0] = [await staff(), await memberCount(), await auditCount()];
    expect(err(await commit(1, csv, p.token))).toEqual([409, 'import_has_errors']);
    expect([await staff(), await memberCount(), await auditCount()]).toEqual([before, m0, a0]);
  });

  it('sending the same confirm again adds nobody', async () => {
    const csv = roster(1);
    const { token } = (await preview(1, csv)).json();
    expect((await commit(1, csv, token)).statusCode).toBe(200);
    expect(err(await commit(1, csv, token))).toEqual([409, 'import_has_errors']);
    expect(await memberCount()).toBe(14);
    const again = (await preview(1, csv)).json();
    expect(again.rows.every((r: { errors: { code: string }[] }) => r.errors.some((e) => e.code === 'already_in_hrdb'))).toBe(true);
  });

  it('a changed file, another team or an unknown team is refused', async () => {
    const { token } = (await preview(1, roster(1, 3))).json();
    expect(err(await commit(1, roster(1, 4), token))).toEqual([409, 'import_changed']);
    expect(err(await commit(2, roster(1, 3), token))).toEqual([409, 'import_changed']);
    expect(err(await call(ADMIN, 'POST', '/api/users/import/preview', { teamId: id(999), csv: roster(1, 1), fileName: 'm.csv' }))).toEqual([422, 'invalid_team']);
    expect(await memberCount()).toBe(0);
  });

  it('only admins: EDs, members, no session and a missing CSRF token are refused', async () => {
    const { token } = (await preview(1, roster(1, 1))).json();
    const [m] = (await importOk(2, roster(2, 1))).members;
    await signIn(m!.id, m!.email);
    const m0 = await memberCount();
    for (const who of [edOf(1), m!.id]) {
      expect(err(await call(who, 'GET', '/api/users/import/template'))).toEqual([403, 'forbidden']);
      expect(err(await preview(1, roster(1, 1), who))).toEqual([403, 'forbidden']);
      expect(err(await commit(1, roster(1, 1), token, who))).toEqual([403, 'forbidden']);
    }
    const body = { teamId: teamOf(1), csv: roster(1, 1), fileName: 'm.csv', token };
    expect((await app.inject({ method: 'POST', url: '/api/users/import', headers: { origin: ORIGIN }, payload: body })).statusCode).toBe(401);
    expect(err(await call(ADMIN, 'POST', '/api/users/import', body, { 'x-csrf-token': 'wrong' }))).toEqual([403, 'csrf_failed']);
    expect(err(await call(ADMIN, 'POST', '/api/users/import', { ...body, role: 'admin' }))).toEqual([400, 'validation_failed']);
    expect(await memberCount()).toBe(m0);
    expect((await call(ADMIN, 'GET', '/api/users/import/template')).json().csv).toBe('\uFEFFname,email\r\n');
  });

  it('an imported person signs in as a plain member of their team, with no admin access', async () => {
    const [m] = (await importOk(3, roster(3, 1))).members;
    const res = await signIn(m!.id, m!.email);
    expect(res.json().user).toMatchObject({ role: 'member', teamId: teamOf(3), email: m!.email });
    expect((await call(m!.id, 'GET', '/api/users')).json().page.total).toBe(1);
    expect((await call(m!.id, 'GET', '/api/audit-log')).statusCode).toBe(403);
    expect((await call(edOf(3), 'GET', '/api/users')).json().items.map((u: { email: string }) => u.email)).toContain(m!.email);
    expect((await call(edOf(4), 'GET', '/api/users')).json().items.map((u: { email: string }) => u.email)).not.toContain(m!.email);
  });

  describe('the database is the last word', () => {
    const raw = (who: string, t: number, n: number, role = 'member', domain = 'svce.ac.in') =>
      call(who, 'POST', '/e2e-members/raw-insert', { teamId: teamOf(t), role, names: Array.from({ length: n }, (_, i) => `Raw ${i}`), emails: Array.from({ length: n }, (_, i) => `raw${i}@${domain}`) });

    it('a 15th member in one INSERT is refused by the trigger, and all 15 roll back with their audit rows', async () => {
      const a0 = await auditCount();
      expect(err(await raw(ADMIN, 1, 15))).toEqual([409, 'team_full']);
      expect([await memberCount(), await auditCount()]).toEqual([0, a0]);
    });
    it('RLS refuses an ED or another domain, and an admin role is refused', async () => {
      expect(err(await raw(edOf(1), 1, 1))).toEqual([403, 'forbidden']);
      expect(err(await raw(ADMIN, 1, 1, 'member', 'gmail.com'))).toEqual([403, 'forbidden']);
      expect((await raw(ADMIN, 1, 1, 'admin')).statusCode).toBeGreaterThanOrEqual(400);
      expect(await memberCount()).toBe(0);
    });
  });

  describe('two admins at once', () => {
    it('the same file: one import, one refusal, 14 members', async () => {
      const csv = roster(1);
      const [t1, t2] = [(await preview(1, csv)).json().token, (await preview(1, csv, ADMIN2)).json().token];
      const res = await Promise.all([commit(1, csv, t1), commit(1, csv, t2, ADMIN2)]);
      expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(await memberCount()).toBe(14);
    });

    it('two files for one team that only fit one at a time: never more than 14', async () => {
      const [a, b] = [roster(1, 10), roster(1, 10, 11)];
      const [ta, tb] = [(await preview(1, a)).json().token, (await preview(1, b, ADMIN2)).json().token];
      const res = await Promise.all([commit(1, a, ta), commit(1, b, tb, ADMIN2)]);
      expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(await memberCount()).toBe(10);
    });

    it('the same person in two teams\' files: the second file is refused whole', async () => {
      const shared = '\r\nShared Person,2024cs9999@svce.ac.in';
      const [a, b] = [roster(1, 5) + shared, roster(2, 5) + shared];
      const [ta, tb] = [(await preview(1, a)).json().token, (await preview(2, b, ADMIN2)).json().token];
      const res = await Promise.all([commit(1, a, ta), commit(2, b, tb, ADMIN2)]);
      expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(await memberCount()).toBe(6);
    });
  });

  it('the shared allowance: the 31st check within 10 minutes is 429', async () => {
    const results = [];
    for (let i = 0; i < 31; i++) results.push((await preview(1, roster(1, 1))).statusCode);
    expect(results.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(results[30]).toBe(429);
  }, 30_000);
});

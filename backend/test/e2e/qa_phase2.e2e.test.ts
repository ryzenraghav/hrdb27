/**
 * Phase 2 QA gap tests (2026-12-13), on a THROWAWAY database only: same guards and setup style as
 * authz.e2e.test.ts (skipped unless HRDB_E2E_DATABASE_URL / HRDB_E2E_ADMIN_URL point at hrdb_e2e on
 * 127.0.0.1, never port 5433; needs migrations up to 0011 and HRDB_E2E_LOGIN_URL).
 *
 * Covers what the existing suites do not: a role x admin-endpoint matrix, client-supplied identity
 * at 0011, user and team input validation and ED eligibility, every contact status, the CSV file
 * edge cases (5,000-row boundary, malformed files, each row rule, encoding), pitch validation and
 * an audit census. Each test asserts the DOCUMENTED rule; a failure is a finding, not a flake.
 * Observed status codes are written to $HRDB_QA_OUT (JSON) for the QA report, when set.
 */
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { e2eLoginOverride, integrationConfig } from '../helpers/config.js';
import { signIdToken, testVerifier } from '../helpers/googleTokens.js';

const APP_URL = process.env.HRDB_E2E_DATABASE_URL;
const ADMIN_URL = process.env.HRDB_E2E_ADMIN_URL;
const LOGIN_URL = process.env.HRDB_E2E_LOGIN_URL;

function assertThrowaway(raw: string, role: string): void {
  const u = new URL(raw);
  if (u.hostname !== '127.0.0.1' || u.port === '5433' || u.port === '' || u.pathname !== '/hrdb_e2e' || decodeURIComponent(u.username) !== role) {
    throw new Error(`refusing to run QA tests against ${u.hostname}:${u.port}${u.pathname} as ${u.username}`);
  }
}

const ORIGIN = 'http://localhost:5173';
const id = (n: string) => `eeeeeeee-0000-4000-8000-${n.padStart(12, '0')}`;
const ID = {
  admin: id('1'), admin2: id('2'),
  teamA: id('31'), edA: id('11'), mA1: id('12'), mA2: id('13'),
  teamB: id('32'), edB: id('21'), mB1: id('22'),
  edFree: id('41'), edFree2: id('42'), edFree3: id('43'), edOff: id('44'),
};

interface Session { token: string; csrf: string }
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const observed: Record<string, unknown> = {};

describe.skipIf(APP_URL === undefined || ADMIN_URL === undefined || LOGIN_URL === undefined)('Phase 2 QA gap tests (throwaway database)', () => {
  let app: App;
  let admin: pg.Client;
  const sessions = new Map<string, Session>();
  const q = async <R extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await admin.query<R>(sql, params)).rows;
  const num = async (sql: string, params: unknown[] = []) => Number((await q<{ n: string }>(sql, params))[0]!.n);

  async function signIn(userId: string, email: string): Promise<Session> {
    const res = await app.inject({
      method: 'POST', url: '/auth/google', headers: { origin: ORIGIN },
      payload: { credential: signIdToken({ email, sub: `qa-sub-${userId}` }) },
    });
    expect(res.statusCode, `sign-in ${email}: ${res.body}`).toBe(200);
    const s = { token: res.cookies.find((c) => c.name === 'hrdb_session')!.value, csrf: res.json().csrfToken as string };
    sessions.set(userId, s);
    return s;
  }
  const call = (who: string | Session, method: Method, url: string, payload?: unknown, extraHeaders: Record<string, string> = {}) => {
    const s = typeof who === 'string' ? sessions.get(who)! : who;
    return app.inject({
      method, url,
      headers: { cookie: `hrdb_session=${s.token}`, origin: ORIGIN, 'x-csrf-token': s.csrf, ...extraHeaders },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  };
  const code = (r: { statusCode: number; body: string }): [number, string | undefined] => {
    let c: string | undefined;
    try { c = (JSON.parse(r.body) as { error?: { code?: string } }).error?.code; } catch { c = undefined; }
    return [r.statusCode, c];
  };
  let phoneSeq = 9_300_000_000;
  const fresh = () => String(phoneSeq++);

  beforeAll(async () => {
    assertThrowaway(APP_URL!, 'hrdb_app');
    assertThrowaway(ADMIN_URL!, 'postgres');
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    const m11 = await q<{ ok: boolean }>(`SELECT to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL AS ok`);
    if (!m11[0]!.ok) throw new Error('the throwaway database needs migration 0011 applied');

    await q(`TRUNCATE hrdb_auth.sessions, public.status_history, public.contacts, public.uploads, public.hr_pitch, public.teams, public.users CASCADE`);
    await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
      ($1, 'QA:admin', 'qa-admin@svce.ac.in', 'admin', NULL, true),
      ($2, 'QA:admin2', 'qa-admin2@svce.ac.in', 'admin', NULL, true),
      ($3, 'QA:ed_a', 'qa-ed-a@svce.ac.in', 'ed', NULL, true),
      ($4, 'QA:ed_b', 'qa-ed-b@svce.ac.in', 'ed', NULL, true),
      ($5, 'QA:ed_free', 'qa-ed-free@svce.ac.in', 'ed', NULL, true),
      ($6, 'QA:ed_free2', 'qa-ed-free2@svce.ac.in', 'ed', NULL, true),
      ($7, 'QA:ed_free3', 'qa-ed-free3@svce.ac.in', 'ed', NULL, true),
      ($8, 'QA:ed_off', 'qa-ed-off@svce.ac.in', 'ed', NULL, false)`,
      [ID.admin, ID.admin2, ID.edA, ID.edB, ID.edFree, ID.edFree2, ID.edFree3, ID.edOff]);
    await q(`INSERT INTO public.teams (id, name, ed_id) VALUES ($1, 'QA team A', $2), ($3, 'QA team B', $4)`, [ID.teamA, ID.edA, ID.teamB, ID.edB]);
    await q(`UPDATE public.users SET team_id = $1 WHERE id = $2`, [ID.teamA, ID.edA]);
    await q(`UPDATE public.users SET team_id = $1 WHERE id = $2`, [ID.teamB, ID.edB]);
    await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
      ($1, 'QA:m_a1', 'qa-m-a1@svce.ac.in', 'member', $4, true),
      ($2, 'QA:m_a2', 'qa-m-a2@svce.ac.in', 'member', $4, true),
      ($3, 'QA:m_b1', 'qa-m-b1@svce.ac.in', 'member', $5, true)`, [ID.mA1, ID.mA2, ID.mB1, ID.teamA, ID.teamB]);

    app = await buildApp({ config: integrationConfig({ DATABASE_URL: APP_URL!, ...e2eLoginOverride() }), googleVerifier: testVerifier() });
    for (const [uid, email] of [[ID.admin, 'qa-admin@svce.ac.in'], [ID.edA, 'qa-ed-a@svce.ac.in'], [ID.edB, 'qa-ed-b@svce.ac.in'],
      [ID.mA1, 'qa-m-a1@svce.ac.in'], [ID.mA2, 'qa-m-a2@svce.ac.in'], [ID.mB1, 'qa-m-b1@svce.ac.in']] as const) {
      await signIn(uid, email);
    }
  });

  afterAll(async () => {
    if (process.env.HRDB_QA_OUT) writeFileSync(process.env.HRDB_QA_OUT, JSON.stringify(observed, null, 2));
    await app?.close();
    await admin?.end();
  });

  // ---------------------------------------------------------------------------------------------
  describe('Phase C: authorization', () => {
    const adminOnly = (): [Method, string, unknown][] => [
      ['GET', '/api/audit-log', undefined],
      ['POST', '/api/users', { name: 'QA:x', email: 'qa-x@svce.ac.in', role: 'member', teamId: ID.teamA }],
      ['PATCH', `/api/users/${ID.mA2}`, { name: 'QA:renamed' }],
      ['POST', '/api/teams', { name: 'QA team forbidden', edId: ID.edFree }],
      ['PATCH', `/api/teams/${ID.teamA}`, { name: 'QA team renamed' }],
      ['POST', '/api/admin-replacements', { outgoingAdminId: ID.admin2, replacementUserId: ID.mA2 }],
      ['GET', '/api/contacts/deleted', undefined],
      ['POST', '/api/contacts/export', { scope: 'all' }],
    ];
    const snapshot = async () => [
      await num('SELECT count(*) AS n FROM public.users'), await num('SELECT count(*) AS n FROM public.teams'),
      await num('SELECT count(*) AS n FROM public.audit_log'),
      await num(`SELECT count(*) AS n FROM public.users WHERE role = 'admin' AND is_active`),
      await num(`SELECT count(*) AS n FROM public.users WHERE name LIKE 'QA:renamed%'`),
    ];

    for (const role of ['member', 'ed'] as const) {
      it(`a ${role} is refused every admin-only operation (403/404), and nothing changes`, async () => {
        const who = role === 'member' ? ID.mA1 : ID.edA;
        const before = await snapshot();
        const seen: Record<string, [number, string | undefined]> = {};
        for (const [method, url, body] of adminOnly()) {
          const r = await call(who, method, url, body);
          seen[`${method} ${url}`] = code(r);
          expect([403, 404], `${role} ${method} ${url}: ${r.body}`).toContain(r.statusCode);
        }
        observed[`C.adminOnly.${role}`] = seen;
        const after = await snapshot();
        // audit_log may only grow by refused-sign-in rows, never here: compare everything.
        expect(after).toEqual(before);
      });
    }

    it('identity comes only from the session: ids in headers, query, body and cookies are ignored (0011)', async () => {
      const forged = { 'x-user-id': ID.admin, 'x-hrdb-user-id': ID.admin, 'x-forwarded-user': 'qa-admin@svce.ac.in' };
      const s = sessions.get(ID.mA1)!;
      const r = await app.inject({
        method: 'GET', url: `/api/users?userId=${ID.admin}&role=admin`,
        headers: { cookie: `hrdb_session=${s.token}; app.user_id=${ID.admin}; user_id=${ID.admin}`, origin: ORIGIN, ...forged },
      });
      observed['C.forgedIdentity.GET /api/users'] = code(r);
      // A member only ever sees themselves: a filter naming someone else narrows to nothing, or is refused.
      if (r.statusCode === 200) {
        const ids = (r.json().items as { id: string }[]).map((u) => u.id);
        expect(ids.every((x) => x === ID.mA1)).toBe(true);
      } else {
        expect(r.statusCode).toBe(400);
      }
      const me = await app.inject({ method: 'GET', url: '/auth/session', headers: { cookie: `hrdb_session=${s.token}`, ...forged } });
      expect(me.statusCode).toBe(200);
      expect(me.json().user.id).toBe(ID.mA1);
      expect(me.json().user.role).toBe('member');
      // A body that names another user as creator or owner is refused, never silently honoured.
      const c = await call(ID.mA1, 'POST', '/api/contacts', { hrName: 'QA HR', company: 'QA Co', phone: fresh(), createdBy: ID.admin });
      expect(c.statusCode).toBe(400);
      const o = await call(ID.mA1, 'POST', '/api/contacts', { hrName: 'QA HR', company: 'QA Co', phone: fresh(), ownerId: ID.mA2 });
      observed['C.memberOwnerOther'] = code(o);
      expect([403, 422]).toContain(o.statusCode);
    });

    it('invalid, missing or tampered session tokens are 401', async () => {
      const s = sessions.get(ID.mA1)!;
      const cases: Record<string, Record<string, string>> = {
        none: {},
        empty: { cookie: 'hrdb_session=' },
        garbage: { cookie: 'hrdb_session=not-a-token' },
        tampered: { cookie: `hrdb_session=${s.token.slice(0, -2)}${s.token.endsWith('AA') ? 'BB' : 'AA'}` },
      };
      const seen: Record<string, number> = {};
      for (const [name, headers] of Object.entries(cases)) {
        const r = await app.inject({ method: 'GET', url: '/api/contacts', headers });
        seen[name] = r.statusCode;
        expect(r.statusCode, name).toBe(401);
      }
      observed['C.badTokens'] = seen;
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Phase D: user management', () => {
    const post = (body: Record<string, unknown>) => call(ID.admin, 'POST', '/api/users', body);

    it('email: only lower-cased @svce.ac.in addresses; look-alikes and other domains are 400', async () => {
      const bad = ['qa@gmail.com', 'qa@svce.ac.in.evil.com', 'qa@sub.svce.ac.in', 'qa@svce.ac.inx', 'not-an-email', 'qa @svce.ac.in', 'qa@svce.ac.in@svce.ac.in', ''];
      const seen: Record<string, [number, string | undefined]> = {};
      for (const email of bad) {
        const r = await post({ name: 'QA:bad', email, role: 'member', teamId: ID.teamA });
        seen[email || '(empty)'] = code(r);
        expect(r.statusCode, email).toBe(400);
      }
      observed['D.badEmails'] = seen;
      const ok = await post({ name: '  QA:norm  ', email: '  QA.Norm@SVCE.AC.IN ', role: 'member', teamId: ID.teamA });
      expect(ok.statusCode, ok.body).toBe(201);
      expect(ok.json()).toMatchObject({ email: 'qa.norm@svce.ac.in', name: 'QA:norm', role: 'member' });
      const dup = await post({ name: 'QA:dup', email: 'QA.NORM@svce.ac.in', role: 'member', teamId: ID.teamA });
      expect(code(dup)).toEqual([409, 'email_taken']);
    });

    it('name: blank or over 150 characters is 400', async () => {
      const blank = await post({ name: '   ', email: 'qa-blank@svce.ac.in', role: 'member', teamId: ID.teamA });
      const long = await post({ name: 'x'.repeat(151), email: 'qa-long@svce.ac.in', role: 'member', teamId: ID.teamA });
      const nul = await post({ name: null, email: 'qa-nullname@svce.ac.in', role: 'member', teamId: ID.teamA });
      observed['D.names'] = { blank: code(blank), long: code(long), null: code(nul) };
      expect(blank.statusCode).toBe(400);
      expect(long.statusCode).toBe(400);
    });

    it('Add User cannot create an admin; an ED joins a team only by being made its ED', async () => {
      const adm = await post({ name: 'QA:wannabe', email: 'qa-wannabe@svce.ac.in', role: 'admin' });
      const edTeam = await post({ name: 'QA:ed with team', email: 'qa-ed-team@svce.ac.in', role: 'ed', teamId: ID.teamA });
      const edNoTeam = await post({ name: 'QA:ed no team', email: 'qa-ed-noteam@svce.ac.in', role: 'ed' });
      const memberNoTeam = await post({ name: 'QA:member no team', email: 'qa-m-noteam@svce.ac.in', role: 'member' });
      observed['D.roles'] = { admin: code(adm), edWithTeam: code(edTeam), edNoTeam: code(edNoTeam), memberNoTeam: code(memberNoTeam) };
      expect(adm.statusCode).toBe(409);
      expect(edTeam.statusCode).toBeGreaterThanOrEqual(400);
      expect(edNoTeam.statusCode).toBe(201);
      expect(await num(`SELECT count(*) AS n FROM public.users WHERE role = 'admin' AND is_active`)).toBe(2);
    });

    it('an admin cannot demote, deactivate or give a team to themselves or the other admin; two remain', async () => {
      const seen: Record<string, [number, string | undefined]> = {};
      for (const [label, target, body] of [
        ['self deactivate', ID.admin, { isActive: false }], ['self demote', ID.admin, { role: 'member' }],
        ['self team', ID.admin, { teamId: ID.teamA }], ['other deactivate', ID.admin2, { isActive: false }],
        ['other demote', ID.admin2, { role: 'ed' }], ['other team', ID.admin2, { teamId: ID.teamA }],
        ['promote member', ID.mA2, { role: 'admin' }],
      ] as const) {
        const r = await call(ID.admin, 'PATCH', `/api/users/${target}`, body);
        seen[label] = code(r);
        expect(r.statusCode, `${label}: ${r.body}`).toBeGreaterThanOrEqual(400);
      }
      observed['D.adminProtection'] = seen;
      const admins = await q<{ id: string; team: string | null }>(`SELECT id::text, team_id::text AS team FROM public.users WHERE role = 'admin' AND is_active ORDER BY id`);
      expect(admins).toEqual([{ id: ID.admin, team: null }, { id: ID.admin2, team: null }]);
    });

    it('deactivation ends the user\'s sessions at once; reactivation works and needs a new sign-in', async () => {
      const old = sessions.get(ID.mA2)!;
      expect((await call(old, 'GET', '/api/contacts')).statusCode).toBe(200);
      const off = await call(ID.admin, 'PATCH', `/api/users/${ID.mA2}`, { isActive: false });
      expect(off.statusCode, off.body).toBe(200);
      expect((await call(old, 'GET', '/api/contacts')).statusCode).toBe(401);
      const revoked = await q<{ r: string | null }>(`SELECT revoked_reason AS r FROM hrdb_auth.sessions WHERE user_id = $1`, [ID.mA2]);
      observed['D.revokeReasons'] = revoked.map((x) => x.r);
      expect(revoked.length).toBeGreaterThan(0);
      expect(revoked.every((x) => x.r !== null)).toBe(true);
      // An inactive user cannot sign in.
      const denied = await app.inject({ method: 'POST', url: '/auth/google', headers: { origin: ORIGIN }, payload: { credential: signIdToken({ email: 'qa-m-a2@svce.ac.in', sub: `qa-sub-${ID.mA2}` }) } });
      expect(code(denied)).toEqual([403, 'account_inactive']);
      const on = await call(ID.admin, 'PATCH', `/api/users/${ID.mA2}`, { isActive: true });
      observed['D.reactivate'] = code(on);
      expect(on.statusCode, on.body).toBe(200);
      expect((await call(old, 'GET', '/api/contacts')).statusCode).toBe(401);
      await signIn(ID.mA2, 'qa-m-a2@svce.ac.in');
      expect((await call(ID.mA2, 'GET', '/api/contacts')).statusCode).toBe(200);
    });

    it('user details are hidden outside the caller\'s scope (404)', async () => {
      expect((await call(ID.edA, 'GET', `/api/users/${ID.mB1}`)).statusCode).toBe(404);
      expect((await call(ID.mA1, 'GET', `/api/users/${ID.mA2}`)).statusCode).toBe(404);
      expect((await call(ID.mA1, 'GET', `/api/users/${ID.admin}`)).statusCode).toBe(404);
      expect((await call(ID.admin, 'GET', `/api/users/${ID.mB1}`)).statusCode).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Phase E: team management', () => {
    let teamX = '';

    it('name validation: blank or over 100 characters is 400', async () => {
      const blank = await call(ID.admin, 'POST', '/api/teams', { name: '  ', edId: ID.edFree });
      const long = await call(ID.admin, 'POST', '/api/teams', { name: 'T'.repeat(101), edId: ID.edFree });
      observed['E.names'] = { blank: code(blank), long: code(long) };
      expect(blank.statusCode).toBe(400);
      expect(long.statusCode).toBe(400);
    });

    it('ED eligibility: only an active ED who leads no team; nothing is created otherwise', async () => {
      const t0 = await num('SELECT count(*) AS n FROM public.teams');
      const seen: Record<string, [number, string | undefined]> = {};
      for (const [label, edId] of [['inactive ED', ID.edOff], ['member', ID.mA1], ['admin', ID.admin], ['ED of another team', ID.edA],
        ['unknown id', id('999')]] as const) {
        const r = await call(ID.admin, 'POST', '/api/teams', { name: `QA team ${label}`, edId });
        seen[label] = code(r);
        expect(r.statusCode, `${label}: ${r.body}`).toBeGreaterThanOrEqual(400);
        expect(r.statusCode).toBeLessThan(500);
      }
      observed['E.edEligibility'] = seen;
      expect(await num('SELECT count(*) AS n FROM public.teams')).toBe(t0);
    });

    it('create: the ED is attached to the team in the same step', async () => {
      const r = await call(ID.admin, 'POST', '/api/teams', { name: 'QA Team X', edId: ID.edFree });
      expect(r.statusCode, r.body).toBe(201);
      teamX = r.json().id as string;
      const ed = await q<{ t: string }>('SELECT team_id::text AS t FROM public.users WHERE id = $1', [ID.edFree]);
      expect(ed[0]!.t).toBe(teamX);
    });

    it('duplicate names are refused ignoring capitals and whitespace (QA-02); the stored name keeps its capitals', async () => {
      const t0 = await num('SELECT count(*) AS n FROM public.teams');
      const variants = ['QA Team X', 'qa team x', 'QA TEAM X', '  QA Team X  ', 'QA  Team X', '\tqa team x\n'];
      const seen: Record<string, [number, string | undefined]> = {};
      for (const name of variants) {
        const r = await call(ID.admin, 'POST', '/api/teams', { name, edId: ID.edFree2 });
        seen[JSON.stringify(name)] = code(r);
        expect(code(r), JSON.stringify(name)).toEqual([409, 'team_name_taken']);
      }
      observed['E.duplicateNames'] = seen;
      expect(await num('SELECT count(*) AS n FROM public.teams')).toBe(t0);
      expect(await q('SELECT name FROM public.teams WHERE id = $1', [teamX])).toEqual([{ name: 'QA Team X' }]);
      // Renames: another team's name in any case is refused; a team may change the capitals of its own name.
      const clash = await call(ID.admin, 'PATCH', `/api/teams/${ID.teamA}`, { name: ' qa TEAM x ' });
      expect(code(clash)).toEqual([409, 'team_name_taken']);
      expect(await q('SELECT name FROM public.teams WHERE id = $1', [ID.teamA])).toEqual([{ name: 'QA team A' }]);
      const own = await call(ID.admin, 'PATCH', `/api/teams/${ID.teamA}`, { name: '  QA Team A  ' });
      expect(own.statusCode, own.body).toBe(200);
      expect(own.json().name).toBe('QA Team A');
    });

    it('two concurrent creates of the same name in different capitals: exactly one succeeds (QA-02)', async () => {
      const t0 = await num('SELECT count(*) AS n FROM public.teams');
      const [r1, r2] = await Promise.all([
        call(ID.admin, 'POST', '/api/teams', { name: 'QA Race Team', edId: ID.edFree2 }),
        call(ID.admin, 'POST', '/api/teams', { name: ' qa RACE   team ', edId: ID.edFree3 }),
      ]);
      const outcomes = [code(r1), code(r2)].map(([st, c]) => (st === 201 ? 'created' : `${st} ${c}`)).sort();
      observed['E.concurrentDuplicate'] = outcomes;
      expect(outcomes).toEqual(['409 team_name_taken', 'created']);
      expect(await num(`SELECT count(*) AS n FROM public.teams WHERE lower(btrim(regexp_replace(name, '\\s+', ' ', 'g'))) = 'qa race team'`)).toBe(1);
      expect(await num('SELECT count(*) AS n FROM public.teams')).toBe(t0 + 1);
      // The refused request changed nothing: its ED is still free.
      expect(await num(`SELECT count(*) AS n FROM public.users WHERE id = ANY($1::uuid[]) AND team_id IS NULL`, [[ID.edFree2, ID.edFree3]])).toBe(1);
    });

    it('ED reassignment moves the team to the new ED and frees the old one (C4)', async () => {
      // Use whichever free ED is still unassigned after the duplicate test.
      const free = await q<{ id: string }>(`SELECT id::text FROM public.users WHERE role = 'ed' AND is_active AND team_id IS NULL ORDER BY id LIMIT 1`);
      expect(free.length).toBe(1);
      const r = await call(ID.admin, 'PATCH', `/api/teams/${teamX}`, { edId: free[0]!.id });
      expect(r.statusCode, r.body).toBe(200);
      const rows = await q<{ id: string; t: string | null }>('SELECT id::text, team_id::text AS t FROM public.users WHERE id = ANY($1::uuid[]) ORDER BY id', [[ID.edFree, free[0]!.id]]);
      expect(rows).toEqual([{ id: ID.edFree, t: null }, { id: free[0]!.id, t: teamX }].sort((a, b) => a.id.localeCompare(b.id)));
    });

    it('a team\'s ED cannot be deactivated or demoted while leading it; teams cannot be deleted (no route)', async () => {
      const off = await call(ID.admin, 'PATCH', `/api/users/${ID.edA}`, { isActive: false });
      const demote = await call(ID.admin, 'PATCH', `/api/users/${ID.edA}`, { role: 'member' });
      const del = await call(ID.admin, 'DELETE', `/api/teams/${teamX}`);
      observed['E.edLocked'] = { deactivate: code(off), demote: code(demote), deleteTeam: code(del) };
      expect(off.statusCode).toBe(409);
      expect(demote.statusCode).toBeGreaterThanOrEqual(400);
      expect(del.statusCode).toBe(404);
      expect(await num('SELECT count(*) AS n FROM public.teams WHERE id = $1', [teamX])).toBe(1);
    });

    it('a team holds at most 14 active members (Q-17)', async () => {
      let created = 0;
      let refusal: [number, string | undefined] | null = null;
      for (let i = 1; i <= 15; i++) {
        const r = await call(ID.admin, 'POST', '/api/users', { name: `QA:cap ${i}`, email: `qa-cap-${i}@svce.ac.in`, role: 'member', teamId: teamX });
        if (r.statusCode === 201) created++;
        else { refusal = code(r); break; }
      }
      observed['E.memberCap'] = { created, refusal };
      expect(created).toBe(14);
      expect(refusal?.[0]).toBeGreaterThanOrEqual(400);
      expect(await num(`SELECT count(*) AS n FROM public.users WHERE team_id = $1 AND role = 'member' AND is_active`, [teamX])).toBe(14);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Phase F: contacts', () => {
    const STATUSES = ['Not contacted', 'Email sent', 'Awaiting response', 'Call postponed', 'Accepted invite',
      'Called declined', 'Emailed declined', 'Wrong number', 'Not reachable'];
    const version = async (cid: string) => (await q<{ v: number }>('SELECT version AS v FROM public.contacts WHERE id = $1', [cid]))[0]!.v;

    it('a member can move a contact through every non-admin status in any order; each change is in the history', async () => {
      const c = await call(ID.mA1, 'POST', '/api/contacts', { hrName: 'QA HR', company: 'QA Co', phone: fresh() });
      expect(c.statusCode, c.body).toBe(201);
      const cid = c.json().id as string;
      const order = [...STATUSES.slice(1), ...STATUSES.slice(0, 1), 'Wrong number', 'Email sent'];
      for (const s of order) {
        const r = await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { version: await version(cid), status: s });
        expect(r.statusCode, `${s}: ${r.body}`).toBe(200);
      }
      const hist = await call(ID.mA1, 'GET', `/api/contacts/${cid}/history`);
      const entries = hist.json().items as { oldStatus: string | null; newStatus: string }[];
      observed['F.historyEntries'] = { changes: order.length, entries: entries.length };
      expect(entries.slice(-order.length).map((e) => e.newStatus)).toEqual(order);
      const bl = await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { version: await version(cid), status: 'Blacklisted' });
      expect(code(bl)).toEqual([403, 'blacklist_admin_only']);
      const blA = await call(ID.admin, 'PATCH', `/api/contacts/${cid}`, { version: await version(cid), status: 'Blacklisted' });
      expect(blA.statusCode).toBe(200);
      const unbl = await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { version: await version(cid), status: 'Email sent' });
      observed['F.memberUnblacklist'] = code(unbl);
      expect(unbl.statusCode).toBe(403);
    });

    it('field validation: every bad value is a 400 and nothing is stored', async () => {
      const c0 = await num('SELECT count(*) AS n FROM public.contacts');
      const base = { hrName: 'QA HR', company: 'QA Co' };
      const cases: Record<string, Record<string, unknown>> = {
        'phone too short': { ...base, phone: '12345' },
        'phone landline-like': { ...base, phone: '0441234567' },
        'phone letters': { ...base, phone: '98765abcde' },
        'phone US': { ...base, phone: '+1 202 555 0123' },
        'email invalid': { ...base, phone: fresh(), email: 'not-an-email' },
        'hrCount 0': { ...base, phone: fresh(), hrCount: 0 },
        'hrCount 10001': { ...base, phone: fresh(), hrCount: 10_001 },
        'followUpDate impossible': { ...base, phone: fresh(), followUpDate: '2026-02-30' },
        'interviewMode other': { ...base, phone: fresh(), interviewMode: 'Hybrid' },
        'transport other': { ...base, phone: fresh(), transport: 'Bus' },
        'unknown field teamId': { ...base, phone: fresh(), teamId: ID.teamB },
        'hrName blank': { hrName: '  ', company: 'QA Co', phone: fresh() },
        'company missing': { hrName: 'QA HR', phone: fresh() },
        'status unknown': { ...base, phone: fresh(), status: 'Hired' },
      };
      const seen: Record<string, [number, string | undefined]> = {};
      for (const [label, body] of Object.entries(cases)) {
        const r = await call(ID.mA1, 'POST', '/api/contacts', body);
        seen[label] = code(r);
        expect(r.statusCode, `${label}: ${r.body}`).toBe(400);
      }
      observed['F.validation'] = seen;
      expect(await num('SELECT count(*) AS n FROM public.contacts')).toBe(c0);
    });

    it('a contact\'s team follows its owner: reassigning across teams changes who can see it', async () => {
      const c = await call(ID.mA1, 'POST', '/api/contacts', { hrName: 'QA HR move', company: 'QA Co', phone: fresh() });
      const cid = c.json().id as string;
      expect((await call(ID.edA, 'GET', `/api/contacts/${cid}`)).statusCode).toBe(200);
      expect((await call(ID.edB, 'GET', `/api/contacts/${cid}`)).statusCode).toBe(404);
      const mv = await call(ID.admin, 'POST', `/api/contacts/${cid}/reassign`, { ownerId: ID.mB1 });
      observed['F.adminReassignAcrossTeams'] = code(mv);
      expect(mv.statusCode, mv.body).toBe(200);
      expect((await call(ID.edA, 'GET', `/api/contacts/${cid}`)).statusCode).toBe(404);
      expect((await call(ID.edB, 'GET', `/api/contacts/${cid}`)).statusCode).toBe(200);
      expect((await call(ID.mA1, 'GET', `/api/contacts/${cid}`)).statusCode).toBe(404);
      const listB = await call(ID.admin, 'GET', `/api/contacts?teamId=${ID.teamB}`);
      expect((listB.json().items as { id: string }[]).some((x) => x.id === cid)).toBe(true);
      const listA = await call(ID.admin, 'GET', `/api/contacts?teamId=${ID.teamA}`);
      expect((listA.json().items as { id: string }[]).some((x) => x.id === cid)).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Phase G: CSV import edge cases (member importing for themselves)', () => {
    const prev = (csv: string, fileName = 'qa.csv') => call(ID.mB1, 'POST', '/api/contacts/import/preview', { csv, fileName });
    const counts = async () => [
      await num('SELECT count(*) AS n FROM public.contacts'), await num('SELECT count(*) AS n FROM public.uploads'),
      await num('SELECT count(*) AS n FROM public.audit_log'),
    ];
    let before: number[] = [];
    beforeAll(async () => { before = await counts(); });

    it('file-level problems refuse the whole file: empty, header only, missing required column, duplicate column, malformed quotes', async () => {
      const cases: Record<string, string> = {
        empty: '',
        'header only': 'hr_name,phone,company\n',
        'missing phone column': 'hr_name,company\nQA HR,QA Co\n',
        'missing company column': `hr_name,phone\nQA HR,${fresh()}\n`,
        'duplicate column': `hr_name,phone,phone,company\nQA HR,${fresh()},${fresh()},QA Co\n`,
        'unterminated quote': `hr_name,phone,company\n"QA HR,${fresh()},QA Co\n`,
        'text after closing quote': `hr_name,phone,company\n"QA HR"x,${fresh()},QA Co\n`,
        'only blank lines': '\n\n\n',
      };
      const seen: Record<string, [number, string | undefined]> = {};
      for (const [label, csv] of Object.entries(cases)) {
        const r = await prev(csv);
        seen[label] = code(r);
        if (label === 'header only') {
          expect([200, 422], `${label}: ${r.body}`).toContain(r.statusCode);
          if (r.statusCode === 200) expect(r.json().totals.rows).toBe(0);
        } else {
          expect([400, 422], `${label}: ${r.body}`).toContain(r.statusCode);
        }
      }
      observed['G.fileLevel'] = seen;
    });

    it('row rules: each invalid value makes only its row invalid, naming the column, never echoing the value', async () => {
      const p = () => fresh();
      const rows = [
        `QA ok,${p()},qa-ok@example.com,QA Co,Online,2,Own,Yes,Chennai`,
        `,${p()},,QA Co,,,,,`,                            // hr_name missing
        `QA nocompany,${p()},,,,,,,`,                     // company missing
        `QA nophone,,,QA Co,,,,,`,                        // phone missing
        `QA badphone,12345,,QA Co,,,,,`,
        `QA bademail,${p()},not-an-email,QA Co,,,,,`,
        `QA badmode,${p()},,QA Co,Hybrid,,,,`,
        `QA badtransport,${p()},,QA Co,,,Bus,,`,
        `QA badintern,${p()},,QA Co,,,,Maybe,`,
        `QA badcount,${p()},,QA Co,,0,,,`,
        `QA bigcount,${p()},,QA Co,,10001,,,`,
        `${'N'.repeat(151)},${p()},,QA Co,,,,,`,           // hr_name too long
        `QA caseenum,${p()},,QA Co,offline,1,required,no,`, // enums are case-insensitive
      ];
      const csv = ['hr_name,phone,email,company,interview_mode,hr_count,transport,internship,address', ...rows].join('\n');
      const r = await prev(csv);
      expect(r.statusCode, r.body).toBe(200);
      const body = r.json() as { totals: Record<string, number>; rows: { row: number; status: string; errors: { field: string; code: string }[] }[] };
      const byRow = Object.fromEntries(body.rows.map((x) => [x.row, [x.status, x.errors.map((e) => `${e.field}:${e.code}`).join('|')]]));
      observed['G.rowRules'] = byRow;
      expect(body.totals).toMatchObject({ rows: 13, new: 2, invalid: 11 });
      expect(byRow[2]![0]).toBe('new');
      expect(byRow[3]![1]).toBe('hr_name:required');
      expect(byRow[4]![1]).toBe('company:required');
      expect(byRow[5]![1]).toBe('phone:required');
      expect(byRow[6]![1]).toBe('phone:invalid_phone');
      expect(byRow[7]![1]).toBe('email:invalid_email');
      expect(byRow[8]![1]).toBe('interview_mode:invalid_choice');
      expect(byRow[9]![1]).toBe('transport:invalid_choice');
      expect(byRow[10]![1]).toBe('internship:invalid_choice');
      expect(byRow[11]![1]).toBe('hr_count:invalid_number');
      expect(byRow[12]![1]).toBe('hr_count:invalid_number');
      expect(byRow[13]![1]).toBe('hr_name:too_long');
      expect(byRow[14]![0]).toBe('new');
      expect(r.body).not.toContain('not-an-email');
      expect(r.body).not.toContain('Hybrid');
    });

    it('duplicates: within the file (first row wins, by phone or email) and already in HRDB', async () => {
      const a = fresh(); const b = fresh();
      const existing = await call(ID.mA1, 'POST', '/api/contacts', { hrName: 'QA existing', company: 'QA Co', phone: fresh(), email: 'qa-existing@example.com' });
      const ex = existing.json() as { phone: string };
      const csv = ['hr_name,phone,email,company',
        `QA one,${a},qa-dup@example.com,QA Co`, `QA one again,+91 ${a},,QA Co`, `QA same email,${b},QA-DUP@example.com,QA Co`,
        `QA theirs,${ex.phone},,QA Co`, `QA theirs email,${fresh()},qa-existing@example.com,QA Co`].join('\r\n');
      const r = await prev(csv);
      const body = r.json() as { totals: Record<string, number>; rows: { row: number; status: string; duplicateOfRow: number | null }[] };
      observed['G.duplicates'] = body.rows.map((x) => [x.row, x.status, x.duplicateOfRow]);
      expect(body.rows.map((x) => x.status)).toEqual(['new', 'duplicate_in_file', 'duplicate_in_file', 'already_in_hrdb', 'already_in_hrdb']);
      expect(body.rows[1]!.duplicateOfRow).toBe(2);
      expect(body.rows[2]!.duplicateOfRow).toBe(2);
    });

    it('encoding: a UTF-8 BOM, accents and Tamil are fine; mis-decoded text (U+FFFD, C1 controls) refuses the whole file (QA-01)', async () => {
      const bom = await prev(`\uFEFFhr_name,phone,company\nசெயற்கை HR,${fresh()},QA Co\nRené Dupont,${fresh()},Société Générale\n`);
      expect(bom.statusCode, bom.body).toBe(200);
      expect(bom.json().totals.new).toBe(2);
      expect(bom.json().rows.map((r: { hrName: string }) => r.hrName)).toEqual(['செயற்கை HR', 'René Dupont']);
      const mojibake = await prev(`hr_name,phone,company\nQA ok,${fresh()},QA Co\nCaf\uFFFD HR,${fresh()},Soci\uFFFDt\uFFFD\n`);
      const c1 = await prev(`hr_name,phone,company\nRen\u0092s HR,${fresh()},QA Co\n`);
      observed['G.replacementCharacter'] = { fffd: code(mojibake), c1: code(c1) };
      expect(code(mojibake)).toEqual([422, 'invalid_encoding']);
      expect(mojibake.json().error.message).toContain('line 3');
      expect(mojibake.body).not.toContain('Caf');
      expect(code(c1)).toEqual([422, 'invalid_encoding']);
    });

    it('row limit: 5,000 data rows are accepted; 5,001 refuse the whole file', async () => {
      const make = (n: number) => {
        const lines = ['hr_name,phone,company'];
        for (let i = 0; i < n; i++) lines.push(`QA bulk ${i},${7_000_000_000 + i},QA Bulk Co`);
        return lines.join('\n');
      };
      const ok = await prev(make(5000), 'bulk5000.csv');
      expect(ok.statusCode, ok.body.slice(0, 300)).toBe(200);
      expect(ok.json().totals).toMatchObject({ rows: 5000, new: 5000 });
      const over = await prev(make(5001), 'bulk5001.csv');
      observed['G.rowLimit'] = { at5000: ok.statusCode, at5001: code(over) };
      expect([400, 422]).toContain(over.statusCode);
    });

    it('no preview saved anything: contacts, uploads and audit are unchanged', async () => {
      const [c, u, a] = await counts();
      // The duplicates test created one contact directly (not through a preview).
      expect([c, u, a]).toEqual([before[0]! + 1, before[1]!, before[2]!]);
    });

    it('commit: only valid new rows are imported, in one step, with an upload record and an audit event', async () => {
      const p1 = fresh(); const p2 = fresh();
      const csv = `hr_name,phone,company,interview_mode\nQA c1,${p1},QA Co,Online\nQA c2,${p2},QA Co,\nQA bad,1,QA Co,\nQA dup,${p1},QA Co,\n`;
      const pv = await prev(csv, 'commit.csv');
      expect(pv.json().totals).toMatchObject({ rows: 4, new: 2, invalid: 1, duplicateInFile: 1 });
      const [c0] = await counts();
      const r = await call(ID.mB1, 'POST', '/api/contacts/import', { csv, fileName: 'commit.csv', token: pv.json().token, importKey: 'eeeeeeee-1111-4111-8111-000000000001' });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ replayed: false, rowsTotal: 4, rowsAdded: 2, rowsSkipped: 2 });
      expect(await num('SELECT count(*) AS n FROM public.contacts')).toBe(c0! + 2);
      const owners = await q<{ o: string }>('SELECT DISTINCT owner_id::text AS o FROM public.contacts WHERE phone = ANY($1::text[])', [[p1, p2]]);
      expect(owners).toEqual([{ o: ID.mB1 }]);
      const ev = await q<{ actor: string; session: boolean }>(`SELECT actor_id::text AS actor, session_id IS NOT NULL AS session FROM public.audit_log WHERE action = 'contacts.imported' AND entity_id = $1`, [r.json().uploadId]);
      expect(ev).toEqual([{ actor: ID.mB1, session: true }]);
    });
    it('commit: accented and non-Latin names are stored exactly as sent (QA-01 regression)', async () => {
      const names = [['René Dupont', 'Société Générale'], ['Zoë Müller', 'Crème Brûlée Pvt Ltd'], ['செயற்கை நுண்ணறிவு', 'தமிழ் நிறுவனம்'], ['राहुल शर्मा', 'भारत लिमिटेड']];
      const phones = names.map(() => fresh());
      const csv = '\uFEFFhr_name,phone,company\r\n' + names.map(([n, c], k) => `${n},${phones[k]},${c}`).join('\r\n') + '\r\n';
      const pv = await prev(csv, 'accents.csv');
      expect(pv.statusCode, pv.body).toBe(200);
      const r = await call(ID.mB1, 'POST', '/api/contacts/import', { csv, fileName: 'accents.csv', token: pv.json().token, importKey: 'eeeeeeee-1111-4111-8111-000000000002' });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().rowsAdded).toBe(4);
      const stored = await q<{ hr_name: string; company: string }>('SELECT hr_name, company FROM public.contacts WHERE phone = ANY($1::text[]) ORDER BY array_position($1::text[], phone)', [phones]);
      expect(stored.map((x) => [x.hr_name, x.company])).toEqual(names);
      expect(await num(`SELECT count(*) AS n FROM public.contacts WHERE hr_name ~ '[\uFFFD\u0080-\u009F]' OR company ~ '[\uFFFD\u0080-\u009F]'`)).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Phase I: HR pitch', () => {
    it('starts empty; validation; ordering by display order then title; duplicates refused', async () => {
      const empty = await call(ID.mA1, 'GET', '/api/hr-pitch');
      expect(empty.json().items).toEqual([]);
      const bad: Record<string, Record<string, unknown>> = {
        'blank title': { sectionTitle: '  ', body: 'b' }, 'title 201': { sectionTitle: 'T'.repeat(201), body: 'b' },
        'blank body': { sectionTitle: 'QA t', body: '   ' }, 'body 20001': { sectionTitle: 'QA t', body: 'b'.repeat(20_001) },
        'order -1': { sectionTitle: 'QA t', body: 'b', displayOrder: -1 }, 'order 10001': { sectionTitle: 'QA t', body: 'b', displayOrder: 10_001 },
        'order 1.5': { sectionTitle: 'QA t', body: 'b', displayOrder: 1.5 }, 'unknown field': { sectionTitle: 'QA t', body: 'b', updatedBy: ID.mA1 },
      };
      const seen: Record<string, [number, string | undefined]> = {};
      for (const [label, body] of Object.entries(bad)) {
        const r = await call(ID.admin, 'POST', '/api/hr-pitch', body);
        seen[label] = code(r);
        expect(r.statusCode, label).toBe(400);
      }
      observed['I.validation'] = seen;
      for (const [t, o] of [['QA B', 2], ['QA Z', 1], ['QA A', 1]] as const) {
        expect((await call(ID.admin, 'POST', '/api/hr-pitch', { sectionTitle: t, body: `Synthetic text ${t}`, displayOrder: o })).statusCode).toBe(201);
      }
      const list = await call(ID.mB1, 'GET', '/api/hr-pitch');
      expect((list.json().items as { sectionTitle: string }[]).map((s) => s.sectionTitle)).toEqual(['QA A', 'QA Z', 'QA B']);
      const dup = await call(ID.admin, 'POST', '/api/hr-pitch', { sectionTitle: 'QA A', body: 'again' });
      expect(code(dup)).toEqual([409, 'pitch_section_exists']);
    });

    it('who may write: admins only (Phase 2 decision); members and EDs can read but every write is 403 and nothing changes', async () => {
      const sec = (await call(ID.mA1, 'GET', '/api/hr-pitch')).json().items.find((x: { sectionTitle: string }) => x.sectionTitle === 'QA A') as { id: string };
      const before = await q('SELECT id, section_title, body, display_order, updated_at FROM public.hr_pitch ORDER BY id');
      const audit0 = await num(`SELECT count(*) AS n FROM public.audit_log WHERE action LIKE 'pitch.%'`);
      const seen: Record<string, [number, string | undefined][]> = {};
      for (const [label, who] of [['member', ID.mA1], ['edA', ID.edA], ['edB', ID.edB]] as const) {
        expect((await call(who, 'GET', '/api/hr-pitch')).statusCode).toBe(200);
        seen[label] = [
          code(await call(who, 'POST', '/api/hr-pitch', { sectionTitle: `QA ${label}`, body: 'x' })),
          code(await call(who, 'PATCH', `/api/hr-pitch/${sec.id}`, { body: 'changed by a non-admin' })),
          code(await call(who, 'DELETE', `/api/hr-pitch/${sec.id}`)),
        ];
        expect(seen[label], label).toEqual([[403, 'forbidden'], [403, 'forbidden'], [403, 'forbidden']]);
      }
      observed['I.writers'] = seen;
      expect(await q('SELECT id, section_title, body, display_order, updated_at FROM public.hr_pitch ORDER BY id')).toEqual(before);
      expect(await num(`SELECT count(*) AS n FROM public.audit_log WHERE action LIKE 'pitch.%'`)).toBe(audit0);
    });

    it('every pitch change is audited with the acting user and session', async () => {
      const sec = (await call(ID.mA1, 'GET', '/api/hr-pitch')).json().items.find((s: { sectionTitle: string }) => s.sectionTitle === 'QA Z') as { id: string };
      expect((await call(ID.admin, 'PATCH', `/api/hr-pitch/${sec.id}`, { body: 'Synthetic edited text' })).statusCode).toBe(200);
      expect((await call(ID.admin, 'DELETE', `/api/hr-pitch/${sec.id}`)).statusCode).toBeLessThan(300);
      const ev = await q<{ action: string; actor: string | null; session: boolean }>(
        `SELECT action, actor_id::text AS actor, session_id IS NOT NULL AS session FROM public.audit_log WHERE entity_id = $1 ORDER BY id`, [sec.id]);
      expect(ev).toEqual([
        { action: 'pitch.section_created', actor: ID.admin, session: true },
        { action: 'pitch.section_updated', actor: ID.admin, session: true },
        { action: 'pitch.section_deleted', actor: ID.admin, session: true },
      ]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('Phase H/J: audit census and dashboard cross-check', () => {
    it('export is audited with the row count', async () => {
      const r = await call(ID.admin, 'POST', '/api/contacts/export', { scope: 'all' });
      expect(r.statusCode, r.body.slice(0, 200)).toBe(200);
      const ev = await q<{ actor: string; d: Record<string, unknown> }>(`SELECT actor_id::text AS actor, details AS d FROM public.audit_log WHERE action = 'contacts.exported' ORDER BY id DESC LIMIT 1`);
      observed['H.exportDetails'] = ev[0]?.d;
      expect(ev[0]?.actor).toBe(ID.admin);
    });

    it('census: every application-made row names its user and session; no row stores an email or a Google subject', async () => {
      const rows = await q<{ action: string; n: string; with_actor: string; with_session: string; system: string | null }>(
        `SELECT action, count(*)::text AS n, count(actor_id)::text AS with_actor, count(session_id)::text AS with_session,
                string_agg(DISTINCT system_actor, ',') AS system
           FROM public.audit_log GROUP BY action ORDER BY action`);
      observed['H.census'] = rows;
      for (const r of rows) {
        if (r.system === null) expect(r.with_session, r.action).toBe(r.with_actor);
      }
      const leaks = await num(`SELECT count(*) AS n FROM public.audit_log
        WHERE coalesce(before::text, '') || coalesce(after::text, '') ~ '@svce\\.ac\\.in|qa-sub-'
           OR (action <> 'auth.login_denied' AND coalesce(details::text, '') ~ '@svce\\.ac\\.in|qa-sub-')`);
      expect(leaks).toBe(0);
      const actions = rows.map((r) => r.action);
      observed['H.notAudited'] = ['contact.created', 'contact.updated', 'contact.status_changed'].filter((a) => !actions.includes(a));
    });

    it('the admin dashboard agrees with the database (totals, statuses, follow-up buckets)', async () => {
      const r = await call(ID.admin, 'GET', '/api/dashboard');
      expect(r.statusCode, r.body).toBe(200);
      const d = r.json() as { asOf: string; contacts: { total: number; byStatus: Record<string, number>; followUps: Record<string, number> } };
      const total = await num('SELECT count(*) AS n FROM public.contacts WHERE deleted_at IS NULL');
      const byStatus = await q<{ s: string; n: string }>('SELECT status::text AS s, count(*)::text AS n FROM public.contacts WHERE deleted_at IS NULL GROUP BY 1');
      const fu = (await q<{ overdue: string; today: string; next7: string; none: string }>(
        `SELECT count(*) FILTER (WHERE follow_up_date < $1::date)::text AS overdue, count(*) FILTER (WHERE follow_up_date = $1::date)::text AS today,
                count(*) FILTER (WHERE follow_up_date > $1::date AND follow_up_date <= $1::date + 7)::text AS next7,
                count(*) FILTER (WHERE follow_up_date IS NULL)::text AS none
           FROM public.contacts WHERE deleted_at IS NULL`, [d.asOf]))[0]!;
      observed['J.dashboard'] = { api: d.contacts, db: { total, byStatus, fu } };
      expect(d.contacts.total).toBe(total);
      for (const s of byStatus) expect(d.contacts.byStatus[s.s], s.s).toBe(Number(s.n));
      expect(d.contacts.followUps).toEqual({ overdue: Number(fu.overdue), dueToday: Number(fu.today), next7Days: Number(fu.next7), unscheduled: Number(fu.none) });
    });

    it('the two admins are untouched by everything above', async () => {
      const admins = await q<{ id: string }>(`SELECT id::text FROM public.users WHERE role = 'admin' AND is_active ORDER BY id`);
      expect(admins.map((a) => a.id)).toEqual([ID.admin, ID.admin2]);
    });
  });
});

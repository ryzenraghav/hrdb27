/**
 * B4 authorization end to end, on a THROWAWAY database only (same rules as auth.e2e.test.ts:
 * skipped unless HRDB_E2E_DATABASE_URL / HRDB_E2E_ADMIN_URL point at hrdb_e2e on 127.0.0.1,
 * never port 5433). The database must have migrations 0001-0004 AND the proposed 0005, 0006 and
 * 0007 applied; the suite checks that first.
 *
 * Real chain: Google sign-in (test key) -> session cookie + CSRF -> routes -> request.withActor ->
 * services -> RLS policies, column grants and HRDB triggers as hrdb_app.
 */
import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyPluginAsync } from 'fastify';
import { buildApp, type App } from '../../src/app.js';
import { toTrustedUserId } from '../../src/auth/identity.js';
import { loadActor } from '../../src/authz/actor.js';
import { withUserTransaction } from '../../src/db/transaction.js';
import { addDays } from '../../src/lib/istDate.js';
import { getDashboard } from '../../src/modules/dashboard/dashboard.service.js';
import { integrationConfig } from '../helpers/config.js';
import { signIdToken, testVerifier } from '../helpers/googleTokens.js';

const APP_URL = process.env.HRDB_E2E_DATABASE_URL;
const ADMIN_URL = process.env.HRDB_E2E_ADMIN_URL;

function assertThrowaway(raw: string, role: string): void {
  const u = new URL(raw);
  if (u.hostname !== '127.0.0.1' || u.port === '5433' || u.port === '' || u.pathname !== '/hrdb_e2e' || decodeURIComponent(u.username) !== role) {
    throw new Error(`refusing to run end-to-end tests against ${u.hostname}:${u.port}${u.pathname} as ${u.username}`);
  }
}

const ORIGIN = 'http://localhost:5173';
const id = (n: string) => `dddddddd-0000-4000-8000-${n.padStart(12, '0')}`;
const ID = {
  admin: id('1'), admin2: id('2'),
  teamA: id('31'), edA: id('11'), mA1: id('12'), mA2: id('13'), mAoff: id('14'), mA3: id('19'),
  teamB: id('32'), edB: id('21'), mB1: id('22'),
  edFree: id('16'), edOff: id('17'), edFree2: id('18'),
};
const NAMES: Record<string, string> = { [ID.edA]: 'D:ed_a', [ID.edB]: 'D:ed_b', [ID.admin]: 'D:admin' };

/** Test-only route that skips the backend policy, to show the DATABASE still refuses. */
const rawRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: { ownerId: string; phone: string } }>('/e2e-authz/raw-contact', { preHandler: app.requireAuth }, (req) =>
    req.withActor(async (tx) => {
      await tx.query(`INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ($1, 'Raw', 'Raw Co', $2)`, [req.body.ownerId, req.body.phone]);
      return { inserted: true };
    }));
  /** Q-18: deactivates a user directly, skipping the service's admin rules, to show 0007 refuses at COMMIT. */
  app.post<{ Body: { userId: string } }>('/e2e-authz/raw-deactivate', { preHandler: app.requireAuth }, (req) =>
    req.withActor(async (tx) => {
      await tx.query('UPDATE public.users SET is_active = false WHERE id = $1', [req.body.userId]);
      return { updated: true };
    }));
};

interface Session { token: string; csrf: string }

describe.skipIf(APP_URL === undefined || ADMIN_URL === undefined)('B4 authorization on a throwaway database', () => {
  let app: App;
  let admin: pg.Client;
  const sessions = new Map<string, Session>();

  const q = async <R extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await admin.query<R>(sql, params)).rows;

  async function signIn(userId: string, email: string): Promise<Session> {
    const res = await app.inject({
      method: 'POST', url: '/auth/google', headers: { origin: ORIGIN },
      payload: { credential: signIdToken({ email, sub: `sub-${userId}` }) },
    });
    expect(res.statusCode, `sign-in ${email}`).toBe(200);
    const s = { token: res.cookies.find((c) => c.name === 'hrdb_session')!.value, csrf: res.json().csrfToken as string };
    sessions.set(userId, s);
    return s;
  }

  type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
  const call = (who: string | Session, method: Method, url: string, payload?: unknown) => {
    const s = typeof who === 'string' ? sessions.get(who)! : who;
    return app.inject({
      method, url,
      headers: { cookie: `hrdb_session=${s.token}`, origin: ORIGIN, 'x-csrf-token': s.csrf },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  };

  let phoneSeq = 9_100_000_000;
  const newContact = (extra: Record<string, unknown> = {}) => ({ hrName: 'HR Person', company: 'Acme', phone: String(phoneSeq++), ...extra });

  beforeAll(async () => {
    assertThrowaway(APP_URL!, 'hrdb_app');
    assertThrowaway(ADMIN_URL!, 'postgres');
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    const markers = await q<{ m5: boolean; m6: boolean; m7: boolean }>(
      `SELECT coalesce(obj_description('public.contacts_write_guard()'::regprocedure, 'pg_proc'), '') LIKE 'HRDB migration 0005:%' AS m5,
              to_regprocedure('hrdb_auth.revoke_sessions_on_deactivation()') IS NOT NULL AS m6,
              coalesce(obj_description(to_regprocedure('public.enforce_two_active_admins()'), 'pg_proc'), '') LIKE 'HRDB migration 0007:%' AS m7`);
    if (!markers[0]!.m5 || !markers[0]!.m6 || !markers[0]!.m7) {
      throw new Error('the throwaway database needs the proposed migrations 0005, 0006 and 0007 applied');
    }

    await q(`TRUNCATE hrdb_auth.sessions, public.status_history, public.contacts, public.uploads, public.hr_pitch, public.teams, public.users CASCADE`);
    // 0007 (Q-18): the two admins come in the first committed statement.
    await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
      ($1, 'D:admin', 'd-admin@svce.ac.in', 'admin', NULL, true),
      ($2, 'D:ed_a', 'd-ed-a@svce.ac.in', 'ed', NULL, true),
      ($3, 'D:ed_b', 'd-ed-b@svce.ac.in', 'ed', NULL, true),
      ($4, 'D:ed_free', 'd-ed-free@svce.ac.in', 'ed', NULL, true),
      ($5, 'D:ed_off', 'd-ed-off@svce.ac.in', 'ed', NULL, false),
      ($6, 'D:ed_free2', 'd-ed-free2@svce.ac.in', 'ed', NULL, true),
      ($7, 'D:admin2', 'd-admin2@svce.ac.in', 'admin', NULL, true)`,
      [ID.admin, ID.edA, ID.edB, ID.edFree, ID.edOff, ID.edFree2, ID.admin2]);
    await q(`INSERT INTO public.teams (id, name, ed_id) VALUES ($1, 'D:team A', $2), ($3, 'D:team B', $4)`, [ID.teamA, ID.edA, ID.teamB, ID.edB]);
    await q(`UPDATE public.users SET team_id = $1 WHERE id = $2`, [ID.teamA, ID.edA]);
    await q(`UPDATE public.users SET team_id = $1 WHERE id = $2`, [ID.teamB, ID.edB]);
    await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
      ($1, 'D:m_a1', 'd-m-a1@svce.ac.in', 'member', $6, true),
      ($2, 'D:m_a2', 'd-m-a2@svce.ac.in', 'member', $6, true),
      ($3, 'D:m_a_off', 'd-m-a-off@svce.ac.in', 'member', $6, false),
      ($4, 'D:m_a3', 'd-m-a3@svce.ac.in', 'member', $6, true),
      ($5, 'D:m_b1', 'd-m-b1@svce.ac.in', 'member', $7, true)`,
      [ID.mA1, ID.mA2, ID.mAoff, ID.mA3, ID.mB1, ID.teamA, ID.teamB]);

    app = await buildApp({ config: integrationConfig({ DATABASE_URL: APP_URL! }), googleVerifier: testVerifier(), extraPlugins: [rawRoutes] });
    const { rows } = await app.db.query<{ u: string }>('SELECT current_user AS u');
    expect(rows[0]!.u).toBe('hrdb_app');

    await signIn(ID.admin, 'd-admin@svce.ac.in');
    await signIn(ID.edA, 'd-ed-a@svce.ac.in');
    await signIn(ID.edB, 'd-ed-b@svce.ac.in');
    await signIn(ID.mA1, 'd-m-a1@svce.ac.in');
    await signIn(ID.mB1, 'd-m-b1@svce.ac.in');
  });

  afterAll(async () => {
    await app?.close();
    await admin?.end();
  });

  // ---------------------------------------------------------------------------------------------
  describe('contacts: C1 member creation', () => {
    it('a member creates a contact for themselves; owner and creator come from the session', async () => {
      const res = await call(ID.mA1, 'POST', '/api/contacts', newContact());
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ ownerId: ID.mA1, createdBy: ID.mA1, status: 'Not contacted' });
      const naming = await call(ID.mA1, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1 }));
      expect(naming.statusCode).toBe(201);
    });

    it.each([
      ['a teammate', () => ID.mA2],
      ['another team\'s member', () => ID.mB1],
      ['their ED', () => ID.edA],
      ['the admin', () => ID.admin],
    ])('a member cannot create a contact for %s (403, nothing written)', async (_l, target) => {
      const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n;
      const res = await call(ID.mA1, 'POST', '/api/contacts', newContact({ ownerId: target() }));
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('owner_not_allowed');
      expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n).toBe(before);
    });

    it.each(['createdBy', 'created_by', 'owner_id', 'userId', 'role', 'teamId'])('a body with %s is refused (400)', async (key) => {
      const res = await call(ID.mA1, 'POST', '/api/contacts', { ...newContact(), [key]: ID.admin });
      expect(res.statusCode).toBe(400);
    });

    it('if the backend check were skipped, the DATABASE still refuses a member creating for a teammate (403)', async () => {
      const res = await call(ID.mA1, 'POST', '/e2e-authz/raw-contact', { ownerId: ID.mA2, phone: String(phoneSeq++) });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: { code: 'forbidden', message: 'You do not have permission to do this' } });
      const ok = await call(ID.mA1, 'POST', '/e2e-authz/raw-contact', { ownerId: ID.mA1, phone: String(phoneSeq++) });
      expect(ok.statusCode).toBe(200);
    });
  });

  describe('contacts: C2 member editing', () => {
    let cid: string;
    beforeAll(async () => {
      cid = (await call(ID.mA1, 'POST', '/api/contacts', newContact({ email: 'hr.c2@example.com' }))).json().id;
    });

    it('a member edits the permitted fields of their own contact', async () => {
      const res = await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, {
        status: 'Email sent', followUpDate: '2027-01-15', notes: 'Sent deck', interviewMode: 'Online',
        hrCount: 2, transport: 'Own', internship: true, address: 'Chennai',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'Email sent', followUpDate: '2027-01-15', hrCount: 2, transport: 'Own', internship: true, address: 'Chennai' });
    });

    it.each([['hrName', 'New HR'], ['company', 'New Co'], ['phone', '9000000001'], ['email', 'new@example.com']])(
      'a member cannot change %s (403 field_not_editable, nothing changed)', async (field, value) => {
        const before = (await q('SELECT hr_name, company, phone, email, status FROM public.contacts WHERE id = $1', [cid]))[0];
        const res = await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { status: 'Awaiting response', [field]: value });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('field_not_editable');
        expect((await q('SELECT hr_name, company, phone, email, status FROM public.contacts WHERE id = $1', [cid]))[0]).toEqual(before);
      });

    it('a member cannot change owner or creator through PATCH (400)', async () => {
      expect((await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { ownerId: ID.mA2 })).statusCode).toBe(400);
      expect((await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { createdBy: ID.admin })).statusCode).toBe(400);
    });

    it('a member cannot reassign (403)', async () => {
      const res = await call(ID.mA1, 'POST', `/api/contacts/${cid}/reassign`, { ownerId: ID.mA2 });
      expect(res.statusCode).toBe(403);
      expect((await q<{ owner_id: string }>('SELECT owner_id FROM public.contacts WHERE id = $1', [cid]))[0]!.owner_id).toBe(ID.mA1);
    });

    it('the ED can change the identifying fields', async () => {
      const res = await call(ID.edA, 'PATCH', `/api/contacts/${cid}`, { hrName: 'Renamed HR', company: 'Renamed Co' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ hrName: 'Renamed HR', company: 'Renamed Co' });
    });
  });

  describe('contacts: visibility and 404 semantics', () => {
    let own: string; let teammate: string; let otherTeam: string;
    beforeAll(async () => {
      own = (await call(ID.mA1, 'POST', '/api/contacts', newContact())).json().id;
      teammate = (await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA2 }))).json().id;
      otherTeam = (await call(ID.mB1, 'POST', '/api/contacts', newContact())).json().id;
    });

    it('a member sees only their own contacts', async () => {
      const items = (await call(ID.mA1, 'GET', '/api/contacts')).json().items as { ownerId: string }[];
      expect(items.length).toBeGreaterThan(0);
      expect(new Set(items.map((c) => c.ownerId))).toEqual(new Set([ID.mA1]));
      expect((await call(ID.mA1, 'GET', `/api/contacts/${own}`)).statusCode).toBe(200);
    });

    it.each([
      ['a teammate\'s contact', () => teammate],
      ['another team\'s contact', () => otherTeam],
      ['a contact that does not exist', () => id('999999')],
      ['a malformed id', () => 'not-a-uuid'],
    ])('a member gets 404 for %s (read, history, edit)', async (_l, cid) => {
      for (const [m, u, body] of [['GET', `/api/contacts/${cid()}`], ['GET', `/api/contacts/${cid()}/history`], ['PATCH', `/api/contacts/${cid()}`, { notes: 'x' }]] as const) {
        const res = await call(ID.mA1, m, u, body);
        expect(res.statusCode, `${m} ${u}`).toBe(404);
        expect(res.json().error.code).toBe('not_found');
      }
    });

    it('an ED sees their team\'s contacts and gets 404 for other teams', async () => {
      const owners = new Set(((await call(ID.edA, 'GET', '/api/contacts')).json().items as { ownerId: string }[]).map((c) => c.ownerId));
      expect(owners.has(ID.mB1)).toBe(false);
      expect(owners.has(ID.mA2)).toBe(true);
      expect((await call(ID.edA, 'GET', `/api/contacts/${otherTeam}`)).statusCode).toBe(404);
      expect((await call(ID.edA, 'PATCH', `/api/contacts/${otherTeam}`, { notes: 'x' })).statusCode).toBe(404);
      expect((await call(ID.edA, 'POST', `/api/contacts/${otherTeam}/reassign`, { ownerId: ID.mA1 })).statusCode).toBe(404);
    });

    it('the admin sees every contact', async () => {
      expect((await call(ID.admin, 'GET', `/api/contacts/${otherTeam}`)).statusCode).toBe(200);
      expect((await call(ID.admin, 'GET', `/api/contacts/${teammate}`)).statusCode).toBe(200);
    });

    it('list filters are validated', async () => {
      expect((await call(ID.admin, 'GET', '/api/contacts?status=Nope')).statusCode).toBe(400);
      expect((await call(ID.admin, 'GET', '/api/contacts?pageSize=1000')).statusCode).toBe(400);
      expect((await call(ID.admin, 'GET', '/api/contacts?limit=5')).statusCode).toBe(400); // B4's limit/offset became page/pageSize (D7)
      expect((await call(ID.admin, 'GET', `/api/contacts?ownerId=${ID.mB1}&pageSize=5`)).json().items.every((c: { ownerId: string }) => c.ownerId === ID.mB1)).toBe(true);
    });
  });

  describe('contacts: C3 ED ownership', () => {
    it('an ED creates for, and reassigns between, active members of their own team', async () => {
      const created = await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1 }));
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({ ownerId: ID.mA1, createdBy: ID.edA });
      const moved = await call(ID.edA, 'POST', `/api/contacts/${created.json().id}/reassign`, { ownerId: ID.mA2 });
      expect(moved.statusCode).toBe(200);
      expect(moved.json().ownerId).toBe(ID.mA2);
      const hist = await q<{ note: string; changed_by: string }>('SELECT note, changed_by FROM public.status_history WHERE contact_id = $1', [created.json().id]);
      // C6: existing history behaviour is kept. The live trigger joins its fragments with CONCAT_WS('; ', ...),
      // so the note reads 'Reassigned from ; <old>;  to ; <new>' (reported, not changed).
      expect(hist).toHaveLength(1);
      expect(hist[0]!.changed_by).toBe(ID.edA);
      expect(hist[0]!.note).toMatch(new RegExp(`^Reassigned from .*${ID.mA1}.* to .*${ID.mA2}$`));
    });

    it('an ED must name the owner', async () => {
      const res = await call(ID.edA, 'POST', '/api/contacts', newContact());
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('owner_required');
    });

    it.each([
      ['themselves', () => ID.edA],
      ['another ED', () => ID.edB],
      ['an unassigned ED', () => ID.edFree],
      ['the admin', () => ID.admin],
      ['another team\'s member', () => ID.mB1],
      ['an inactive team member', () => ID.mAoff],
      ['a user that does not exist', () => id('888888')],
    ])('an ED cannot create for or reassign to %s (422, nothing written)', async (_l, target) => {
      const existing = (await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1 }))).json().id as string;
      const count = (await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n;
      const c = await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: target() }));
      expect(c.statusCode).toBe(422);
      expect(c.json().error.code).toBe('invalid_owner');
      const r = await call(ID.edA, 'POST', `/api/contacts/${existing}/reassign`, { ownerId: target() });
      expect(r.statusCode).toBe(422);
      expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n).toBe(count);
      expect((await q<{ owner_id: string }>('SELECT owner_id FROM public.contacts WHERE id = $1', [existing]))[0]!.owner_id).toBe(ID.mA1);
    });

    it('the admin may assign to an ED, but not to an inactive member', async () => {
      const c = await call(ID.admin, 'POST', '/api/contacts', newContact({ ownerId: ID.edB }));
      expect(c.statusCode).toBe(201);
      expect((await call(ID.admin, 'POST', `/api/contacts/${c.json().id}/reassign`, { ownerId: ID.mA1 })).statusCode).toBe(200);
      expect((await call(ID.admin, 'POST', '/api/contacts', newContact({ ownerId: ID.mAoff }))).statusCode).toBe(422);
    });
  });

  describe('contacts: C7 duplicates', () => {
    it('a duplicate phone or email is a generic 409 that reveals nothing about the existing contact', async () => {
      const phone = String(phoneSeq++);
      expect((await call(ID.mB1, 'POST', '/api/contacts', newContact({ phone, email: 'dup.hr@example.com' }))).statusCode).toBe(201);
      // Another team cannot see the original; the answer is the same generic conflict either way.
      const byPhone = await call(ID.mA1, 'POST', '/api/contacts', newContact({ phone: `+${phone.slice(0, 5)} ${phone.slice(5)}` }));
      const byEmail = await call(ID.mA1, 'POST', '/api/contacts', newContact({ email: ' DUP.HR@example.com ' }));
      for (const res of [byPhone, byEmail]) {
        expect(res.statusCode).toBe(409);
        expect(res.json()).toEqual({ error: { code: 'duplicate_contact', message: 'A contact with this phone number or email already exists' } });
        expect(res.body).not.toMatch(/D:m_b1|dddddddd|contacts_unique/);
      }
    });
  });

  describe('contacts: history and C10 labels', () => {
    let cid: string;
    beforeAll(async () => {
      cid = (await call(ID.mA1, 'POST', '/api/contacts', newContact())).json().id;
      await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { status: 'Email sent' });
      await call(ID.edA, 'PATCH', `/api/contacts/${cid}`, { status: 'Awaiting response' });
      await call(ID.admin, 'PATCH', `/api/contacts/${cid}`, { status: 'Accepted invite' });
    });

    it('a member sees their own changes as "You" and others as a role label, never a name', async () => {
      const res = await call(ID.mA1, 'GET', `/api/contacts/${cid}/history`);
      expect(res.statusCode).toBe(200);
      const items = res.json().items as { newStatus: string; changedBy: { kind: string; label: string } }[];
      expect(items.map((i) => [i.newStatus, i.changedBy.kind, i.changedBy.label])).toEqual([
        ['Email sent', 'you', 'You'],
        ['Awaiting response', 'restricted', 'Team lead or admin'],
        ['Accepted invite', 'restricted', 'Team lead or admin'],
      ]);
      expect(res.body).not.toContain(NAMES[ID.edA]);
      expect(res.body).not.toContain(NAMES[ID.admin]);
      expect(res.body).not.toContain(ID.edA);
    });

    it('the ED sees team members by name and the admin as a label', async () => {
      const items = (await call(ID.edA, 'GET', `/api/contacts/${cid}/history`)).json().items as { changedBy: { kind: string; label: string } }[];
      expect(items.map((i) => i.changedBy.label)).toEqual(['D:m_a1', 'You', 'Admin or another team']);
    });

    it('creating a contact writes no history row; history cannot be written through the API', async () => {
      const fresh = (await call(ID.mA1, 'POST', '/api/contacts', newContact())).json().id;
      expect((await call(ID.mA1, 'GET', `/api/contacts/${fresh}/history`)).json().items).toEqual([]);
      expect((await call(ID.admin, 'POST', `/api/contacts/${fresh}/history`, { newStatus: 'Blacklisted' })).statusCode).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('users', () => {
    it('visibility follows RLS: member = self, ED = team, admin = everyone; filters only narrow it', async () => {
      const ids = async (who: string, url = '/api/users') => ((await call(who, 'GET', url)).json().items as { id: string }[]).map((u) => u.id).sort();
      // B5: filters are validated (teamId=x is now a 400) and can only narrow the caller's own rows.
      expect((await call(ID.mA1, 'GET', '/api/users?role=admin&teamId=x')).statusCode).toBe(400);
      expect(await ids(ID.mA1, '/api/users?role=admin')).toEqual([]);
      expect(await ids(ID.mA1, `/api/users?role=member&teamId=${ID.teamA}`)).toEqual([ID.mA1]);
      const edView = await ids(ID.edA);
      expect(edView).toEqual(expect.arrayContaining([ID.edA, ID.mA1, ID.mA2]));
      expect(edView).not.toContain(ID.mB1);
      expect(edView).not.toContain(ID.admin);
      expect(edView).not.toContain(ID.admin2);
      expect((await ids(ID.admin)).length).toBe(12); // 11 fixtures + the second admin (Q-18)
      expect((await call(ID.mA1, 'GET', `/api/users/${ID.mA2}`)).statusCode).toBe(404);
      expect((await call(ID.edA, 'GET', `/api/users/${ID.mB1}`)).statusCode).toBe(404);
    });

    it('responses say whether Google is linked, never the Google subject', async () => {
      const res = await call(ID.admin, 'GET', `/api/users/${ID.mA1}`);
      expect(res.json()).toMatchObject({ id: ID.mA1, googleLinked: true });
      expect(res.body).not.toContain(`sub-${ID.mA1}`);
    });

    it('only the admin creates or changes users', async () => {
      for (const who of [ID.mA1, ID.edA]) {
        expect((await call(who, 'POST', '/api/users', { name: 'X', email: 'd-x@svce.ac.in' })).statusCode).toBe(403);
        expect((await call(who, 'PATCH', `/api/users/${ID.mA1}`, { name: 'Hacked' })).statusCode).toBe(403);
      }
      expect((await call(ID.mA1, 'PATCH', `/api/users/${ID.mA1}`, { role: 'admin' })).statusCode).toBe(403);
      expect((await q<{ role: string; name: string }>('SELECT role::text, name FROM public.users WHERE id = $1', [ID.mA1]))[0]).toEqual({ role: 'member', name: 'D:m_a1' });
    });

    it('the admin creates a member on a team; duplicates and bad emails are refused', async () => {
      const res = await call(ID.admin, 'POST', '/api/users', { name: 'D:new', email: 'D-New@svce.ac.in', teamId: ID.teamA });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ email: 'd-new@svce.ac.in', role: 'member', teamId: ID.teamA, isActive: true, googleLinked: false });
      expect((await call(ID.admin, 'POST', '/api/users', { name: 'D:dup', email: 'd-new@svce.ac.in' })).json().error.code).toBe('email_taken');
      expect((await call(ID.admin, 'POST', '/api/users', { name: 'D:ext', email: 'someone@gmail.com' })).statusCode).toBe(400);
      expect((await call(ID.admin, 'POST', '/api/users', { name: 'D:g', email: 'd-g@svce.ac.in', googleSub: 'x' })).statusCode).toBe(400);
    });

    it('the admin cannot remove their own admin access', async () => {
      expect((await call(ID.admin, 'PATCH', `/api/users/${ID.admin}`, { role: 'member' })).statusCode).toBe(403);
      expect((await call(ID.admin, 'PATCH', `/api/users/${ID.admin}`, { isActive: false })).statusCode).toBe(403);
      expect((await call(ID.admin, 'PATCH', `/api/users/${ID.admin}`, { name: 'D:admin' })).statusCode).toBe(200);
    });

    it('C9: a linked account\'s email cannot be changed; an unlinked one can', async () => {
      const linked = await call(ID.admin, 'PATCH', `/api/users/${ID.mA1}`, { email: 'd-m-a1-new@svce.ac.in' });
      expect(linked.statusCode).toBe(409);
      expect(linked.json().error.code).toBe('email_change_linked_account');
      expect((await q<{ email: string; linked: boolean }>('SELECT email, google_sub IS NOT NULL AS linked FROM public.users WHERE id = $1', [ID.mA1]))[0]).toEqual({ email: 'd-m-a1@svce.ac.in', linked: true });
      const unlinked = await call(ID.admin, 'PATCH', `/api/users/${ID.mA2}`, { email: 'd-m-a2-new@svce.ac.in' });
      expect(unlinked.statusCode).toBe(200);
      await call(ID.admin, 'PATCH', `/api/users/${ID.mA2}`, { email: 'd-m-a2@svce.ac.in' });
    });

    it('the 14-active-member limit is a 409 team_full', async () => {
      const values = Array.from({ length: 13 }, (_, i) => `('${id(String(500 + i))}', 'D:fill${i}', 'd-fill${i}@svce.ac.in', 'member', '${ID.teamB}', true)`).join(', ');
      await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES ${values}`);
      const res = await call(ID.admin, 'PATCH', `/api/users/${ID.mA2}`, { teamId: ID.teamB });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('team_full');
      expect((await q<{ team_id: string }>('SELECT team_id FROM public.users WHERE id = $1', [ID.mA2]))[0]!.team_id).toBe(ID.teamA);
      await q(`DELETE FROM public.users WHERE name LIKE 'D:fill%'`);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('teams: C4 ED/team agreement', () => {
    const edOf = async (teamId: string) => (await q<{ ed_id: string }>('SELECT ed_id FROM public.teams WHERE id = $1', [teamId]))[0]!.ed_id;
    const teamOf = async (userId: string) => (await q<{ team_id: string | null }>('SELECT team_id FROM public.users WHERE id = $1', [userId]))[0]!.team_id;

    it('members see their team with the ED as a label; EDs and admins see the name', async () => {
      const m = (await call(ID.mA1, 'GET', '/api/teams')).json().items;
      expect(m).toEqual([{ id: ID.teamA, name: 'D:team A', ed: { kind: 'restricted', id: null, label: 'Team lead' }, activeMembers: null }]);
      const e = (await call(ID.edA, 'GET', `/api/teams/${ID.teamA}`)).json();
      expect(e.ed).toEqual({ kind: 'user', id: ID.edA, label: 'D:ed_a' });
      expect((await call(ID.edA, 'GET', `/api/teams/${ID.teamB}`)).statusCode).toBe(404);
      expect(((await call(ID.admin, 'GET', '/api/teams')).json().items as unknown[]).length).toBe(2);
    });

    it('only the admin manages teams', async () => {
      expect((await call(ID.edA, 'POST', '/api/teams', { name: 'D:x', edId: ID.edFree })).statusCode).toBe(403);
      expect((await call(ID.edA, 'PATCH', `/api/teams/${ID.teamA}`, { name: 'D:renamed' })).statusCode).toBe(403);
      expect((await call(ID.mA1, 'PATCH', `/api/teams/${ID.teamA}`, { edId: ID.edFree })).statusCode).toBe(403);
    });

    let teamC: string;
    it('creating a team sets both teams.ed_id and the ED\'s team in one transaction', async () => {
      const res = await call(ID.admin, 'POST', '/api/teams', { name: 'D:team C', edId: ID.edFree });
      expect(res.statusCode).toBe(201);
      teamC = res.json().id;
      expect(await edOf(teamC)).toBe(ID.edFree);
      expect(await teamOf(ID.edFree)).toBe(teamC);
    });

    it.each([
      ['an ED who already leads a team', () => ID.edB, 409, 'ed_already_assigned'],
      ['an inactive ED', () => ID.edOff, 422, 'invalid_team_ed'],
      ['a member', () => ID.mA2, 422, 'invalid_team_ed'],
      ['an unknown user', () => id('777777'), 422, 'invalid_team_ed'],
    ])('a team cannot be created for %s (nothing written)', async (_l, ed, status, code) => {
      const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM public.teams'))[0]!.n;
      const res = await call(ID.admin, 'POST', '/api/teams', { name: `D:bad ${code}`, edId: ed() });
      expect(res.statusCode).toBe(status);
      expect(res.json().error.code).toBe(code);
      expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM public.teams'))[0]!.n).toBe(before);
    });

    it('changing a team\'s ED moves both sides together; the old ED leaves the team', async () => {
      const res = await call(ID.admin, 'PATCH', `/api/teams/${teamC}`, { edId: ID.edFree2 });
      expect(res.statusCode).toBe(200);
      expect(await edOf(teamC)).toBe(ID.edFree2);
      expect(await teamOf(ID.edFree2)).toBe(teamC);
      expect(await teamOf(ID.edFree)).toBeNull();
    });

    it('a failed change leaves EVERYTHING as it was (rename + bad ED in one request)', async () => {
      const res = await call(ID.admin, 'PATCH', `/api/teams/${teamC}`, { name: 'D:team C renamed', edId: ID.edOff });
      expect(res.statusCode).toBe(422);
      expect((await q<{ name: string }>('SELECT name FROM public.teams WHERE id = $1', [teamC]))[0]!.name).toBe('D:team C');
      expect(await edOf(teamC)).toBe(ID.edFree2);
      expect(await teamOf(ID.edFree2)).toBe(teamC);
    });

    it('a duplicate team name is a 409', async () => {
      const res = await call(ID.admin, 'PATCH', `/api/teams/${teamC}`, { name: 'D:team A' });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('team_name_taken');
    });

    it('a team ED cannot be deactivated, demoted or moved through the users endpoint', async () => {
      for (const [patch, code] of [[{ isActive: false }, 'ed_locked'], [{ role: 'member' }, 'ed_locked'], [{ teamId: ID.teamB }, 'ed_team_inconsistent'], [{ teamId: null }, 'ed_team_inconsistent']] as const) {
        const res = await call(ID.admin, 'PATCH', `/api/users/${ID.edA}`, patch);
        expect(res.statusCode, JSON.stringify(patch)).toBe(409);
        expect(res.json().error.code).toBe(code);
      }
      expect(await teamOf(ID.edA)).toBe(ID.teamA);
      expect(await edOf(ID.teamA)).toBe(ID.edA);
    });

    it('EDs and admins are never put on a team through the users endpoint', async () => {
      expect((await call(ID.admin, 'POST', '/api/users', { name: 'D:e', email: 'd-e@svce.ac.in', role: 'ed', teamId: ID.teamA })).json().error.code).toBe('ed_team_inconsistent');
      expect((await call(ID.admin, 'POST', '/api/users', { name: 'D:a', email: 'd-a@svce.ac.in', role: 'admin', teamId: ID.teamA })).json().error.code).toBe('ed_team_inconsistent');
      expect((await call(ID.admin, 'PATCH', `/api/users/${ID.edFree}`, { teamId: ID.teamB })).json().error.code).toBe('ed_team_inconsistent');
    });

    it('promoting a member to ED takes them off their team in the same change', async () => {
      const res = await call(ID.admin, 'POST', '/api/users', { name: 'D:promote', email: 'd-promote@svce.ac.in', teamId: ID.teamB });
      const uid = res.json().id as string;
      const promoted = await call(ID.admin, 'PATCH', `/api/users/${uid}`, { role: 'ed' });
      expect(promoted.statusCode).toBe(200);
      expect(promoted.json()).toMatchObject({ role: 'ed', teamId: null });
      const inconsistent = await q<{ n: number }>(`SELECT count(*)::int AS n FROM public.users u WHERE u.role = 'ed' AND u.team_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.teams t WHERE t.id = u.team_id AND t.ed_id = u.id)`);
      expect(inconsistent[0]!.n).toBe(0);
    });

    it('after all of the above, every team and every ED agree', async () => {
      const bad = await q<{ n: number }>(`SELECT
          (SELECT count(*) FROM public.teams t JOIN public.users u ON u.id = t.ed_id WHERE u.team_id IS DISTINCT FROM t.id OR u.role <> 'ed' OR NOT u.is_active)
        + (SELECT count(*) FROM public.users u WHERE u.role <> 'member' AND u.team_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM public.teams t WHERE t.id = u.team_id AND t.ed_id = u.id)) AS n`);
      expect(Number(bad[0]!.n)).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('HR pitch', () => {
    it('everyone reads; EDs and admins write; members cannot', async () => {
      const created = await call(ID.edA, 'POST', '/api/hr-pitch', { sectionTitle: 'Intro', body: 'Hello', displayOrder: 1 });
      expect(created.statusCode).toBe(201);
      const pid = created.json().id as string;
      expect((await q<{ updated_by: string }>('SELECT updated_by FROM public.hr_pitch WHERE id = $1', [pid]))[0]!.updated_by).toBe(ID.edA);
      expect(((await call(ID.mA1, 'GET', '/api/hr-pitch')).json().items as unknown[]).length).toBe(1);
      expect((await call(ID.mA1, 'POST', '/api/hr-pitch', { sectionTitle: 'X', body: 'Y' })).statusCode).toBe(403);
      expect((await call(ID.mA1, 'PATCH', `/api/hr-pitch/${pid}`, { body: 'Y' })).statusCode).toBe(403);
      expect((await call(ID.mA1, 'DELETE', `/api/hr-pitch/${pid}`)).statusCode).toBe(403);
      expect((await call(ID.edA, 'POST', '/api/hr-pitch', { sectionTitle: ' INTRO ', body: 'dup' })).json().error.code).toBe('pitch_section_exists');
      expect((await call(ID.edA, 'POST', '/api/hr-pitch', { sectionTitle: 'Z', body: 'Y', updatedBy: ID.admin })).statusCode).toBe(400);
      const edited = await call(ID.admin, 'PATCH', `/api/hr-pitch/${pid}`, { body: 'Hello again' });
      expect(edited.json().body).toBe('Hello again');
      expect((await q<{ updated_by: string }>('SELECT updated_by FROM public.hr_pitch WHERE id = $1', [pid]))[0]!.updated_by).toBe(ID.admin);
      expect((await call(ID.edB, 'DELETE', `/api/hr-pitch/${pid}`)).statusCode).toBe(204);
      expect((await call(ID.edB, 'DELETE', `/api/hr-pitch/${pid}`)).statusCode).toBe(404);
    });
  });

  describe('upload records (C5: create and read only)', () => {
    const body = (forMemberId: string) => ({ fileName: 'leads.csv', forMemberId, rowsTotal: 10, rowsAdded: 8, rowsSkipped: 2 });

    it('an ED records an upload for a team member; the uploader is the session user', async () => {
      const res = await call(ID.edA, 'POST', '/api/uploads', body(ID.mA1));
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ uploadedBy: ID.edA, forMemberId: ID.mA1, rowsAdded: 8 });
      expect(((await call(ID.mA1, 'GET', '/api/uploads')).json().items as { id: string }[]).map((u) => u.id)).toContain(res.json().id);
      expect((await call(ID.mB1, 'GET', `/api/uploads/${res.json().id}`)).statusCode).toBe(404);
    });

    it.each([
      ['a member', () => ID.mA1, () => ID.mA1, 403],
      ['an ED, for another team', () => ID.edA, () => ID.mB1, 422],
      ['an ED, for an inactive member', () => ID.edA, () => ID.mAoff, 422],
      ['an ED, for themselves', () => ID.edA, () => ID.edA, 422],
      ['the admin, for an inactive member', () => ID.admin, () => ID.mAoff, 422],
    ])('%s cannot record that upload', async (_l, who, target, status) => {
      expect((await call(who(), 'POST', '/api/uploads', body(target()))).statusCode).toBe(status);
    });

    it('identity fields and bad counts are refused; there is no update or delete, for anyone', async () => {
      expect((await call(ID.admin, 'POST', '/api/uploads', { ...body(ID.mA1), uploadedBy: ID.mA2 })).statusCode).toBe(400);
      expect((await call(ID.admin, 'POST', '/api/uploads', { ...body(ID.mA1), rowsAdded: 11 })).statusCode).toBe(400);
      const up = (await call(ID.admin, 'POST', '/api/uploads', body(ID.edB))).json().id as string;
      expect((await call(ID.admin, 'PATCH', `/api/uploads/${up}`, { rowsTotal: 1 })).statusCode).toBe(404);
      expect((await call(ID.admin, 'DELETE', `/api/uploads/${up}`)).statusCode).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('C8: inactive users and their sessions', () => {
    const sessionRow = async (token: string) =>
      (await q<{ revoked_reason: string | null }>('SELECT revoked_reason FROM hrdb_auth.sessions WHERE token_hash = $1', [createHash('sha256').update(token).digest()]))[0];

    it('deactivation revokes the user\'s sessions at once, and reactivation does not bring them back', async () => {
      const s1 = await signIn(ID.mA3, 'd-m-a3@svce.ac.in');
      const s2 = await signIn(ID.mA3, 'd-m-a3@svce.ac.in');
      expect((await call(s1, 'GET', '/api/contacts')).statusCode).toBe(200);

      expect((await call(ID.admin, 'PATCH', `/api/users/${ID.mA3}`, { isActive: false })).statusCode).toBe(200);
      // Revoked by migration 0006 in the admin's transaction, before the member makes any request.
      expect(await sessionRow(s1.token)).toEqual({ revoked_reason: 'user_inactive' });
      expect(await sessionRow(s2.token)).toEqual({ revoked_reason: 'user_inactive' });
      expect((await call(s1, 'GET', '/api/contacts')).statusCode).toBe(401);

      expect((await call(ID.admin, 'PATCH', `/api/users/${ID.mA3}`, { isActive: true })).statusCode).toBe(200);
      for (const s of [s1, s2]) {
        expect((await call(s, 'GET', '/api/contacts')).statusCode).toBe(401);
        expect((await call(s, 'POST', '/api/contacts', newContact())).statusCode).toBe(401);
      }
      const fresh = await signIn(ID.mA3, 'd-m-a3@svce.ac.in');
      expect((await call(fresh, 'GET', '/api/contacts')).statusCode).toBe(200);
    });

    it('other users\' sessions are untouched by a deactivation', async () => {
      expect((await call(ID.mA1, 'GET', '/api/contacts')).statusCode).toBe(200);
      expect((await call(ID.edA, 'GET', '/api/contacts')).statusCode).toBe(200);
    });

    it('an inactive user cannot sign in', async () => {
      const res = await app.inject({
        method: 'POST', url: '/auth/google', headers: { origin: ORIGIN },
        payload: { credential: signIdToken({ email: 'd-m-a-off@svce.ac.in', sub: 'sub-off' }) },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('account_inactive');
    });
  });

  // ---------------------------------------------------------------------------------------------
  // B5 stage 2: contact list (search, filters, sorting, totals, pagination) and D6 enrichment.
  // Fixtures use companies starting "B5-" so counts are exact whatever earlier blocks created.
  // ---------------------------------------------------------------------------------------------
  describe('B5: contact list, search, filters, sorting and pagination', () => {
    type Item = { id: string; ownerId: string | null; hrName: string; company: string; status: string; followUpDate: string | null };
    type Page = { items: Item[]; page: { page: number; pageSize: number; total: number; totalPages: number } };
    const list = async (who: string, query: string): Promise<Page> => {
      const res = await call(who, 'GET', `/api/contacts?${query}`);
      expect(res.statusCode, `${who} ${query}: ${res.body}`).toBe(200);
      return res.json() as Page;
    };
    const total = async (who: string, query: string) => (await list(who, query)).page.total;
    const day = (offset: number) => {
      const d = new Date(`${today}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + offset);
      return d.toISOString().slice(0, 10);
    };
    let today = '';
    const A = 'company=B5-Alpha';
    const made: Record<string, string> = {};

    beforeAll(async () => {
      today = (await q<{ d: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date)::text AS d`))[0]!.d;
      const mk = async (who: string, key: string, body: Record<string, unknown>) => {
        const res = await call(who, 'POST', '/api/contacts', newContact(body));
        expect(res.statusCode, `${key}: ${res.body}`).toBe(201);
        made[key] = res.json().id;
      };
      // Team A, owned by m_a1 (created by ed_a): eight contacts at "B5-Alpha".
      await mk(ID.edA, 'zara', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: 'Zara Iyer', email: 'zara@alpha.example', status: 'Email sent', interviewMode: 'Online', internship: true, followUpDate: day(-3) });
      await mk(ID.edA, 'arun', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: 'arun Kumar', phone: '+91 98400 12345', status: 'Not contacted', interviewMode: 'Offline', followUpDate: day(0) });
      await mk(ID.edA, 'meena', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: 'Meena R', status: 'Awaiting response', followUpDate: day(5) });
      await mk(ID.edA, 'pct', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: '100% Match', status: 'Blacklisted', followUpDate: day(-1) });
      await mk(ID.edA, 'under', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: 'snake_case HR', status: 'Accepted invite' });
      await mk(ID.edA, 'far', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: 'Far Future', followUpDate: day(30) });
      await mk(ID.admin, 'byAdmin', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: 'Admin Made' });
      await mk(ID.mA1, 'self', { company: 'B5-Alpha', hrName: 'Self Made' });
      // Team A, owned by m_a2: one contact; team B, owned by m_b1: one contact with a distinctive name.
      await mk(ID.edA, 'mate', { ownerId: ID.mA2, company: 'B5-Alpha', hrName: 'Teammate HR' });
      await mk(ID.mB1, 'secret', { company: 'B5-Secret', hrName: 'Hidden Bravo', email: 'hidden@bravo.example' });
      // Five identical sort keys, for deterministic paging by the id tie-breaker.
      for (let i = 0; i < 5; i++) await mk(ID.edA, `tie${i}`, { ownerId: ID.mA2, company: 'B5-Tie', hrName: 'Same Name' });
    });

    it('returns {items, page} with accurate totals and page metadata', async () => {
      const p = await list(ID.mA1, `${A}&pageSize=3`);
      expect(p.page).toEqual({ page: 1, pageSize: 3, total: 8, totalPages: 3 });
      expect(p.items).toHaveLength(3);
      const last = await list(ID.mA1, `${A}&pageSize=3&page=3`);
      expect(last.items).toHaveLength(2);
      expect(last.page.total).toBe(8);
    });

    it('a page past the end and a search with no match are empty, not errors', async () => {
      expect(await list(ID.mA1, `${A}&page=99`)).toEqual({ items: [], page: { page: 99, pageSize: 50, total: 8, totalPages: 1 } });
      expect(await list(ID.mA1, 'company=B5-Nobody')).toEqual({ items: [], page: { page: 1, pageSize: 50, total: 0, totalPages: 0 } });
    });

    it('totals follow visibility: member own, ED team, admin all', async () => {
      expect(await total(ID.mA1, A)).toBe(8);
      expect(await total(ID.edA, A)).toBe(9);
      expect(await total(ID.admin, A)).toBe(9);
      expect(await total(ID.admin, 'company=B5-Secret')).toBe(1);
    });

    it('counts, searches and filters never reveal another team (no leak through totals)', async () => {
      for (const who of [ID.mA1, ID.edA]) {
        expect(await total(who, 'company=B5-Secret'), who).toBe(0);
        expect(await total(who, 'q=Hidden%20Bravo'), who).toBe(0);
        expect(await total(who, 'q=bravo.example'), who).toBe(0);
        expect(await total(who, `ownerId=${ID.mB1}`), who).toBe(0);
        expect(await total(who, `teamId=${ID.teamB}`), who).toBe(0);
      }
      // A member cannot widen to their teammate either.
      expect(await total(ID.mA1, `ownerId=${ID.mA2}`)).toBe(0);
      expect(await total(ID.mA1, `${A}&teamId=${ID.teamA}`)).toBe(8); // own team: still only their own rows
      expect(await total(ID.edB, 'q=Hidden%20Bravo')).toBe(1);
    });

    it('searches HR name, company and email case-insensitively, and phone by digits', async () => {
      expect((await list(ID.mA1, 'q=ZARA')).items.map((c) => c.id)).toEqual([made.zara]);
      expect((await list(ID.mA1, 'q=alpha.example')).items.map((c) => c.id)).toEqual([made.zara]);
      expect(await total(ID.mA1, 'q=b5-alph')).toBe(8);
      expect((await list(ID.mA1, `q=${encodeURIComponent('98400-12345')}`)).items.map((c) => c.id)).toEqual([made.arun]);
      expect((await list(ID.mA1, 'q=543210')).items).toEqual([]); // digits must appear in this order
    });

    it('D4: matches the HR name alone, case-insensitively (company, email and phone cannot match)', async () => {
      const term = 'ARUN kUMAR'; // stored as "arun Kumar"; no digits, so the phone is not searched
      const p = await list(ID.mA1, `q=${encodeURIComponent(term)}`);
      expect(p.items.map((c) => c.id)).toEqual([made.arun]);
      expect(p.page.total).toBe(1);
      const hit = p.items[0]! as Item & { email: string | null };
      expect(hit.hrName).not.toBe(term); // the casing really differs
      expect(hit.hrName.toLowerCase()).toContain(term.toLowerCase());
      expect(hit.company.toLowerCase()).not.toContain(term.toLowerCase());
      expect((hit.email ?? '').toLowerCase()).not.toContain(term.toLowerCase());
    });

    it('does not search notes or address', async () => {
      const res = await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1, company: 'B5-Notes', notes: 'zzqqnotes', address: 'zzqqaddress' }));
      expect(res.statusCode).toBe(201);
      expect(await total(ID.mA1, 'q=zzqqnotes')).toBe(0);
      expect(await total(ID.mA1, 'q=zzqqaddress')).toBe(0);
    });

    it('treats %, _ and \\ in the search as literal characters', async () => {
      expect((await list(ID.mA1, `${A}&q=${encodeURIComponent('%')}`)).items.map((c) => c.id)).toEqual([made.pct]);
      expect((await list(ID.mA1, `${A}&q=_`)).items.map((c) => c.id)).toEqual([made.under]);
      expect(await total(ID.mA1, `${A}&q=${encodeURIComponent('\\')}`)).toBe(0);
    });

    it.each([
      "' OR 1=1 --",
      "x'); DELETE FROM public.contacts; --",
      '%\' UNION SELECT google_sub FROM public.users --',
    ])('hostile search text %j is just text', async (hostile) => {
      const p = await list(ID.mA1, `q=${encodeURIComponent(hostile)}`);
      expect(p.page.total).toBe(0);
      expect(await total(ID.admin, A)).toBe(9);
      expect((await list(ID.mA1, `company=${encodeURIComponent(hostile)}`)).page.total).toBe(0);
    });

    it('filters by status (one or several), interview mode, internship and company', async () => {
      expect((await list(ID.mA1, `${A}&status=Email%20sent`)).items.map((c) => c.id)).toEqual([made.zara]);
      expect(await total(ID.mA1, `${A}&status=${encodeURIComponent('Email sent,Blacklisted')}`)).toBe(2);
      expect((await list(ID.mA1, `${A}&interviewMode=Online`)).items.map((c) => c.id)).toEqual([made.zara]);
      expect((await list(ID.mA1, `${A}&interviewMode=Offline`)).items.map((c) => c.id)).toEqual([made.arun]);
      expect(await total(ID.mA1, `${A}&interviewMode=none`)).toBe(6);
      expect(await total(ID.mA1, `${A}&internship=true`)).toBe(1);
      expect(await total(ID.mA1, `${A}&internship=false`)).toBe(7);
      expect(await total(ID.mA1, 'company=b5-alpha')).toBe(8); // company match ignores case
    });

    it('follow-up windows use today in Asia/Kolkata; today is not overdue; status is not excluded', async () => {
      const ids = async (query: string) => new Set((await list(ID.mA1, `${A}&${query}`)).items.map((c) => c.id));
      expect(await ids('followUp=overdue')).toEqual(new Set([made.zara, made.pct])); // pct is Blacklisted: still overdue (D5)
      expect(await ids('followUp=today')).toEqual(new Set([made.arun]));
      expect(await ids('followUp=next7')).toEqual(new Set([made.meena]));
      expect(await ids('followUp=none')).toEqual(new Set([made.under, made.byAdmin, made.self]));
      expect(await ids(`followUpFrom=${day(-1)}&followUpTo=${day(5)}`)).toEqual(new Set([made.pct, made.arun, made.meena]));
      expect(await ids(`followUpFrom=${day(6)}`)).toEqual(new Set([made.far]));
    });

    it('sorts by each allowlisted key; blanks last; refuses anything else', async () => {
      const names = async (query: string) => (await list(ID.mA1, `${A}&${query}`)).items.map((c) => c.hrName);
      expect(await names('sort=hrName&order=asc')).toEqual(['100% Match', 'Admin Made', 'arun Kumar', 'Far Future', 'Meena R', 'Self Made', 'snake_case HR', 'Zara Iyer']);
      expect((await names('sort=hrName&order=desc'))[0]).toBe('Zara Iyer');
      const dates = (await list(ID.mA1, `${A}&sort=followUpDate&order=asc`)).items.map((c) => c.followUpDate);
      expect(dates).toEqual([day(-3), day(-1), day(0), day(5), day(30), null, null, null]);
      const desc = (await list(ID.mA1, `${A}&sort=followUpDate&order=desc`)).items.map((c) => c.followUpDate);
      expect(desc.slice(0, 5)).toEqual([day(30), day(5), day(0), day(-1), day(-3)]);
      expect(desc.slice(5)).toEqual([null, null, null]);
      for (const sort of ['createdAt', 'updatedAt', 'company', 'status']) expect((await call(ID.mA1, 'GET', `/api/contacts?sort=${sort}`)).statusCode).toBe(200);
      for (const bad of ['owner_id', 'hr_name', 'updatedAt;DROP', 'random()', '1']) {
        const res = await call(ID.mA1, 'GET', `/api/contacts?sort=${encodeURIComponent(bad)}`);
        expect(res.statusCode, bad).toBe(400);
        expect(res.json().error.code).toBe('validation_failed');
      }
    });

    it('pages deterministically through equal sort keys (id tie-breaker): no gaps, no repeats', async () => {
      const seen: string[] = [];
      for (let page = 1; page <= 3; page++) seen.push(...(await list(ID.edA, `company=B5-Tie&sort=hrName&order=asc&pageSize=2&page=${page}`)).items.map((c) => c.id));
      const expected = [0, 1, 2, 3, 4].map((i) => made[`tie${i}`]!).sort();
      expect(seen).toEqual(expected);
      const again = (await list(ID.edA, 'company=B5-Tie&sort=hrName&order=desc&pageSize=5')).items.map((c) => c.id);
      expect(again).toEqual(expected); // the tie-breaker is id ASC in both directions
    });

    it.each([
      ['pageSize=101'], ['pageSize=0'], ['page=0'], ['page=-1'], ['page=1.5'], ['page=abc'], ['pageSize=1e3'],
      ['ownerId=not-a-uuid'], ['teamId=123'], ['internship=yes'], ['interviewMode=Phone'], ['followUp=soon'],
      ['followUpFrom=2026-02-30'], [`followUpFrom=${'2026-12-10'}&followUpTo=2026-12-01`], ['status=Nope'],
      ['q='], [`q=${'x'.repeat(101)}`], ['userId=x'], ['role=admin'], ['offset=0'],
    ])('refuses %s with 400 validation_failed', async (query) => {
      const res = await call(ID.mA1, 'GET', `/api/contacts?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
      expect(res.body).not.toMatch(/select|from public|sql|stack/i);
    });

    it('D6: the owner is named for every caller who can see the contact', async () => {
      const own = (await call(ID.mA1, 'GET', `/api/contacts/${made.zara}`)).json();
      expect(own.owner).toEqual({ id: ID.mA1, name: 'D:m_a1' });
      expect(own.ownerId).toBe(ID.mA1);
      const ed = (await call(ID.edA, 'GET', `/api/contacts/${made.zara}`)).json();
      expect(ed.owner).toEqual({ id: ID.mA1, name: 'D:m_a1' });
    });

    it('D6: a creator the caller may not read is a C10 label with no id', async () => {
      const byEd = (await call(ID.mA1, 'GET', `/api/contacts/${made.zara}`)).json();
      expect(byEd.createdBy).toBeNull();
      expect(byEd.creator).toEqual({ kind: 'restricted', id: null, label: 'Team lead or admin' });
      expect(JSON.stringify(byEd)).not.toContain(ID.edA);
      const byAdminForEd = (await call(ID.edA, 'GET', `/api/contacts/${made.byAdmin}`)).json();
      expect(byAdminForEd.createdBy).toBeNull();
      expect(byAdminForEd.creator).toEqual({ kind: 'restricted', id: null, label: 'Admin or another team' });
      expect(JSON.stringify(byAdminForEd)).not.toContain(ID.admin);
      // The same rule in the list.
      const listed = (await list(ID.mA1, `${A}&pageSize=100`)).items as unknown as { creator: { kind: string }; createdBy: string | null }[];
      expect(JSON.stringify(listed)).not.toContain(ID.edA);
      expect(JSON.stringify(listed)).not.toContain(ID.admin);
    });

    it('D6: a creator the caller may read is named with an id', async () => {
      const self = (await call(ID.mA1, 'GET', `/api/contacts/${made.self}`)).json();
      expect(self.creator).toEqual({ kind: 'you', id: ID.mA1, label: 'You', role: 'member' });
      expect(self.createdBy).toBe(ID.mA1);
      const forEd = (await call(ID.edA, 'GET', `/api/contacts/${made.self}`)).json();
      expect(forEd.creator).toEqual({ kind: 'user', id: ID.mA1, label: 'D:m_a1', role: 'member' });
      const forAdmin = (await call(ID.admin, 'GET', `/api/contacts/${made.zara}`)).json();
      expect(forAdmin.creator).toEqual({ kind: 'user', id: ID.edA, label: 'D:ed_a', role: 'ed' });
    });

    it('D6: history authors follow the same rule (ids only when readable)', async () => {
      expect((await call(ID.admin, 'PATCH', `/api/contacts/${made.meena}`, { status: 'Call postponed' })).statusCode).toBe(200);
      expect((await call(ID.mA1, 'PATCH', `/api/contacts/${made.meena}`, { status: 'Email sent' })).statusCode).toBe(200);
      const items = (await call(ID.mA1, 'GET', `/api/contacts/${made.meena}/history`)).json().items as { changedBy: Record<string, unknown> }[];
      const body = JSON.stringify(items);
      expect(body).not.toContain(ID.admin);
      expect(body).not.toContain(ID.edA);
      expect(items.map((i) => i.changedBy.kind)).toEqual(expect.arrayContaining(['restricted', 'you']));
      expect(items.find((i) => i.changedBy.kind === 'you')!.changedBy.id).toBe(ID.mA1);
      expect(items.filter((i) => i.changedBy.kind === 'restricted').every((i) => i.changedBy.id === null)).toBe(true);
    });

    it('responses carry exactly the documented fields (serialised through the response schema)', async () => {
      const keys = ['id', 'ownerId', 'owner', 'hrName', 'company', 'phone', 'email', 'interviewMode', 'hrCount', 'transport', 'internship',
        'address', 'status', 'followUpDate', 'notes', 'createdBy', 'creator', 'createdAt', 'updatedAt'].sort();
      const detail = (await call(ID.admin, 'GET', `/api/contacts/${made.zara}`)).json();
      expect(Object.keys(detail).sort()).toEqual(keys);
      const listed = (await list(ID.admin, `${A}&pageSize=1`)).items[0]!;
      expect(Object.keys(listed).sort()).toEqual(keys);
      const created = (await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1, company: 'B5-Keys' }))).json();
      expect(Object.keys(created).sort()).toEqual(keys);
      const patched = (await call(ID.edA, 'PATCH', `/api/contacts/${created.id}`, { notes: 'n' })).json();
      expect(Object.keys(patched).sort()).toEqual(keys);
      const moved = (await call(ID.edA, 'POST', `/api/contacts/${created.id}/reassign`, { ownerId: ID.mA2 })).json();
      expect(Object.keys(moved).sort()).toEqual(keys);
      expect(moved.owner).toEqual({ id: ID.mA2, name: 'D:m_a2' });
      for (const body of [detail, listed, created, patched, moved]) {
        expect(JSON.stringify(body)).not.toMatch(/google_?sub|owner_id|created_by|creator_email|password|token|hash/i);
      }
    });

    it('mass assignment of derived or identity fields is refused on create and edit', async () => {
      for (const key of ['owner', 'creator', 'createdAt', 'updatedAt', 'id', 'created_at']) {
        const create = await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1, [key]: key === 'owner' || key === 'creator' ? { id: ID.mA2 } : '2020-01-01T00:00:00Z' }));
        expect(create.statusCode, `create ${key}`).toBe(400);
        const edit = await call(ID.edA, 'PATCH', `/api/contacts/${made.far}`, { [key]: key === 'owner' || key === 'creator' ? { id: ID.mA2 } : '2020-01-01T00:00:00Z' });
        expect(edit.statusCode, `edit ${key}`).toBe(400);
      }
      expect((await call(ID.admin, 'GET', `/api/contacts/${made.far}`)).json().ownerId).toBe(ID.mA1);
    });

    it('a revoked session gets 401 on the list', async () => {
      const s = await signIn(ID.mA2, 'd-m-a2@svce.ac.in');
      expect((await call(s, 'GET', '/api/contacts')).statusCode).toBe(200);
      expect((await call(s, 'POST', '/auth/logout')).statusCode).toBeLessThan(300);
      expect((await call(s, 'GET', '/api/contacts')).statusCode).toBe(401);
    });

    it('D1: data routes exist only under /api; /auth and /health stay at the root', async () => {
      for (const [m, u] of [['GET', '/contacts'], ['GET', `/contacts/${made.zara}`], ['GET', '/users'], ['GET', '/teams'], ['GET', '/pitch'], ['GET', '/api/pitch'], ['GET', '/uploads']] as const) {
        const res = await call(ID.admin, m, u);
        expect(res.statusCode, u).toBe(404);
      }
      expect((await call(ID.admin, 'GET', '/auth/session')).statusCode).toBe(200);
      expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // B5 stage 3: users and teams, listing and detail. Expected sets are read from the database (as
  // postgres) so changes made by earlier blocks cannot skew them.
  // ---------------------------------------------------------------------------------------------
  describe('B5: users and teams', () => {
    type UserItem = { id: string; name: string | null; email: string; role: string; teamId: string | null; isActive: boolean };
    type UserPage = { items: UserItem[]; page: { page: number; pageSize: number; total: number; totalPages: number } };
    const users = async (who: string | Session, query = ''): Promise<UserPage> => {
      const res = await call(who, 'GET', `/api/users${query === '' ? '' : `?${query}`}`);
      expect(res.statusCode, `${query}: ${res.body}`).toBe(200);
      return res.json() as UserPage;
    };
    const ids = (p: UserPage) => p.items.map((u) => u.id).sort();
    const dbIds = async (where: string, params: unknown[] = []) =>
      (await q<{ id: string }>(`SELECT id::text AS id FROM public.users WHERE ${where}`, params)).map((r) => r.id).sort();
    const USER_KEYS = ['createdAt', 'email', 'googleLinked', 'id', 'isActive', 'name', 'role', 'teamId'];
    const TEAM_KEYS = ['activeMembers', 'ed', 'id', 'name'];
    const SECRET = /google_?sub|sub-|session|token|hash|password|secret|credential/i;
    const teamOfEdA = async () => (await q<{ id: string }>('SELECT id::text AS id FROM public.teams WHERE ed_id = $1', [ID.edA]))[0]!.id;

    describe('member', () => {
      it('lists only themselves, whatever the filters say', async () => {
        const all = await users(ID.mA1);
        expect(ids(all)).toEqual([ID.mA1]);
        expect(all.page).toEqual({ page: 1, pageSize: 50, total: 1, totalPages: 1 });
        for (const query of ['q=D%3Am_a2', 'q=d-m-b1', `teamId=${ID.teamB}`, 'role=ed', 'role=admin', 'isActive=false', 'q=svce.ac.in&role=member&page=2']) {
          const p = await users(ID.mA1, query);
          expect(p.items.every((u) => u.id === ID.mA1), query).toBe(true);
          expect(p.page.total, query).toBeLessThanOrEqual(1);
        }
        expect((await users(ID.mA1, 'q=D%3Am_a2')).page.total).toBe(0); // a teammate's name finds nothing
      });

      it.each([
        ['a teammate', () => ID.mA2], ['their ED', () => ID.edA], ['another team\'s member', () => ID.mB1],
        ['an admin', () => ID.admin], ['an inactive teammate', () => ID.mAoff], ['a user that does not exist', () => id('424242')],
        ['a malformed id', () => 'not-a-uuid'],
      ])('gets 404 not_found for %s', async (_label, uid) => {
        const res = await call(ID.mA1, 'GET', `/api/users/${uid()}`);
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ error: { code: 'not_found', message: 'User not found' } });
      });

      it('sees only their own team, with the ED as a label and no member count', async () => {
        const items = (await call(ID.mA1, 'GET', '/api/teams')).json().items as { id: string; ed: { kind: string; id: string | null }; activeMembers: number | null }[];
        expect(items.map((t) => t.id)).toEqual([ID.teamA]);
        expect(items[0]!.ed).toEqual({ kind: 'restricted', id: null, label: 'Team lead' });
        expect(items[0]!.activeMembers).toBeNull();
        expect(JSON.stringify(items)).not.toContain(ID.edA);
        for (const tid of [ID.teamB, id('434343'), 'nope']) expect((await call(ID.mA1, 'GET', `/api/teams/${tid}`)).statusCode, tid).toBe(404);
        expect((await call(ID.mA1, 'GET', `/api/teams/${ID.teamA}`)).statusCode).toBe(200);
      });
    });

    describe('ED', () => {
      it('lists exactly their team (inactive members included, flagged), never another team or an admin', async () => {
        const team = await teamOfEdA();
        const expected = await dbIds('team_id = $1', [team]);
        expect(expected.length).toBeGreaterThan(2);
        expect(ids(await users(ID.edA, 'pageSize=200'))).toEqual(expected);
        expect(ids(await users(ID.edA, 'isActive=false'))).toEqual(await dbIds('team_id = $1 AND NOT is_active', [team]));
        expect(ids(await users(ID.edA, 'isActive=false'))).toContain(ID.mAoff);
        expect(ids(await users(ID.edA, 'role=ed'))).toEqual(await dbIds(`team_id = $1 AND role = 'ed'`, [team]));
        expect(ids(await users(ID.edA, 'role=ed'))).toContain(ID.edA);
        for (const query of [`teamId=${ID.teamB}`, 'role=admin', 'q=d-m-b1', 'q=D%3Aadmin', 'q=d-ed-b']) {
          expect((await users(ID.edA, query)).page.total, query).toBe(0);
        }
      });

      it('gets 404 for users outside the team; sees an inactive teammate as inactive', async () => {
        for (const uid of [ID.mB1, ID.edB, ID.admin, ID.edFree]) expect((await call(ID.edA, 'GET', `/api/users/${uid}`)).statusCode, uid).toBe(404);
        const off = await call(ID.edA, 'GET', `/api/users/${ID.mAoff}`);
        expect(off.statusCode).toBe(200);
        expect(off.json()).toMatchObject({ id: ID.mAoff, isActive: false });
      });

      it('sees only their own team, with an accurate active-member count', async () => {
        const team = await teamOfEdA();
        const items = (await call(ID.edA, 'GET', '/api/teams')).json().items as { id: string; activeMembers: number }[];
        expect(items.map((t) => t.id)).toEqual([team]);
        const [{ n }] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM public.users WHERE team_id = $1 AND role = 'member' AND is_active`, [team]) as [{ n: number }];
        expect(items[0]!.activeMembers).toBe(n);
        expect((await call(ID.edA, 'GET', `/api/teams/${ID.teamB}`)).statusCode).toBe(404);
      });

      it('cannot use the admin user or team operations', async () => {
        expect((await call(ID.edA, 'POST', '/api/users', { name: 'D:x', email: 'd-x2@svce.ac.in', teamId: ID.teamA })).statusCode).toBe(403);
        expect((await call(ID.edA, 'PATCH', `/api/users/${ID.mA1}`, { name: 'Renamed' })).statusCode).toBe(403);
        expect((await call(ID.edA, 'PATCH', `/api/teams/${ID.teamA}`, { name: 'Renamed' })).statusCode).toBe(403);
      });
    });

    describe('admin', () => {
      it('lists everyone, with accurate totals for each filter', async () => {
        expect((await users(ID.admin, 'pageSize=200')).page.total).toBe((await dbIds('true')).length);
        expect(ids(await users(ID.admin, 'pageSize=200'))).toEqual(await dbIds('true'));
        expect(ids(await users(ID.admin, `teamId=${ID.teamB}&pageSize=200`))).toEqual(await dbIds('team_id = $1', [ID.teamB]));
        expect(ids(await users(ID.admin, 'role=ed&pageSize=200'))).toEqual(await dbIds(`role = 'ed'`));
        expect(ids(await users(ID.admin, 'isActive=false&pageSize=200'))).toEqual(await dbIds('NOT is_active'));
        expect(ids(await users(ID.admin, 'q=D-M-A1'))).toEqual([ID.mA1]); // email, case-insensitive
        expect(ids(await users(ID.admin, 'q=d%3Aed_b'))).toEqual([ID.edB]); // name
        expect(ids(await users(ID.admin, `q=${encodeURIComponent('_')}&pageSize=200`))).toEqual(await dbIds(`strpos(coalesce(name, '') || ' ' || email, '_') > 0`));
        expect((await users(ID.admin, `q=${encodeURIComponent('%')}`)).page.total).toBe(0);
      });

      it('pages deterministically in B4 order (member, ED, admin; then name, email, id)', async () => {
        const full = (await users(ID.admin, 'pageSize=200')).items;
        const expected = (await q<{ id: string }>(`SELECT id::text AS id FROM public.users ORDER BY role, name NULLS LAST, email, id`)).map((r) => r.id);
        expect(full.map((u) => u.id)).toEqual(expected);
        const seen: string[] = [];
        for (let page = 1; page <= Math.ceil(expected.length / 4); page++) {
          const p = await users(ID.admin, `pageSize=4&page=${page}`);
          expect(p.page.totalPages).toBe(Math.ceil(expected.length / 4));
          seen.push(...p.items.map((u) => u.id));
        }
        expect(seen).toEqual(expected);
        expect((await users(ID.admin, 'page=999')).items).toEqual([]);
      });

      it('sees every team with its ED named and member counts', async () => {
        const items = (await call(ID.admin, 'GET', '/api/teams')).json().items as { id: string; ed: { kind: string; id: string } }[];
        expect(items.map((t) => t.id).sort()).toEqual((await q<{ id: string }>('SELECT id::text AS id FROM public.teams')).map((r) => r.id).sort());
        expect(items.every((t) => t.ed.kind === 'user')).toBe(true);
      });
    });

    it.each([
      ['pageSize=201'], ['pageSize=0'], ['page=0'], ['page=x'], ['teamId=not-a-uuid'], [`teamId=${encodeURIComponent("1' OR '1'='1")}`], ['role=superuser'],
      ['isActive=1'], ['isActive=yes'], ['q='], [`q=${'x'.repeat(101)}`], ['googleSub=x'], ['userId=x'], ['sort=email'], ['limit=5'],
    ])('the user list refuses %s with 400 validation_failed', async (query) => {
      const res = await call(ID.admin, 'GET', `/api/users?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
      expect(res.body).not.toMatch(/select |from public|stack/i);
    });

    it('an over-long id in the path is a 400; a well-formed unknown one is 404', async () => {
      expect((await call(ID.admin, 'GET', `/api/users/${'a'.repeat(65)}`)).statusCode).toBe(400);
      expect((await call(ID.admin, 'GET', `/api/teams/${'a'.repeat(65)}`)).statusCode).toBe(400);
      expect((await call(ID.admin, 'GET', `/api/users/${id('515151')}`)).statusCode).toBe(404);
      expect((await call(ID.admin, 'GET', `/api/teams/${id('515151')}`)).statusCode).toBe(404);
    });

    it.each(["' OR 1=1 --", "x'; DROP TABLE public.users; --", "%' UNION SELECT google_sub FROM public.users --"])(
      'hostile search text %j is just text', async (hostile) => {
        expect((await users(ID.admin, `q=${encodeURIComponent(hostile)}`)).page.total).toBe(0);
        expect((await users(ID.admin, 'pageSize=200')).page.total).toBe((await dbIds('true')).length);
      });

    it('user and team responses carry exactly the documented fields: no Google subject, session or credential data', async () => {
      const bodies: string[] = [];
      for (const who of [ID.mA1, ID.edA, ID.admin]) {
        const list = await call(who, 'GET', '/api/users?pageSize=200');
        for (const u of list.json().items) expect(Object.keys(u).sort()).toEqual(USER_KEYS);
        const one = await call(who, 'GET', `/api/users/${ID.mA1}`);
        expect(Object.keys(one.json()).sort()).toEqual(USER_KEYS);
        const teams = await call(who, 'GET', '/api/teams');
        for (const t of teams.json().items) expect(Object.keys(t).sort()).toEqual(TEAM_KEYS);
        bodies.push(list.body, one.body, teams.body);
      }
      const created = await call(ID.admin, 'POST', '/api/users', { name: 'D:keys', email: 'd-keys@svce.ac.in', teamId: ID.teamB });
      expect(created.statusCode).toBe(201);
      expect(Object.keys(created.json()).sort()).toEqual(USER_KEYS);
      const patched = await call(ID.admin, 'PATCH', `/api/users/${created.json().id}`, { name: 'D:keys2' });
      expect(Object.keys(patched.json()).sort()).toEqual(USER_KEYS);
      const team = await call(ID.admin, 'GET', `/api/teams/${ID.teamA}`);
      expect(Object.keys(team.json()).sort()).toEqual(TEAM_KEYS);
      bodies.push(created.body, patched.body, team.body);
      const tokens = [...sessions.values()].flatMap((s) => [s.token, s.csrf]);
      for (const body of bodies) {
        expect(body).not.toMatch(SECRET);
        for (const t of tokens) expect(body).not.toContain(t);
      }
      await q('DELETE FROM public.users WHERE email = $1', ['d-keys@svce.ac.in']);
    });

    it('a user deactivated after sign-in is refused (401) on users and teams; the team count drops', async () => {
      const team = await teamOfEdA();
      const created = await call(ID.admin, 'POST', '/api/users', { name: 'D:temp', email: 'd-temp@svce.ac.in', teamId: team });
      expect(created.statusCode).toBe(201);
      const uid = created.json().id as string;
      const s = await signIn(uid, 'd-temp@svce.ac.in');
      expect(ids(await users(s))).toEqual([uid]);
      const before = ((await call(ID.edA, 'GET', '/api/teams')).json().items[0] as { activeMembers: number }).activeMembers;
      expect((await call(ID.admin, 'PATCH', `/api/users/${uid}`, { isActive: false })).statusCode).toBe(200);
      for (const url of ['/api/users', `/api/users/${uid}`, '/api/teams', `/api/teams/${team}`]) {
        expect((await call(s, 'GET', url)).statusCode, url).toBe(401);
      }
      expect(((await call(ID.edA, 'GET', '/api/teams')).json().items[0] as { activeMembers: number }).activeMembers).toBe(before - 1);
      const asEd = await call(ID.edA, 'GET', `/api/users/${uid}`);
      expect(asEd.json()).toMatchObject({ id: uid, isActive: false });
      await q('DELETE FROM hrdb_auth.sessions WHERE user_id = $1', [uid]);
      await q('DELETE FROM public.users WHERE id = $1', [uid]);
    });

    it('a revoked session is refused (401) on users and teams', async () => {
      const s = await signIn(ID.mA2, 'd-m-a2@svce.ac.in');
      expect((await call(s, 'GET', '/api/teams')).statusCode).toBe(200);
      expect((await call(s, 'POST', '/auth/logout')).statusCode).toBeLessThan(300);
      for (const url of ['/api/users', '/api/teams', `/api/users/${ID.mA2}`]) expect((await call(s, 'GET', url)).statusCode, url).toBe(401);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // B5 stage 4: HR pitch and upload history. Upload fixtures are inserted as postgres (no app
  // identity, so the stamping trigger keeps the given uploader and date) in March 2025, a window
  // no other record falls in, so counts are exact.
  // ---------------------------------------------------------------------------------------------
  describe('B5: HR pitch', () => {
    const PITCH_KEYS = ['body', 'displayOrder', 'id', 'sectionTitle', 'updatedAt'];
    const made: string[] = [];

    beforeAll(async () => {
      for (const [who, sectionTitle, displayOrder] of [[ID.edA, 'B5 Closing', 2], [ID.admin, 'B5 Opening', 1], [ID.edB, 'B5 Agenda', 1]] as const) {
        const res = await call(who, 'POST', '/api/hr-pitch', { sectionTitle, body: `${sectionTitle} text`, displayOrder });
        expect(res.statusCode, res.body).toBe(201);
        made.push(res.json().id);
      }
    });

    it('every role reads the same sections, ordered by display order then title', async () => {
      const expected = (await q<{ id: string }>('SELECT id::text AS id FROM public.hr_pitch ORDER BY display_order, section_title')).map((r) => r.id);
      for (const who of [ID.mA1, ID.mB1, ID.edA, ID.edB, ID.admin]) {
        const res = await call(who, 'GET', '/api/hr-pitch');
        expect(res.statusCode).toBe(200);
        expect((res.json().items as { id: string }[]).map((p) => p.id), who).toEqual(expected);
      }
      const titles = ((await call(ID.mA1, 'GET', '/api/hr-pitch')).json().items as { sectionTitle: string }[]).map((p) => p.sectionTitle);
      expect(titles.filter((t) => t.startsWith('B5 '))).toEqual(['B5 Agenda', 'B5 Opening', 'B5 Closing']);
    });

    it('members cannot write; EDs of any team and the admin can', async () => {
      const [closing] = made as [string];
      expect((await call(ID.mA1, 'POST', '/api/hr-pitch', { sectionTitle: 'M', body: 'm' })).statusCode).toBe(403);
      expect((await call(ID.mB1, 'PATCH', `/api/hr-pitch/${closing}`, { body: 'm' })).statusCode).toBe(403);
      expect((await call(ID.mA1, 'DELETE', `/api/hr-pitch/${closing}`)).statusCode).toBe(403);
      const byEdB = await call(ID.edB, 'PATCH', `/api/hr-pitch/${closing}`, { body: 'Edited by B', displayOrder: 3 });
      expect(byEdB.statusCode).toBe(200);
      expect(byEdB.json()).toMatchObject({ id: closing, body: 'Edited by B', displayOrder: 3, sectionTitle: 'B5 Closing' });
      expect((await q<{ updated_by: string }>('SELECT updated_by::text AS updated_by FROM public.hr_pitch WHERE id = $1', [closing]))[0]!.updated_by).toBe(ID.edB);
      expect((await call(ID.mA1, 'GET', '/api/hr-pitch')).json().items.find((p: { id: string }) => p.id === closing).body).toBe('Edited by B');
    });

    it('responses carry exactly the documented fields: no updated_by or other internals', async () => {
      const bodies: string[] = [];
      const list = await call(ID.mA1, 'GET', '/api/hr-pitch');
      for (const p of list.json().items) expect(Object.keys(p).sort()).toEqual(PITCH_KEYS);
      const created = await call(ID.admin, 'POST', '/api/hr-pitch', { sectionTitle: 'B5 Keys', body: 'k' });
      expect(Object.keys(created.json()).sort()).toEqual(PITCH_KEYS);
      const patched = await call(ID.edA, 'PATCH', `/api/hr-pitch/${created.json().id}`, { body: 'k2' });
      expect(Object.keys(patched.json()).sort()).toEqual(PITCH_KEYS);
      bodies.push(list.body, created.body, patched.body);
      for (const body of bodies) {
        expect(body).not.toMatch(/updated_?by|google|session|token|hash|password/i);
        for (const uid of [ID.admin, ID.edA, ID.edB]) expect(body).not.toContain(uid);
      }
      const del = await call(ID.admin, 'DELETE', `/api/hr-pitch/${created.json().id}`);
      expect(del.statusCode).toBe(204);
      expect(del.body).toBe('');
    });

    it.each([
      ['an empty title', { sectionTitle: '  ', body: 'x' }],
      ['a missing body', { sectionTitle: 'T' }],
      ['an over-long body', { sectionTitle: 'T', body: 'x'.repeat(20_001) }],
      ['a negative display order', { sectionTitle: 'T', body: 'x', displayOrder: -1 }],
      ['a fractional display order', { sectionTitle: 'T', body: 'x', displayOrder: 1.5 }],
      ['updatedBy', { sectionTitle: 'T', body: 'x', updatedBy: ID.admin }],
      ['updatedAt', { sectionTitle: 'T', body: 'x', updatedAt: '2020-01-01T00:00:00Z' }],
      ['an id', { sectionTitle: 'T', body: 'x', id: id('777') }],
    ])('a create with %s is a 400', async (_l, payload) => {
      const res = await call(ID.edA, 'POST', '/api/hr-pitch', payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
    });

    it('edits need at least one known field; bad and unknown ids are 400 or 404', async () => {
      const [closing] = made as [string];
      expect((await call(ID.edA, 'PATCH', `/api/hr-pitch/${closing}`, {})).statusCode).toBe(400);
      expect((await call(ID.edA, 'PATCH', `/api/hr-pitch/${closing}`, { updatedBy: ID.admin })).statusCode).toBe(400);
      expect((await call(ID.edA, 'PATCH', `/api/hr-pitch/${closing}`, { sectionTitle: 'b5 opening' })).json().error.code).toBe('pitch_section_exists');
      for (const bad of ['not-a-uuid', id('878787')]) {
        expect((await call(ID.edA, 'PATCH', `/api/hr-pitch/${bad}`, { body: 'x' })).statusCode, bad).toBe(404);
        expect((await call(ID.edA, 'DELETE', `/api/hr-pitch/${bad}`)).statusCode, bad).toBe(404);
      }
      expect((await call(ID.edA, 'DELETE', `/api/hr-pitch/${'a'.repeat(65)}`)).statusCode).toBe(400);
    });

    afterAll(async () => {
      await q(`DELETE FROM public.hr_pitch WHERE section_title LIKE 'B5 %'`);
    });
  });

  describe('B5: upload history', () => {
    type Label = { kind: string; id: string | null; label: string; role?: string };
    type Upload = { id: string; fileName: string; uploadedBy: string | null; uploader: Label; forMemberId: string | null; forMember: Label | null };
    type UploadPage = { items: Upload[]; page: { page: number; pageSize: number; total: number; totalPages: number } };
    const W = 'from=2025-03-01&to=2025-03-31';
    const UPLOAD_KEYS = ['createdAt', 'fileName', 'forMember', 'forMemberId', 'id', 'rowsAdded', 'rowsSkipped', 'rowsTotal', 'uploadedBy', 'uploader'];
    const U: Record<string, string> = {};
    let mA2: Session;
    const list = async (who: string | Session, query: string): Promise<UploadPage> => {
      const res = await call(who, 'GET', `/api/uploads?${query}`);
      expect(res.statusCode, `${query}: ${res.body}`).toBe(200);
      return res.json() as UploadPage;
    };
    const names = async (who: string | Session, query = W) => (await list(who, `${query}&pageSize=100`)).items.map((u) => u.fileName).sort();

    beforeAll(async () => {
      const add = async (key: string, by: string, forId: string | null, at: string) => {
        U[key] = (await q<{ id: string }>(
          `INSERT INTO public.uploads (uploaded_by, for_member_id, file_name, rows_total, rows_added, rows_skipped, created_at)
           VALUES ($1, $2, $3, 3, 2, 1, $4) RETURNING id::text AS id`, [by, forId, `B5U-${key}.csv`, at]))[0]!.id;
      };
      await add('a', ID.edA, ID.mA1, '2025-03-01T04:30:00Z');
      await add('adm', ID.admin, ID.mA1, '2025-03-02T04:30:00Z');
      await add('nullA', ID.edA, null, '2025-03-03T04:30:00Z');
      await add('b', ID.edB, ID.mB1, '2025-03-04T04:30:00Z');
      await add('nullB', ID.edB, null, '2025-03-05T04:30:00Z');
      await add('nullAdm', ID.admin, null, '2025-03-05T18:45:00Z'); // 2025-03-06 00:15 in India
      for (let i = 0; i < 4; i++) await add(`tie${i}`, ID.edA, ID.mA2, '2025-03-07T04:30:00Z');
      await add('off', ID.edA, ID.mAoff, '2025-03-08T04:30:00Z');
      mA2 = await signIn(ID.mA2, 'd-m-a2@svce.ac.in');
    });

    afterAll(async () => {
      await q(`DELETE FROM public.uploads WHERE file_name LIKE 'B5U-%' OR file_name LIKE 'B5BULK-%'`);
    });

    it('a member sees only uploads addressed to them', async () => {
      expect(await names(ID.mA1)).toEqual(['B5U-a.csv', 'B5U-adm.csv']);
      expect(await names(mA2)).toEqual(['B5U-tie0.csv', 'B5U-tie1.csv', 'B5U-tie2.csv', 'B5U-tie3.csv']);
      expect(await names(ID.mB1)).toEqual(['B5U-b.csv']);
    });

    it('an ED sees their team\'s uploads, including unaddressed ones by their team, and nothing of other teams', async () => {
      expect(await names(ID.edA)).toEqual(['B5U-a.csv', 'B5U-adm.csv', 'B5U-nullA.csv', 'B5U-off.csv', 'B5U-tie0.csv', 'B5U-tie1.csv', 'B5U-tie2.csv', 'B5U-tie3.csv']);
      expect(await names(ID.edB)).toEqual(['B5U-b.csv', 'B5U-nullB.csv']);
    });

    it('the admin sees every upload', async () => {
      const p = await list(ID.admin, `${W}&pageSize=100`);
      expect(p.page.total).toBe(11);
      expect(p.items.map((u) => u.fileName)).toContain('B5U-nullAdm.csv');
    });

    it.each([
      ['member A1', () => ID.mA1, ['b', 'nullA', 'nullB', 'nullAdm', 'tie0', 'off']],
      ['ED A', () => ID.edA, ['b', 'nullB', 'nullAdm']],
      ['ED B', () => ID.edB, ['a', 'adm', 'nullA', 'nullAdm', 'tie0']],
      ['member B1', () => ID.mB1, ['a', 'nullB', 'nullAdm']],
    ])('%s gets 404 for uploads outside their scope', async (_l, who, keys) => {
      for (const k of keys) {
        const res = await call(who(), 'GET', `/api/uploads/${U[k]}`);
        expect(res.statusCode, k).toBe(404);
        expect(res.json()).toEqual({ error: { code: 'not_found', message: 'Upload not found' } });
      }
    });

    it('bad and unknown ids: malformed or missing is 404, over-long is 400', async () => {
      for (const bad of ['not-a-uuid', id('989898')]) expect((await call(ID.admin, 'GET', `/api/uploads/${bad}`)).statusCode, bad).toBe(404);
      expect((await call(ID.admin, 'GET', `/api/uploads/${'a'.repeat(65)}`)).statusCode).toBe(400);
    });

    it('filters only narrow: naming someone outside the scope gives an empty list', async () => {
      expect((await list(ID.edA, `${W}&forMemberId=${ID.mB1}`)).page.total).toBe(0);
      expect((await list(ID.mA1, `${W}&forMemberId=${ID.mA2}`)).page.total).toBe(0);
      expect((await list(ID.mB1, `${W}&forMemberId=${ID.mA1}`)).page.total).toBe(0);
      expect((await list(ID.admin, `${W}&forMemberId=${ID.mA2}`)).page.total).toBe(4);
      expect((await list(ID.edA, `${W}&forMemberId=${ID.mAoff}`)).items.map((u) => u.fileName)).toEqual(['B5U-off.csv']);
    });

    it('date filters are calendar days in Asia/Kolkata', async () => {
      expect(await names(ID.admin, 'from=2025-03-06&to=2025-03-06')).toEqual(['B5U-nullAdm.csv']); // 18:45 UTC on the 5th
      expect(await names(ID.admin, 'from=2025-03-05&to=2025-03-05')).toEqual(['B5U-nullB.csv']);
      expect(await names(ID.admin, 'from=2025-03-07&to=2025-03-07')).toEqual(['B5U-tie0.csv', 'B5U-tie1.csv', 'B5U-tie2.csv', 'B5U-tie3.csv']);
      expect((await list(ID.admin, 'to=2025-02-28')).items.some((u) => u.fileName.startsWith('B5U-'))).toBe(false);
    });

    it('pages newest first with the id tie-breaker: accurate totals, no gaps, no repeats', async () => {
      const expected = (await q<{ id: string }>(`SELECT id::text AS id FROM public.uploads WHERE file_name LIKE 'B5U-%' ORDER BY created_at DESC, id`)).map((r) => r.id);
      const seen: string[] = [];
      for (let page = 1; page <= 3; page++) {
        const p = await list(ID.admin, `${W}&pageSize=4&page=${page}`);
        expect(p.page).toEqual({ page, pageSize: 4, total: 11, totalPages: 3 });
        seen.push(...p.items.map((u) => u.id));
      }
      expect(seen).toEqual(expected);
      expect(await list(ID.admin, `${W}&page=9`)).toEqual({ items: [], page: { page: 9, pageSize: 50, total: 11, totalPages: 1 } });
      expect(await list(ID.mA1, 'from=2001-01-01&to=2001-01-31')).toEqual({ items: [], page: { page: 1, pageSize: 50, total: 0, totalPages: 0 } });
    });

    it('the B4 500-row cap is gone: totals and later pages cover every record', async () => {
      await q(`INSERT INTO public.uploads (uploaded_by, for_member_id, file_name, rows_total, rows_added, rows_skipped, created_at)
               SELECT $1, $2, 'B5BULK-' || g || '.csv', 1, 1, 0, timestamptz '2024-01-10 04:30:00+00' + g * interval '1 minute'
                 FROM generate_series(1, 520) g`, [ID.edA, ID.mA1]);
      const first = await list(ID.admin, 'from=2024-01-01&to=2024-01-31&pageSize=100');
      expect(first.page).toEqual({ page: 1, pageSize: 100, total: 520, totalPages: 6 });
      const last = await list(ID.mA1, 'from=2024-01-01&to=2024-01-31&pageSize=100&page=6');
      expect(last.page.total).toBe(520);
      expect(last.items).toHaveLength(20);
      expect(last.items.at(-1)!.fileName).toBe('B5BULK-1.csv');
    });

    it('C10 labels: a member sees the uploader as a label with no id, and themselves as recipient', async () => {
      const a = (await call(ID.mA1, 'GET', `/api/uploads/${U.a}`)).json() as Upload;
      expect(a.uploader).toEqual({ kind: 'restricted', id: null, label: 'Team lead or admin' });
      expect(a.uploadedBy).toBeNull();
      expect(a.forMember).toEqual({ kind: 'you', id: ID.mA1, label: 'You', role: 'member' });
      expect(a.forMemberId).toBe(ID.mA1);
      const body = (await call(ID.mA1, 'GET', `/api/uploads?${W}`)).body;
      expect(body).not.toContain(ID.edA);
      expect(body).not.toContain(ID.admin);
    });

    it('C10 labels: an ED sees themselves and their team named, the admin as a label', async () => {
      const adm = (await call(ID.edA, 'GET', `/api/uploads/${U.adm}`)).json() as Upload;
      expect(adm.uploader).toEqual({ kind: 'restricted', id: null, label: 'Admin or another team' });
      expect(adm.uploadedBy).toBeNull();
      expect(adm.forMember).toEqual({ kind: 'user', id: ID.mA1, label: 'D:m_a1', role: 'member' });
      const nullA = (await call(ID.edA, 'GET', `/api/uploads/${U.nullA}`)).json() as Upload;
      expect(nullA.uploader).toEqual({ kind: 'you', id: ID.edA, label: 'You', role: 'ed' });
      expect(nullA.uploadedBy).toBe(ID.edA);
      expect(nullA.forMember).toBeNull();
      expect(nullA.forMemberId).toBeNull();
      expect((await call(ID.edA, 'GET', `/api/uploads?${W}&pageSize=100`)).body).not.toContain(ID.admin);
    });

    it('C10 labels: the admin sees everyone named; uploader and recipient stay distinct', async () => {
      const b = (await call(ID.admin, 'GET', `/api/uploads/${U.b}`)).json() as Upload;
      expect(b.uploader).toEqual({ kind: 'user', id: ID.edB, label: 'D:ed_b', role: 'ed' });
      expect(b.forMember).toEqual({ kind: 'user', id: ID.mB1, label: 'D:m_b1', role: 'member' });
      expect([b.uploadedBy, b.forMemberId]).toEqual([ID.edB, ID.mB1]);
      const nullB = (await call(ID.admin, 'GET', `/api/uploads/${U.nullB}`)).json() as Upload;
      expect([nullB.uploadedBy, nullB.forMemberId, nullB.forMember]).toEqual([ID.edB, null, null]);
    });

    it.each([
      ['pageSize=101'], ['pageSize=0'], ['page=0'], ['page=x'], ['forMemberId=not-a-uuid'], [`forMemberId=${encodeURIComponent("1' OR '1'='1")}`],
      ['from=2025-02-30'], ['from=yesterday'], ['from=2025-03-10&to=2025-03-01'], ['uploadedBy=x'], ['limit=5'], ['q=leads'], ['teamId=x'],
    ])('the upload list refuses %s with 400 validation_failed', async (query) => {
      const res = await call(ID.admin, 'GET', `/api/uploads?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
      expect(res.body).not.toMatch(/select |from public|stack/i);
    });

    it('responses carry exactly the documented fields, for every role and for a new record', async () => {
      const bodies: string[] = [];
      for (const who of [ID.mA1, ID.edA, ID.admin]) {
        const res = await call(who, 'GET', `/api/uploads?${W}&pageSize=100`);
        for (const u of res.json().items) expect(Object.keys(u).sort()).toEqual(UPLOAD_KEYS);
        const one = await call(who, 'GET', `/api/uploads/${U.a}`);
        expect(Object.keys(one.json()).sort()).toEqual(UPLOAD_KEYS);
        bodies.push(res.body, one.body);
      }
      const contactsBefore = (await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n;
      const created = await call(ID.edA, 'POST', '/api/uploads', { fileName: 'B5U-new.csv', forMemberId: ID.mA1, rowsTotal: 5, rowsAdded: 5, rowsSkipped: 0 });
      expect(created.statusCode).toBe(201);
      expect(Object.keys(created.json()).sort()).toEqual(UPLOAD_KEYS);
      expect(created.json()).toMatchObject({ uploadedBy: ID.edA, forMemberId: ID.mA1, rowsAdded: 5 });
      expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n).toBe(contactsBefore); // record only (D10)
      bodies.push(created.body);
      const tokens = [...sessions.values()].flatMap((s) => [s.token, s.csrf]);
      for (const body of bodies) {
        expect(body).not.toMatch(/google_?sub|session|token|hash|password|uploaded_by|for_member_id|_email/i);
        for (const t of tokens) expect(body).not.toContain(t);
      }
    });

    it('a create cannot set the uploader, the date or a label', async () => {
      const base = { fileName: 'B5U-x.csv', forMemberId: ID.mA1, rowsTotal: 1, rowsAdded: 1, rowsSkipped: 0 };
      for (const extra of [{ uploadedBy: ID.admin }, { uploader: { id: ID.admin } }, { createdAt: '2020-01-01T00:00:00Z' }, { forMember: { id: ID.mA2 } }, { id: id('6') }]) {
        expect((await call(ID.edA, 'POST', '/api/uploads', { ...base, ...extra })).statusCode, JSON.stringify(extra)).toBe(400);
      }
      expect((await call(ID.admin, 'POST', '/api/uploads', { ...base, forMemberId: null })).statusCode).toBe(400); // B4: a recipient is required
    });

    it('revoked and deactivated sessions get 401 on pitch and uploads', async () => {
      const s = await signIn(ID.mA2, 'd-m-a2@svce.ac.in');
      expect((await call(s, 'GET', '/api/uploads')).statusCode).toBe(200);
      expect((await call(s, 'POST', '/auth/logout')).statusCode).toBeLessThan(300);
      for (const url of ['/api/uploads', `/api/uploads/${U.tie0}`, '/api/hr-pitch']) expect((await call(s, 'GET', url)).statusCode, url).toBe(401);
      const created = await call(ID.admin, 'POST', '/api/users', { name: 'D:temp4', email: 'd-temp4@svce.ac.in', teamId: ID.teamB });
      const uid = created.json().id as string;
      const t = await signIn(uid, 'd-temp4@svce.ac.in');
      expect((await call(t, 'GET', '/api/hr-pitch')).statusCode).toBe(200);
      expect((await call(ID.admin, 'PATCH', `/api/users/${uid}`, { isActive: false })).statusCode).toBe(200);
      for (const url of ['/api/uploads', '/api/hr-pitch']) expect((await call(t, 'GET', url)).statusCode, url).toBe(401);
      await q('DELETE FROM hrdb_auth.sessions WHERE user_id = $1', [uid]);
      await q('DELETE FROM public.users WHERE id = $1', [uid]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  // B5 stage 5: dashboard. A separate world (teams "D:team Dash" and "D:team Echo", an unassigned
  // member, a team-less ED) inserted as postgres with exact statuses, follow-up dates and creation
  // instants, so member and ED figures are exact. Admin figures are checked against the database.
  // ---------------------------------------------------------------------------------------------
  describe('B5: dashboard', () => {
    const D = {
      teamD: id('700'), edD: id('701'), d1: id('702'), d2: id('703'), dOff: id('704'),
      teamE: id('710'), edE: id('711'), e1: id('712'), eEmpty: id('713'),
      u0: id('720'), y1: id('721'), lone: id('722'),
    };
    const STATUSES = ['Not contacted', 'Email sent', 'Awaiting response', 'Call postponed', 'Accepted invite', 'Called declined',
      'Emailed declined', 'Wrong number', 'Not reachable', 'Blacklisted'];
    const zeros = () => Object.fromEntries(STATUSES.map((s) => [s, 0]));
    let T = '';
    let seq = 7_700_000_000;
    const istMidnight = (date: string) => `${date}T00:00:00+05:30`;
    const add = async (owner: string, status: string, follow: string | null, createdAt: string | null = null) => {
      await q(`INSERT INTO public.contacts (owner_id, hr_name, company, phone, status, follow_up_date, created_at)
               VALUES ($1, 'Dash HR', 'B5D-Co', $2, $3::public.contact_status, $4::date, coalesce($5::timestamptz, now()))`,
        [owner, String(seq++), status, follow, createdAt]);
    };
    type Dash = {
      scope: string; asOf: string; period: { from: string; to: string };
      contacts: { total: number; byStatus: Record<string, number>; followUps: { overdue: number; dueToday: number; next7Days: number; unscheduled: number }; addedInPeriod: number };
      team?: { members: { id: string; name: string | null; role: string; isActive: boolean; total: number; overdue: number; byStatus: Record<string, number> }[] };
      teams?: { id: string; name: string; activeMembers: number; total: number; overdue: number; addedInPeriod: number }[];
      noTeam?: { total: number };
    };
    const dash = async (who: string | Session, query = ''): Promise<Dash> => {
      const res = await call(who, 'GET', `/api/dashboard${query === '' ? '' : `?${query}`}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as Dash;
    };
    /** The service called directly as the given user (hrdb_app, RLS), with a fixed "today". */
    const dashAt = (userId: string, today: string, query: { from?: string; to?: string } = {}) =>
      withUserTransaction(app.db, toTrustedUserId(userId), async (tx) => getDashboard(tx, await loadActor(tx, userId), query, { today }), { readOnly: true });

    beforeAll(async () => {
      T = (await q<{ d: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date)::text AS d`))[0]!.d;
      await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
        ($1, 'D:dash ed', 'd-dash-ed@svce.ac.in', 'ed', NULL, true),
        ($2, 'D:echo ed', 'd-echo-ed@svce.ac.in', 'ed', NULL, true),
        ($3, 'D:lone ed', 'd-lone-ed@svce.ac.in', 'ed', NULL, true)`, [D.edD, D.edE, D.lone]);
      await q(`INSERT INTO public.teams (id, name, ed_id) VALUES ($1, 'D:team Dash', $2), ($3, 'D:team Echo', $4)`, [D.teamD, D.edD, D.teamE, D.edE]);
      await q('UPDATE public.users SET team_id = $1 WHERE id = $2', [D.teamD, D.edD]);
      await q('UPDATE public.users SET team_id = $1 WHERE id = $2', [D.teamE, D.edE]);
      await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
        ($1, 'D:dash d1', 'd-dash-d1@svce.ac.in', 'member', $8, true),
        ($2, 'D:dash d2', 'd-dash-d2@svce.ac.in', 'member', $8, true),
        ($3, 'D:dash off', 'd-dash-off@svce.ac.in', 'member', $8, true),
        ($4, 'D:echo e1', 'd-echo-e1@svce.ac.in', 'member', $9, true),
        ($5, 'D:echo empty', 'd-echo-empty@svce.ac.in', 'member', $9, true),
        ($6, 'D:no team', 'd-no-team@svce.ac.in', 'member', NULL, true),
        ($7, 'D:year', 'd-year@svce.ac.in', 'member', NULL, true)`,
        [D.d1, D.d2, D.dOff, D.e1, D.eEmpty, D.u0, D.y1, D.teamD, D.teamE]);

      const day = (n: number) => addDays(T, n);
      // d1: every follow-up bucket, closed and open statuses alike.
      await add(D.d1, 'Not contacted', day(-1));
      await add(D.d1, 'Blacklisted', day(-30));
      await add(D.d1, 'Accepted invite', day(0));
      await add(D.d1, 'Email sent', day(1));
      await add(D.d1, 'Email sent', day(7));
      await add(D.d1, 'Wrong number', day(8), istMidnight(day(-6)));                        // first instant of the period: added
      await add(D.d1, 'Not reachable', null, `${day(-7)}T23:59:59+05:30`);                    // last instant before it: not added
      // d2, the (later) inactive member and the ED own the rest of team Dash's contacts.
      await add(D.d2, 'Called declined', day(-1), istMidnight(day(-10)));
      await add(D.d2, 'Emailed declined', null);
      await add(D.dOff, 'Awaiting response', day(-2));
      await add(D.edD, 'Call postponed', day(0));
      // team Echo and the unassigned member.
      await add(D.e1, 'Email sent', day(-5));
      await add(D.e1, 'Not contacted', null);
      await add(D.u0, 'Not contacted', day(-1));
      // y1: fixed dates around the turn of 2026/2027, for the date-boundary tests.
      await add(D.y1, 'Blacklisted', '2026-12-30', '2026-12-24T18:30:00Z');       // 2026-12-25 00:00:00 IST
      await add(D.y1, 'Email sent', '2026-12-31', '2026-12-24T18:29:59Z');        // 2026-12-24 23:59:59 IST
      await add(D.y1, 'Wrong number', '2027-01-01', '2026-12-31T18:30:00Z');      // 2027-01-01 00:00:00 IST
      await add(D.y1, 'Not reachable', '2027-01-07', '2026-12-31T18:29:59Z');     // 2026-12-31 23:59:59 IST
      await add(D.y1, 'Accepted invite', '2027-01-08', '2026-11-01T00:00:00Z');
      await add(D.y1, 'Called declined', '2027-02-28', '2026-11-01T00:00:00Z');
      await add(D.y1, 'Email sent', '2027-03-08', '2026-11-01T00:00:00Z');
      await q('UPDATE public.users SET is_active = false WHERE id = $1', [D.dOff]);

      for (const [uid, email] of [[D.d1, 'd-dash-d1@svce.ac.in'], [D.edD, 'd-dash-ed@svce.ac.in'], [D.edE, 'd-echo-ed@svce.ac.in'],
        [D.e1, 'd-echo-e1@svce.ac.in'], [D.eEmpty, 'd-echo-empty@svce.ac.in'], [D.lone, 'd-lone-ed@svce.ac.in']] as const) {
        await signIn(uid, email);
      }
    });

    it('a member: own contacts only, every status bucket, exact follow-up and period counts', async () => {
      const d = await dash(D.d1);
      expect(Object.keys(d).sort()).toEqual(['asOf', 'contacts', 'period', 'scope']);
      expect(d.scope).toBe('own');
      expect(d.asOf).toBe(T);
      expect(d.period).toEqual({ from: addDays(T, -6), to: T });
      expect(d.contacts).toEqual({
        total: 7,
        byStatus: { ...zeros(), 'Not contacted': 1, Blacklisted: 1, 'Accepted invite': 1, 'Email sent': 2, 'Wrong number': 1, 'Not reachable': 1 },
        followUps: { overdue: 2, dueToday: 1, next7Days: 2, unscheduled: 1 },
        addedInPeriod: 6,
      });
    });

    it('overdue counts every status (D5): Blacklisted and declined contacts included; due today is not overdue', async () => {
      const d = await dash(D.edD);
      expect(d.contacts.followUps.overdue).toBe(4); // Not contacted, Blacklisted, Called declined, Awaiting response
      expect(d.contacts.followUps.dueToday).toBe(2); // Accepted invite (member) and Call postponed (ED): not overdue
    });

    it('an ED: their team\'s contacts, a per-user breakdown that adds up, and nothing of other teams', async () => {
      const d = await dash(D.edD);
      expect(Object.keys(d).sort()).toEqual(['asOf', 'contacts', 'period', 'scope', 'team']);
      expect(d.scope).toBe('team');
      expect(d.contacts).toEqual({
        total: 11,
        byStatus: { ...zeros(), 'Not contacted': 1, Blacklisted: 1, 'Accepted invite': 1, 'Email sent': 2, 'Wrong number': 1, 'Not reachable': 1,
          'Called declined': 1, 'Emailed declined': 1, 'Awaiting response': 1, 'Call postponed': 1 },
        followUps: { overdue: 4, dueToday: 2, next7Days: 2, unscheduled: 2 },
        addedInPeriod: 9,
      });
      const members = d.team!.members;
      expect(members.map((m) => [m.id, m.role, m.isActive, m.total, m.overdue])).toEqual([
        [D.d1, 'member', true, 7, 2],
        [D.d2, 'member', true, 2, 1],
        [D.dOff, 'member', false, 1, 1],
        [D.edD, 'ed', true, 1, 0],
      ]);
      expect(members.reduce((n, m) => n + m.total, 0)).toBe(d.contacts.total);
      for (const s of STATUSES) expect(members.reduce((n, m) => n + m.byStatus[s]!, 0), s).toBe(d.contacts.byStatus[s]);
      const body = JSON.stringify(d);
      for (const other of [D.teamE, D.edE, D.e1, D.u0, D.y1, ID.mA1, ID.edA, ID.admin]) expect(body).not.toContain(other);
      expect(body).not.toContain('Echo');
    });

    it('the other ED sees only their own team; a member never gets team or system figures', async () => {
      const e = await dash(D.edE);
      expect(e.contacts.total).toBe(2);
      expect(e.contacts.followUps.overdue).toBe(1);
      expect(e.team!.members.map((m) => [m.id, m.total])).toEqual([[D.e1, 2], [D.eEmpty, 0], [D.edE, 0]]);
      expect(JSON.stringify(e)).not.toContain(D.d1);
      const m = await dash(D.e1);
      expect(m.contacts.total).toBe(2);
      expect(m).not.toHaveProperty('team');
      expect(m).not.toHaveProperty('teams');
      expect(m).not.toHaveProperty('noTeam');
    });

    it('the admin: every contact, per-team and no-team totals that add up to the whole', async () => {
      const d = await dash(ID.admin);
      expect(Object.keys(d).sort()).toEqual(['asOf', 'contacts', 'noTeam', 'period', 'scope', 'teams']);
      expect(d.scope).toBe('all');
      const [all] = await q<{ total: number; overdue: number; due: number; none: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE follow_up_date < $1::date)::int AS overdue,
                count(*) FILTER (WHERE follow_up_date = $1::date)::int AS due, count(*) FILTER (WHERE follow_up_date IS NULL)::int AS none
           FROM public.contacts`, [T]) as [{ total: number; overdue: number; due: number; none: number }];
      expect(d.contacts.total).toBe(all.total);
      expect(d.contacts.followUps.overdue).toBe(all.overdue);
      expect(d.contacts.followUps.dueToday).toBe(all.due);
      expect(d.contacts.followUps.unscheduled).toBe(all.none);
      expect(Object.values(d.contacts.byStatus).reduce((a, b) => a + b, 0)).toBe(all.total);
      const teams = d.teams!;
      expect(teams.map((t) => t.id).sort()).toEqual((await q<{ id: string }>('SELECT id::text AS id FROM public.teams')).map((r) => r.id).sort());
      expect(teams.find((t) => t.id === D.teamD)).toEqual({ id: D.teamD, name: 'D:team Dash', activeMembers: 2, total: 11, overdue: 4, addedInPeriod: 9 });
      expect(teams.find((t) => t.id === D.teamE)).toEqual({ id: D.teamE, name: 'D:team Echo', activeMembers: 2, total: 2, overdue: 1, addedInPeriod: 2 });
      const [{ n }] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM public.contacts c JOIN public.users u ON u.id = c.owner_id WHERE u.team_id IS NULL`) as [{ n: number }];
      expect(d.noTeam).toEqual({ total: n });
      expect(n).toBeGreaterThanOrEqual(8); // u0 and y1 at least
      expect(teams.reduce((a, t) => a + t.total, 0) + d.noTeam!.total).toBe(d.contacts.total);
    });

    it('empty datasets: a member with no contacts and an ED with no team get zeros, not errors', async () => {
      const empty = await dash(D.eEmpty);
      expect(empty.contacts).toEqual({ total: 0, byStatus: zeros(), followUps: { overdue: 0, dueToday: 0, next7Days: 0, unscheduled: 0 }, addedInPeriod: 0 });
      const lone = await dash(D.lone);
      expect(lone.scope).toBe('team');
      expect(lone.contacts.total).toBe(0);
      expect(lone.contacts.byStatus).toEqual(zeros());
      expect(lone.team).toEqual({ members: [] });
    });

    it('an explicit period counts contacts created on those IST days only', async () => {
      expect((await dash(D.edD, `from=${addDays(T, -10)}&to=${addDays(T, -10)}`)).contacts.addedInPeriod).toBe(1);
      const d = await dash(D.d1, `from=${addDays(T, -7)}&to=${addDays(T, -7)}`);
      expect(d.period).toEqual({ from: addDays(T, -7), to: addDays(T, -7) });
      expect(d.contacts.addedInPeriod).toBe(1); // 23:59:59 IST on that day
      expect(d.contacts.total).toBe(7); // the period never changes totals or follow-ups
      expect((await dash(D.d1, 'from=2001-01-01&to=2001-01-31')).contacts.addedInPeriod).toBe(0);
    });

    it('one date per response: asOf is today in IST and the follow-up buckets partition the total', async () => {
      const before = (await q<{ d: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date)::text AS d`))[0]!.d;
      const d = await dash(D.d1);
      const after = (await q<{ d: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Kolkata')::date)::text AS d`))[0]!.d;
      expect([before, after]).toContain(d.asOf);
      const f = d.contacts.followUps;
      const later = 1; // the Wrong number contact, 8 days ahead
      expect(f.overdue + f.dueToday + f.next7Days + f.unscheduled + later).toBe(d.contacts.total);
    });

    it('IST midnight: an instant one second before 00:00 IST is the previous day', async () => {
      const [r] = await q<{ a: string; b: string }>(
        `SELECT ((timestamptz '2026-12-31 18:29:59+00') AT TIME ZONE 'Asia/Kolkata')::date::text AS a,
                ((timestamptz '2026-12-31 18:30:00+00') AT TIME ZONE 'Asia/Kolkata')::date::text AS b`) as [{ a: string; b: string }];
      expect(r).toEqual({ a: '2026-12-31', b: '2027-01-01' });
    });

    it('year end: 31 Dec 2026 and 1 Jan 2027 (just after IST midnight) split overdue, due today and next 7 days correctly', async () => {
      const dec31 = await dashAt(D.y1, '2026-12-31');
      expect(dec31.asOf).toBe('2026-12-31');
      expect(dec31.period).toEqual({ from: '2026-12-25', to: '2026-12-31' });
      expect(dec31.contacts.followUps).toEqual({ overdue: 1, dueToday: 1, next7Days: 2, unscheduled: 0 });
      expect(dec31.contacts.addedInPeriod).toBe(2); // 25 Dec 00:00:00 and 31 Dec 23:59:59 IST
      const jan1 = await dashAt(D.y1, '2027-01-01');
      expect(jan1.period).toEqual({ from: '2026-12-26', to: '2027-01-01' });
      expect(jan1.contacts.followUps).toEqual({ overdue: 2, dueToday: 1, next7Days: 2, unscheduled: 0 }); // 31 Dec is now overdue
      expect(jan1.contacts.addedInPeriod).toBe(2); // 31 Dec 23:59:59 and 1 Jan 00:00:00 IST
    });

    it('month end: on 1 Mar 2027 the period reaches back into February and 28 Feb is overdue', async () => {
      const mar1 = await dashAt(D.y1, '2027-03-01');
      expect(mar1.period).toEqual({ from: '2027-02-23', to: '2027-03-01' });
      expect(mar1.contacts.followUps).toEqual({ overdue: 6, dueToday: 0, next7Days: 1, unscheduled: 0 }); // 8 Mar is the 7th day
      const feb28 = await dashAt(D.y1, '2027-02-28');
      expect(feb28.contacts.followUps).toEqual({ overdue: 5, dueToday: 1, next7Days: 0, unscheduled: 0 });
    });

    it('the date override cannot widen scope: y1 sees only their own contacts on any date', async () => {
      const d = await dashAt(D.y1, '2030-01-01');
      expect(d.contacts.total).toBe(7);
      expect(d.contacts.followUps.overdue).toBe(7);
    });

    it.each([
      ['from=2026-01-01'], ['to=2026-01-01'], ['from=2026-01-10&to=2026-01-01'], ['from=2025-01-01&to=2026-01-03'],
      ['from=2026-02-30&to=2026-03-01'], ['from=today&to=today'], ['scope=all'], ['teamId=x'], ['userId=x'], ['role=admin'],
      ['asOf=2026-01-01'], ['today=2026-01-01'], ['page=1'],
    ])('the dashboard refuses %s with 400 validation_failed', async (query) => {
      const res = await call(D.d1, 'GET', `/api/dashboard?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
      expect(res.body).not.toMatch(/select |from public|stack/i);
    });

    it('a period of exactly 366 days is accepted', async () => {
      expect((await call(D.d1, 'GET', '/api/dashboard?from=2026-01-01&to=2027-01-02')).statusCode).toBe(200);
    });

    it('responses carry no internal or credential data', async () => {
      const tokens = [...sessions.values()].flatMap((s) => [s.token, s.csrf]);
      for (const who of [D.d1, D.edD, ID.admin]) {
        const res = await call(who, 'GET', '/api/dashboard');
        expect(res.body).not.toMatch(/google_?sub|session|token|hash|password|"email"|owner_id|team_id|created_by/i); // "Email sent" is a status, not a field
        for (const t of tokens) expect(res.body).not.toContain(t);
      }
    });

    it('needs a live session: none, revoked and deactivated are 401', async () => {
      expect((await app.inject({ url: '/api/dashboard' })).statusCode).toBe(401);
      const s = await signIn(D.d2, 'd-dash-d2@svce.ac.in');
      expect((await call(s, 'GET', '/api/dashboard')).statusCode).toBe(200);
      expect((await call(s, 'POST', '/auth/logout')).statusCode).toBeLessThan(300);
      expect((await call(s, 'GET', '/api/dashboard')).statusCode).toBe(401);
      const t = await signIn(D.d2, 'd-dash-d2@svce.ac.in');
      expect((await call(ID.admin, 'PATCH', `/api/users/${D.d2}`, { isActive: false })).statusCode).toBe(200);
      expect((await call(t, 'GET', '/api/dashboard')).statusCode).toBe(401);
    });
  });

  // Last: these change who the admins are.
  describe('Q-18: exactly two active admins (0007)', () => {
    const activeAdmins = async () =>
      (await q<{ id: string }>(`SELECT id::text AS id FROM public.users WHERE role = 'admin' AND is_active ORDER BY id`)).map((r) => r.id);
    const replace = (who: string, outgoingAdminId: string, replacementUserId: string) =>
      call(who, 'POST', '/api/admin-replacements', { outgoingAdminId, replacementUserId });

    it('no single change may add, remove, promote, demote, deactivate or reactivate an admin (409)', async () => {
      const code = async (p: ReturnType<typeof call>) => (await p).json().error?.code as string | undefined;
      expect(await code(call(ID.admin, 'POST', '/api/users', { name: 'D:a3', email: 'd-a3@svce.ac.in', role: 'admin' }))).toBe('admin_replacement_required');
      expect(await code(call(ID.admin, 'PATCH', `/api/users/${ID.admin2}`, { isActive: false }))).toBe('admin_replacement_required');
      expect(await code(call(ID.admin, 'PATCH', `/api/users/${ID.admin2}`, { role: 'member', teamId: ID.teamA }))).toBe('admin_replacement_required');
      expect(await code(call(ID.admin, 'PATCH', `/api/users/${ID.mA2}`, { role: 'admin' }))).toBe('admin_replacement_required');
      expect((await call(ID.admin, 'PATCH', `/api/users/${ID.admin}`, { isActive: false })).statusCode).toBe(403); // self: cannot_demote_self
      expect(await activeAdmins()).toEqual([ID.admin, ID.admin2].sort());
    });

    it('the database refuses at COMMIT even when the backend rules are skipped: 409 admin_invariant, nothing changed', async () => {
      const res = await call(ID.admin, 'POST', '/e2e-authz/raw-deactivate', { userId: ID.admin2 });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('admin_invariant');
      expect(res.body).not.toMatch(/leaves|HRDB requires/);
      expect(await activeAdmins()).toEqual([ID.admin, ID.admin2].sort());
    });

    it('only an admin replaces an admin, never themselves, and only with an active non-admin who leads no team', async () => {
      expect((await replace(ID.edA, ID.admin2, ID.mA2)).statusCode).toBe(403);
      expect((await replace(ID.mA1, ID.admin2, ID.mA2)).statusCode).toBe(403);
      const self = await replace(ID.admin, ID.admin, ID.mA2);
      expect([self.statusCode, self.json().error.code]).toEqual([403, 'cannot_demote_self']);
      expect((await replace(ID.admin, ID.admin2, ID.mAoff)).json().error.code).toBe('invalid_replacement');
      expect((await replace(ID.admin, ID.admin2, ID.edA)).json().error.code).toBe('invalid_replacement'); // leads team A
      expect((await replace(ID.admin, ID.mA1, ID.mA2)).json().error.code).toBe('not_an_active_admin');
      expect((await replace(ID.admin, ID.admin2, ID.admin2)).statusCode).toBe(422);
      expect((await replace(ID.admin, ID.admin2, id('999'))).statusCode).toBe(404);
      expect((await call(ID.admin, 'POST', '/api/admin-replacements', { outgoingAdminId: ID.admin2, replacementUserId: ID.mA2, role: 'admin' })).statusCode).toBe(400);
      expect(await activeAdmins()).toEqual([ID.admin, ID.admin2].sort());
    });

    it('two simultaneous replacements of the same admin: exactly one succeeds; the outgoing admin is signed out', async () => {
      const admin2 = await signIn(ID.admin2, 'd-admin2@svce.ac.in');
      expect((await call(admin2, 'GET', '/api/users')).statusCode).toBe(200);
      const [r1, r2] = await Promise.all([replace(ID.admin, ID.admin2, ID.mA2), replace(ID.admin, ID.admin2, ID.mB1)]);
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
      const won = r1.statusCode === 200 ? r1 : r2;
      const lost = r1.statusCode === 200 ? r2 : r1;
      expect(lost.json().error.code).toBe('not_an_active_admin');
      const winner = won.json().replacement as { id: string; role: string; teamId: string | null; isActive: boolean };
      expect(winner).toMatchObject({ role: 'admin', teamId: null, isActive: true });
      expect(won.json().outgoing).toMatchObject({ id: ID.admin2, role: 'admin', isActive: false });
      expect(await activeAdmins()).toEqual([ID.admin, winner.id].sort());
      expect((await call(admin2, 'GET', '/api/users')).statusCode).toBe(401); // 0006: sessions revoked
      const loserId = winner.id === ID.mA2 ? ID.mB1 : ID.mA2;
      expect((await q<{ role: string }>('SELECT role::text AS role FROM public.users WHERE id = $1', [loserId]))[0]!.role).toBe('member');
    });

    it('a replaced admin cannot be brought back on their own', async () => {
      expect((await call(ID.admin, 'PATCH', `/api/users/${ID.admin2}`, { isActive: true })).json().error.code).toBe('admin_replacement_required');
      expect((await activeAdmins()).length).toBe(2);
    });
  });

  describe('requests without a valid session or CSRF token', () => {
    const routes: [Method, string][] = [
      ['GET', '/api/contacts'], ['POST', '/api/contacts'], ['GET', '/api/users'], ['POST', '/api/users'], ['GET', '/api/teams'],
      ['POST', '/api/teams'], ['GET', '/api/hr-pitch'], ['POST', '/api/hr-pitch'], ['GET', '/api/uploads'], ['POST', '/api/uploads'],
    ];
    it.each(routes)('%s %s without a session is 401', async (method, url) => {
      const res = await app.inject({ method, url, headers: { origin: ORIGIN }, ...(method === 'POST' ? { payload: {} } : {}) });
      expect(res.statusCode).toBe(401);
    });
    it('a state-changing request without the CSRF token is refused', async () => {
      const s = sessions.get(ID.mA1)!;
      const res = await app.inject({ method: 'POST', url: '/api/contacts', headers: { cookie: `hrdb_session=${s.token}`, origin: ORIGIN }, payload: newContact() });
      expect(res.statusCode).toBe(403);
    });
  });
});

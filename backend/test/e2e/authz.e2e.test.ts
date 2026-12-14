/**
 * B4 authorization end to end, on a THROWAWAY database only (same rules as auth.e2e.test.ts:
 * skipped unless HRDB_E2E_DATABASE_URL / HRDB_E2E_ADMIN_URL point at hrdb_e2e on 127.0.0.1,
 * never port 5433). The database must have migrations 0001-0004 AND the proposed 0005, 0006,
 * 0007 and 0008 applied (0009 for the Stage 4 block, 0010 for the Stage 6 block); the suite checks that first.
 *
 * Real chain: Google sign-in (test key) -> session cookie + CSRF -> routes -> request.withActor ->
 * services -> RLS policies, column grants and HRDB triggers as hrdb_app.
 */
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyPluginAsync } from 'fastify';
import { buildApp, type App } from '../../src/app.js';
import { toTrustedUserId } from '../../src/auth/identity.js';
import { hashSessionToken } from '../../src/auth/sessionToken.js';
import { loadActor } from '../../src/authz/actor.js';
import { withUserTransaction } from '../../src/db/transaction.js';
import { addDays } from '../../src/lib/istDate.js';
import { getDashboard } from '../../src/modules/dashboard/dashboard.service.js';
import { e2eLoginOverride, integrationConfig } from '../helpers/config.js';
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
  /** Q-3: changes a status directly, skipping the backend's Blacklisted check, to show 0008's trigger refuses. */
  app.post<{ Body: { contactId: string; status: string } }>('/e2e-authz/raw-status', { preHandler: app.requireAuth }, (req) =>
    req.withActor(async (tx) => {
      const r = await tx.query('UPDATE public.contacts SET status = $2::public.contact_status WHERE id = $1', [req.body.contactId, req.body.status]);
      return { updated: r.rowCount };
    }));
  /** Stage 4: hrdb_app tries to change, remove and forge audit rows (one transaction each); returns each SQLSTATE. */
  app.post('/e2e-authz/raw-audit', { preHandler: app.requireAuth }, async (req) => {
    const attempt = (sql: string) => req.withActor(async (tx) => { await tx.query(sql, []); return 'ok'; })
      .catch((e: { code?: string }) => (e.code === 'forbidden' ? '42501' : String(e.code)));
    return {
      update: await attempt("UPDATE public.audit_log SET action = 'user.forged'"),
      delete: await attempt('DELETE FROM public.audit_log'),
      truncate: await attempt('TRUNCATE public.audit_log'),
      forge: await attempt("INSERT INTO public.audit_log (action, entity_type, actor_id) VALUES ('contacts.exported', 'export', gen_random_uuid())"),
    };
  });
  /** Stage 4: hrdb_app tries to hard-delete a contact, skipping the backend. */
  app.post<{ Body: { contactId: string } }>('/e2e-authz/raw-hard-delete', { preHandler: app.requireAuth }, (req) =>
    req.withActor(async (tx) => { await tx.query('DELETE FROM public.contacts WHERE id = $1', [req.body.contactId]); return { sqlstate: 'none' }; })
      .catch((e: { code?: string }) => ({ sqlstate: e.code === 'forbidden' ? '42501' : String(e.code) })));
  /** Q-18: deactivates a user directly, skipping the service's admin rules, to show 0007 refuses at COMMIT.
   *  Q-15: also skips the owner check, to show 0013's trigger refuses (HRD10 -> 409 owner_has_contacts). */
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
  /** D-3: a contact's current version, as the client last read it (1 for an id that is not a contact). */
  const versionOf = async (cid: string): Promise<number> =>
    /^[0-9a-f-]{36}$/i.test(cid) ? ((await q<{ v: number }>('SELECT version AS v FROM public.contacts WHERE id = $1', [cid]))[0]?.v ?? 1) : 1;
  /** PATCH a contact the way a client does: with the version it read. `body` may override it. */
  const patchContact = async (who: string | Session, cid: string, body: Record<string, unknown>) =>
    call(who, 'PATCH', `/api/contacts/${cid}`, { version: await versionOf(cid), ...body });

  beforeAll(async () => {
    assertThrowaway(APP_URL!, 'hrdb_app');
    assertThrowaway(ADMIN_URL!, 'postgres');
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    const markers = await q<{ m5: boolean; m6: boolean; m7: boolean; m8: boolean }>(
      `SELECT coalesce(obj_description('public.contacts_write_guard()'::regprocedure, 'pg_proc'), '') LIKE 'HRDB migration 0005:%' AS m5,
              to_regprocedure('hrdb_auth.revoke_sessions_on_deactivation()') IS NOT NULL AS m6,
              coalesce(obj_description(to_regprocedure('public.enforce_two_active_admins()'), 'pg_proc'), '') LIKE 'HRDB migration 0007:%' AS m7,
              coalesce(obj_description(to_regprocedure('public.contacts_bump_version()'), 'pg_proc'), '') LIKE 'HRDB migration 0008:%' AS m8`);
    if (!markers[0]!.m5 || !markers[0]!.m6 || !markers[0]!.m7 || !markers[0]!.m8) {
      throw new Error('the throwaway database needs the proposed migrations 0005, 0006, 0007 and 0008 applied');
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

    app = await buildApp({ config: integrationConfig({ DATABASE_URL: APP_URL!, ...e2eLoginOverride() }), googleVerifier: testVerifier(), extraPlugins: [rawRoutes] });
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
      const res = await patchContact(ID.mA1, cid, {
        status: 'Email sent', followUpDate: '2027-01-15', notes: 'Sent deck', interviewMode: 'Online',
        hrCount: 2, transport: 'Own', internship: true, address: 'Chennai',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'Email sent', followUpDate: '2027-01-15', hrCount: 2, transport: 'Own', internship: true, address: 'Chennai' });
    });

    it.each([['hrName', 'New HR'], ['company', 'New Co'], ['phone', '9000000001'], ['email', 'new@example.com']])(
      'a member cannot change %s (403 field_not_editable, nothing changed)', async (field, value) => {
        const before = (await q('SELECT hr_name, company, phone, email, status FROM public.contacts WHERE id = $1', [cid]))[0];
        const res = await patchContact(ID.mA1, cid, { status: 'Awaiting response', [field]: value });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('field_not_editable');
        expect((await q('SELECT hr_name, company, phone, email, status FROM public.contacts WHERE id = $1', [cid]))[0]).toEqual(before);
      });

    it('a member cannot change owner or creator through PATCH (400)', async () => {
      expect((await patchContact(ID.mA1, cid, { ownerId: ID.mA2 })).statusCode).toBe(400);
      expect((await patchContact(ID.mA1, cid, { createdBy: ID.admin })).statusCode).toBe(400);
    });

    it('a member cannot reassign (403)', async () => {
      const res = await call(ID.mA1, 'POST', `/api/contacts/${cid}/reassign`, { ownerId: ID.mA2 });
      expect(res.statusCode).toBe(403);
      expect((await q<{ owner_id: string }>('SELECT owner_id FROM public.contacts WHERE id = $1', [cid]))[0]!.owner_id).toBe(ID.mA1);
    });

    it('the ED can change the identifying fields', async () => {
      const res = await patchContact(ID.edA, cid, { hrName: 'Renamed HR', company: 'Renamed Co' });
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
      for (const [m, u, body] of [['GET', `/api/contacts/${cid()}`], ['GET', `/api/contacts/${cid()}/history`], ['PATCH', `/api/contacts/${cid()}`, { version: 1, notes: 'x' }]] as const) {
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
      expect((await patchContact(ID.edA, otherTeam, { notes: 'x' })).statusCode).toBe(404);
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
      const byPhone = await call(ID.mA1, 'POST', '/api/contacts', newContact({ phone: `+91 ${phone.slice(0, 5)} ${phone.slice(5)}` }));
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
      await patchContact(ID.mA1, cid, { status: 'Email sent' });
      await patchContact(ID.edA, cid, { status: 'Awaiting response' });
      await patchContact(ID.admin, cid, { status: 'Accepted invite' });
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
    it('everyone reads; only admins write (Phase 2 decision); members and EDs are refused and nothing changes', async () => {
      const created = await call(ID.admin, 'POST', '/api/hr-pitch', { sectionTitle: 'Intro', body: 'Hello', displayOrder: 1 });
      expect(created.statusCode).toBe(201);
      const pid = created.json().id as string;
      expect((await q<{ updated_by: string }>('SELECT updated_by FROM public.hr_pitch WHERE id = $1', [pid]))[0]!.updated_by).toBe(ID.admin);
      for (const who of [ID.mA1, ID.edA]) expect(((await call(who, 'GET', '/api/hr-pitch')).json().items as unknown[]).length).toBe(1);
      for (const who of [ID.mA1, ID.edA, ID.edB]) {
        expect((await call(who, 'POST', '/api/hr-pitch', { sectionTitle: 'X', body: 'Y' })).statusCode, who).toBe(403);
        expect((await call(who, 'PATCH', `/api/hr-pitch/${pid}`, { body: 'Y' })).statusCode, who).toBe(403);
        expect((await call(who, 'DELETE', `/api/hr-pitch/${pid}`)).statusCode, who).toBe(403);
      }
      expect(await q('SELECT section_title, body FROM public.hr_pitch')).toEqual([{ section_title: 'Intro', body: 'Hello' }]);
      expect((await call(ID.admin, 'POST', '/api/hr-pitch', { sectionTitle: ' INTRO ', body: 'dup' })).json().error.code).toBe('pitch_section_exists');
      expect((await call(ID.admin, 'POST', '/api/hr-pitch', { sectionTitle: 'Z', body: 'Y', updatedBy: ID.admin })).statusCode).toBe(400);
      const edited = await call(ID.admin, 'PATCH', `/api/hr-pitch/${pid}`, { body: 'Hello again' });
      expect(edited.json().body).toBe('Hello again');
      expect((await q<{ updated_by: string }>('SELECT updated_by FROM public.hr_pitch WHERE id = $1', [pid]))[0]!.updated_by).toBe(ID.admin);
      expect((await call(ID.admin, 'DELETE', `/api/hr-pitch/${pid}`)).statusCode).toBe(204);
      expect((await call(ID.admin, 'DELETE', `/api/hr-pitch/${pid}`)).statusCode).toBe(404);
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
      // Team A, owned by m_a1 (created by ed_a unless noted): eight contacts at "B5-Alpha".
      await mk(ID.edA, 'zara', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: 'Zara Iyer', email: 'zara@alpha.example', status: 'Email sent', interviewMode: 'Online', internship: true, followUpDate: day(-3) });
      await mk(ID.edA, 'arun', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: 'arun Kumar', phone: '+91 98400 12345', status: 'Not contacted', interviewMode: 'Offline', followUpDate: day(0) });
      await mk(ID.edA, 'meena', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: 'Meena R', status: 'Awaiting response', followUpDate: day(5) });
      // Q-3 (D-2): only an admin may create a contact as Blacklisted.
      await mk(ID.admin, 'pct', { ownerId: ID.mA1, company: 'B5-Alpha', hrName: '100% Match', status: 'Blacklisted', followUpDate: day(-1) });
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
      expect((await patchContact(ID.admin, made.meena!, { status: 'Call postponed' })).statusCode).toBe(200);
      expect((await patchContact(ID.mA1, made.meena!, { status: 'Email sent' })).statusCode).toBe(200);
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
        'address', 'status', 'followUpDate', 'notes', 'createdBy', 'creator', 'createdAt', 'updatedAt', 'version'].sort();
      const detail = (await call(ID.admin, 'GET', `/api/contacts/${made.zara}`)).json();
      expect(Object.keys(detail).sort()).toEqual(keys);
      const listed = (await list(ID.admin, `${A}&pageSize=1`)).items[0]!;
      expect(Object.keys(listed).sort()).toEqual(keys);
      const created = (await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1, company: 'B5-Keys' }))).json();
      expect(Object.keys(created).sort()).toEqual(keys);
      const patched = (await patchContact(ID.edA, created.id, { notes: 'n' })).json();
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
        const edit = await patchContact(ID.edA, made.far!, { [key]: key === 'owner' || key === 'creator' ? { id: ID.mA2 } : '2020-01-01T00:00:00Z' });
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
      for (const [who, sectionTitle, displayOrder] of [[ID.admin, 'B5 Closing', 2], [ID.admin, 'B5 Opening', 1], [ID.admin, 'B5 Agenda', 1]] as const) {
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

    it('members and EDs of any team cannot write (Phase 2 decision: admins only); the admin can', async () => {
      const [closing] = made as [string];
      expect((await call(ID.mA1, 'POST', '/api/hr-pitch', { sectionTitle: 'M', body: 'm' })).statusCode).toBe(403);
      expect((await call(ID.mB1, 'PATCH', `/api/hr-pitch/${closing}`, { body: 'm' })).statusCode).toBe(403);
      expect((await call(ID.mA1, 'DELETE', `/api/hr-pitch/${closing}`)).statusCode).toBe(403);
      for (const ed of [ID.edA, ID.edB]) {
        expect((await call(ed, 'POST', '/api/hr-pitch', { sectionTitle: 'B5 By ED', body: 'e' })).statusCode, ed).toBe(403);
        expect((await call(ed, 'PATCH', `/api/hr-pitch/${closing}`, { body: 'Edited by ED' })).statusCode, ed).toBe(403);
        expect((await call(ed, 'DELETE', `/api/hr-pitch/${closing}`)).statusCode, ed).toBe(403);
      }
      expect((await q<{ body: string }>('SELECT body FROM public.hr_pitch WHERE id = $1', [closing]))[0]!.body).toBe('B5 Closing text');
      const byAdmin = await call(ID.admin, 'PATCH', `/api/hr-pitch/${closing}`, { body: 'Edited by admin', displayOrder: 3 });
      expect(byAdmin.statusCode).toBe(200);
      expect(byAdmin.json()).toMatchObject({ id: closing, body: 'Edited by admin', displayOrder: 3, sectionTitle: 'B5 Closing' });
      expect((await q<{ updated_by: string }>('SELECT updated_by::text AS updated_by FROM public.hr_pitch WHERE id = $1', [closing]))[0]!.updated_by).toBe(ID.admin);
      expect((await call(ID.mA1, 'GET', '/api/hr-pitch')).json().items.find((p: { id: string }) => p.id === closing).body).toBe('Edited by admin');
    });

    it('responses carry exactly the documented fields: no updated_by or other internals', async () => {
      const bodies: string[] = [];
      const list = await call(ID.mA1, 'GET', '/api/hr-pitch');
      for (const p of list.json().items) expect(Object.keys(p).sort()).toEqual(PITCH_KEYS);
      const created = await call(ID.admin, 'POST', '/api/hr-pitch', { sectionTitle: 'B5 Keys', body: 'k' });
      expect(Object.keys(created.json()).sort()).toEqual(PITCH_KEYS);
      const patched = await call(ID.admin, 'PATCH', `/api/hr-pitch/${created.json().id}`, { body: 'k2' });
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
      const res = await call(ID.admin, 'POST', '/api/hr-pitch', payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('validation_failed');
    });

    it('edits need at least one known field; bad and unknown ids are 400 or 404', async () => {
      const [closing] = made as [string];
      expect((await call(ID.admin, 'PATCH', `/api/hr-pitch/${closing}`, {})).statusCode).toBe(400);
      expect((await call(ID.admin, 'PATCH', `/api/hr-pitch/${closing}`, { updatedBy: ID.admin })).statusCode).toBe(400);
      expect((await call(ID.admin, 'PATCH', `/api/hr-pitch/${closing}`, { sectionTitle: 'b5 opening' })).json().error.code).toBe('pitch_section_exists');
      for (const bad of ['not-a-uuid', id('878787')]) {
        expect((await call(ID.admin, 'PATCH', `/api/hr-pitch/${bad}`, { body: 'x' })).statusCode, bad).toBe(404);
        expect((await call(ID.admin, 'DELETE', `/api/hr-pitch/${bad}`)).statusCode, bad).toBe(404);
      }
      expect((await call(ID.admin, 'DELETE', `/api/hr-pitch/${'a'.repeat(65)}`)).statusCode).toBe(400);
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
    // Stage 7: the direct service call carries the user's session like a request does (under 0011 the
    // database takes the identity only from a verified session).
    const dashAt = async (userId: string, today: string, query: { from?: string; to?: string } = {}) => {
      const s = sessions.get(userId) ?? await signIn(userId, (await q<{ email: string }>('SELECT email FROM public.users WHERE id = $1', [userId]))[0]!.email);
      return withUserTransaction(app.db, toTrustedUserId(userId), async (tx) => getDashboard(tx, await loadActor(tx, userId), query, { today }),
        { readOnly: true, tokenHash: hashSessionToken(s.token) });
    };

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
      // An inactive member who still owns a contact. From 0013 (Q-15) that state cannot be made by any
      // ordinary write; only a superuser bypassing triggers can (documented). The dashboard must still
      // count such contacts correctly, so the fixture makes the state that way when 0013 is applied.
      const has0013 = (await q<{ v: boolean }>(`SELECT to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL AS v`))[0]!.v;
      if (has0013) {
        await q('BEGIN');
        await q('SET LOCAL session_replication_role = replica');
        await q('UPDATE public.users SET is_active = false WHERE id = $1', [D.dOff]);
        await q('COMMIT');
      } else {
        await q('UPDATE public.users SET is_active = false WHERE id = $1', [D.dOff]);
      }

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
      // Q-15: d2 owns contacts, so a plain deactivation is refused (nothing changes, still signed in);
      // the handover with deactivate moves them and deactivates d2 in one step.
      const off = await call(ID.admin, 'PATCH', `/api/users/${D.d2}`, { isActive: false });
      expect([off.statusCode, off.json().error?.code]).toEqual([409, 'owner_has_contacts']);
      expect((await call(t, 'GET', '/api/dashboard')).statusCode).toBe(200);
      const pv = await call(ID.admin, 'POST', '/api/contacts/transfers/preview', { kind: 'handover', fromOwnerId: D.d2, toOwnerId: D.d1 });
      expect(pv.statusCode, pv.body).toBe(200);
      const done = await call(ID.admin, 'POST', '/api/contacts/transfers',
        { kind: 'handover', fromOwnerId: D.d2, toOwnerId: D.d1, token: pv.json().token, reason: 'Left FORESE', deactivateFrom: true });
      expect(done.statusCode, done.body).toBe(200);
      expect(done.json()).toMatchObject({ fromDeactivated: true });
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
      // Q-51 (approved 2026-12-05): only a user who owns no contacts can become an admin. mA2 and mB1 own
      // contacts by now (earlier tests), so the race uses two new members who own none (Stage 8.1).
      // The refusal for an owner is tested separately ('Q-51: a user who owns contacts ...').
      const candidate = async (n: number) => {
        const res = await call(ID.admin, 'POST', '/api/users', { name: `D:q51 candidate ${n}`, email: `d-q51-candidate${n}@svce.ac.in`, teamId: ID.teamA });
        expect(res.statusCode, res.body).toBe(201);
        return res.json().id as string;
      };
      const [candA, candB] = [await candidate(1), await candidate(2)];
      expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts WHERE owner_id = ANY($1::uuid[])', [[candA, candB]]))[0]!.n).toBe(0);
      const [r1, r2] = await Promise.all([replace(ID.admin, ID.admin2, candA), replace(ID.admin, ID.admin2, candB)]);
      expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
      const won = r1.statusCode === 200 ? r1 : r2;
      const lost = r1.statusCode === 200 ? r2 : r1;
      expect(lost.json().error.code).toBe('not_an_active_admin');
      const winner = won.json().replacement as { id: string; role: string; teamId: string | null; isActive: boolean };
      expect(winner).toMatchObject({ role: 'admin', teamId: null, isActive: true });
      expect(won.json().outgoing).toMatchObject({ id: ID.admin2, role: 'admin', isActive: false });
      expect(await activeAdmins()).toEqual([ID.admin, winner.id].sort());
      expect((await call(admin2, 'GET', '/api/users')).statusCode).toBe(401); // 0006: sessions revoked
      const loserId = winner.id === candA ? candB : candA;
      expect((await q<{ role: string }>('SELECT role::text AS role FROM public.users WHERE id = $1', [loserId]))[0]!.role).toBe('member');
    });

    it('a replaced admin cannot be brought back on their own', async () => {
      expect((await call(ID.admin, 'PATCH', `/api/users/${ID.admin2}`, { isActive: true })).json().error.code).toBe('admin_replacement_required');
      expect((await activeAdmins()).length).toBe(2);
    });
  });

  describe('Stage 3: canonical phones (D-1), admin-only Blacklisted (D-2), contact versions (D-3)', () => {
    let n = 8_800_000_000;
    const fresh = () => String(n++);
    const spaced = (p: string) => `${p.slice(0, 5)} ${p.slice(5)}`;
    const row = async (cid: string) =>
      (await q<{ phone: string; status: string; notes: string | null; version: number }>('SELECT phone, status::text AS status, notes, version FROM public.contacts WHERE id = $1', [cid]))[0]!;

    describe('D-1: one canonical phone number', () => {
      it('every accepted spelling is stored and returned as the 10 canonical digits', async () => {
        for (const make of [(p: string) => `+91 ${spaced(p)}`, (p: string) => `0${p}`, (p: string) => `91${p}`, (p: string) => `(+91) ${p.slice(0, 5)}-${p.slice(5)}`, spaced]) {
          const p = fresh();
          const res = await call(ID.mA1, 'POST', '/api/contacts', newContact({ phone: make(p) }));
          expect(res.statusCode, make(p)).toBe(201);
          expect(res.json().phone).toBe(p);
          expect((await row(res.json().id)).phone).toBe(p);
        }
      });

      it('equivalent spellings of an existing number are duplicates (409), across teams too; nothing is added', async () => {
        const p = fresh();
        expect((await call(ID.mB1, 'POST', '/api/contacts', newContact({ phone: `+91-${p.slice(0, 5)}-${p.slice(5)}` }))).statusCode).toBe(201);
        const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n;
        for (const variant of [p, `+91 ${spaced(p)}`, `0${spaced(p)}`, `91 ${p}`, `(${p.slice(0, 5)}) ${p.slice(5)}`, ` ${p} `]) {
          const res = await call(ID.mA1, 'POST', '/api/contacts', newContact({ phone: variant }));
          expect(res.statusCode, variant).toBe(409);
          expect(res.json().error.code).toBe('duplicate_contact');
        }
        expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n).toBe(before);
      });

      it('invalid, ambiguous and empty numbers are refused with 400 and a reason; nothing is stored', async () => {
        const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n;
        for (const phone of ['', '   ', '+1 415 555 0100', '+98765 43210', '0091 98765 43210', '98765 4321', '0987654321', '98765 43210 ext 5', '98765/43210']) {
          const res = await call(ID.mA1, 'POST', '/api/contacts', newContact({ phone }));
          expect(res.statusCode, JSON.stringify(phone)).toBe(400);
          expect(res.json().error.code).toBe('validation_failed');
          expect(JSON.stringify(res.json().error.details)).toMatch(/phone/);
        }
        expect((await call(ID.mA1, 'POST', '/api/contacts', { hrName: 'H', company: 'C', phone: null })).statusCode).toBe(400);
        expect((await call(ID.mA1, 'POST', '/api/contacts', { hrName: 'H', company: 'C' })).statusCode).toBe(400);
        expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n).toBe(before);
      });

      it('an ED editing a phone: the same number respelled is unchanged; another contact\'s number is a duplicate', async () => {
        const mine = fresh(); const theirs = fresh();
        const cid = (await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1, phone: mine }))).json().id as string;
        expect((await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA3, phone: theirs }))).statusCode).toBe(201);
        const same = await patchContact(ID.edA, cid, { phone: `+91 ${spaced(mine)}` });
        expect(same.statusCode).toBe(200);
        expect(same.json().phone).toBe(mine);
        const clash = await patchContact(ID.edA, cid, { phone: `0${theirs}` });
        expect([clash.statusCode, clash.json().error.code]).toEqual([409, 'duplicate_contact']);
        expect((await patchContact(ID.edA, cid, { phone: '+44 20 7946 0958' })).statusCode).toBe(400);
        expect((await row(cid)).phone).toBe(mine);
      });

      it('the database refuses a non-canonical phone even when the backend validation is skipped (422 invalid_phone)', async () => {
        const res = await call(ID.mA1, 'POST', '/e2e-authz/raw-contact', { ownerId: ID.mA1, phone: `+91 ${spaced(fresh())}` });
        expect([res.statusCode, res.json().error.code]).toEqual([422, 'invalid_phone']);
        expect(res.body).not.toMatch(/contacts_phone_canonical|Failing row/);
      });

      it('searching a complete number in any spelling finds it', async () => {
        const p = fresh();
        const cid = (await call(ID.mA1, 'POST', '/api/contacts', newContact({ phone: p }))).json().id as string;
        for (const term of [`+91 ${spaced(p)}`, `0${p}`, spaced(p)]) {
          const items = (await call(ID.mA1, 'GET', `/api/contacts?q=${encodeURIComponent(term)}`)).json().items as { id: string }[];
          expect(items.map((i) => i.id), term).toEqual([cid]);
        }
      });
    });

    describe('D-2: only an admin sets or clears Blacklisted (Q-3)', () => {
      let cid: string;
      beforeAll(async () => {
        cid = (await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1 }))).json().id;
      });

      it.each([['member (owner)', ID.mA1], ['ED (team)', ID.edA]])('%s cannot set Blacklisted: 403 blacklist_admin_only, nothing changes', async (_l, who) => {
        const before = await row(cid);
        const res = await patchContact(who, cid, { status: 'Blacklisted', notes: 'should not save' });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual({ error: { code: 'blacklist_admin_only', message: 'Only an admin can set or clear Blacklisted' } });
        expect(await row(cid)).toEqual(before);
      });

      it.each([['member', ID.mA1, {}], ['ED', ID.edA, { ownerId: ID.mA1 }]] as const)('a %s cannot create a Blacklisted contact (403)', async (_l, who, extra) => {
        const res = await call(who, 'POST', '/api/contacts', newContact({ ...extra, status: 'Blacklisted' }));
        expect([res.statusCode, res.json().error.code]).toEqual([403, 'blacklist_admin_only']);
      });

      it('the database refuses a member\'s Blacklisted change even when the backend check is skipped (403)', async () => {
        const res = await call(ID.mA1, 'POST', '/e2e-authz/raw-status', { contactId: cid, status: 'Blacklisted' });
        expect([res.statusCode, res.json().error.code]).toEqual([403, 'forbidden']);
        expect((await row(cid)).status).not.toBe('Blacklisted');
      });

      it('the admin sets Blacklisted; the history records it', async () => {
        const res = await patchContact(ID.admin, cid, { status: 'Blacklisted' });
        expect(res.statusCode).toBe(200);
        expect(res.json().status).toBe('Blacklisted');
        const h = (await call(ID.admin, 'GET', `/api/contacts/${cid}/history`)).json().items as { newStatus: string }[];
        expect(h.at(-1)!.newStatus).toBe('Blacklisted');
      });

      it('members and EDs cannot clear it, by the API or directly; they may still edit other fields', async () => {
        for (const who of [ID.mA1, ID.edA]) {
          for (const status of ['Not contacted', 'Email sent']) {
            const res = await patchContact(who, cid, { status });
            expect([res.statusCode, res.json().error.code], `${who} -> ${status}`).toEqual([403, 'blacklist_admin_only']);
          }
          const raw = await call(who, 'POST', '/e2e-authz/raw-status', { contactId: cid, status: 'Email sent' });
          expect(raw.statusCode).toBe(403);
        }
        expect((await row(cid)).status).toBe('Blacklisted');
        const notes = await patchContact(ID.mA1, cid, { notes: 'Do not call again' });
        expect(notes.statusCode).toBe(200);
        expect(notes.json()).toMatchObject({ status: 'Blacklisted', notes: 'Do not call again' });
      });

      it('the admin clears it; the other transitions stay open to members and EDs', async () => {
        expect((await patchContact(ID.admin, cid, { status: 'Not contacted' })).statusCode).toBe(200);
        expect((await patchContact(ID.mA1, cid, { status: 'Email sent' })).statusCode).toBe(200);
        expect((await patchContact(ID.mA1, cid, { status: 'Call postponed', followUpDate: '2027-02-01' })).statusCode).toBe(200);
        expect((await patchContact(ID.edA, cid, { status: 'Accepted invite' })).statusCode).toBe(200);
        expect((await row(cid)).status).toBe('Accepted invite');
      });

      it('the admin may create a Blacklisted contact', async () => {
        const res = await call(ID.admin, 'POST', '/api/contacts', newContact({ ownerId: ID.mB1, status: 'Blacklisted' }));
        expect([res.statusCode, res.json().status]).toEqual([201, 'Blacklisted']);
      });
    });

    describe('D-3: optimistic concurrency', () => {
      it('a new contact is version 1, and every saved edit returns the next version', async () => {
        const created = (await call(ID.mA1, 'POST', '/api/contacts', newContact())).json();
        expect(created.version).toBe(1);
        const one = await call(ID.mA1, 'PATCH', `/api/contacts/${created.id}`, { version: 1, notes: 'first' });
        expect([one.statusCode, one.json().version]).toEqual([200, 2]);
        const two = await call(ID.mA1, 'PATCH', `/api/contacts/${created.id}`, { version: 2, notes: 'second' });
        expect([two.statusCode, two.json().version]).toEqual([200, 3]);
        expect((await call(ID.mA1, 'GET', `/api/contacts/${created.id}`)).json().version).toBe(3);
      });

      it('a stale version is 409 version_conflict and the latest saved data is kept', async () => {
        const cid = (await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1 }))).json().id as string;
        expect((await call(ID.edA, 'PATCH', `/api/contacts/${cid}`, { version: 1, notes: 'saved by the ED' })).statusCode).toBe(200);
        const stale = await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { version: 1, notes: 'overwrite attempt', status: 'Email sent' });
        expect(stale.statusCode).toBe(409);
        expect(stale.json()).toEqual({ error: { code: 'version_conflict', message: expect.stringMatching(/changed by someone else/) } });
        expect(await row(cid)).toMatchObject({ notes: 'saved by the ED', status: 'Not contacted', version: 2 });
        const future = await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { version: 99, notes: 'x' });
        expect(future.statusCode).toBe(409);
      });

      it('two simultaneous edits of the same version: exactly one is saved, the other is 409; a reload-and-retry succeeds', async () => {
        const cid = (await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1 }))).json().id as string;
        const [a, b] = await Promise.all([
          call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, { version: 1, notes: 'from the member', status: 'Email sent' }),
          call(ID.edA, 'PATCH', `/api/contacts/${cid}`, { version: 1, notes: 'from the ED', hrName: 'Changed by ED' }),
        ]);
        expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
        const won = a.statusCode === 200 ? a : b;
        const lost = a.statusCode === 200 ? b : a;
        expect(lost.json().error.code).toBe('version_conflict');
        const saved = await row(cid);
        expect(saved.version).toBe(2);
        expect(saved.notes).toBe(won.json().notes);
        // The loser reloads (GET) and applies their change to the latest version.
        const latest = (await call(lost === a ? ID.mA1 : ID.edA, 'GET', `/api/contacts/${cid}`)).json();
        expect(latest.version).toBe(2);
        const retry = await call(lost === a ? ID.mA1 : ID.edA, 'PATCH', `/api/contacts/${cid}`, { version: latest.version, notes: 'retried after reload' });
        expect([retry.statusCode, retry.json().version, retry.json().notes]).toEqual([200, 3, 'retried after reload']);
      });

      it('a reassignment moves the version on, so an edit based on the old owner is refused', async () => {
        const cid = (await call(ID.edA, 'POST', '/api/contacts', newContact({ ownerId: ID.mA1 }))).json().id as string;
        const moved = await call(ID.edA, 'POST', `/api/contacts/${cid}/reassign`, { ownerId: ID.mA3 });
        expect([moved.statusCode, moved.json().version]).toEqual([200, 2]);
        expect((await call(ID.edA, 'PATCH', `/api/contacts/${cid}`, { version: 1, notes: 'x' })).statusCode).toBe(409);
      });

      it('version is required, and cannot be the only field; it cannot be set by a client', async () => {
        const cid = (await call(ID.mA1, 'POST', '/api/contacts', newContact())).json().id as string;
        for (const body of [{ notes: 'no version' }, { version: 1 }, { version: '1', notes: 'x' }, { version: 0, notes: 'x' }, { version: 1.5, notes: 'x' }]) {
          expect((await call(ID.mA1, 'PATCH', `/api/contacts/${cid}`, body)).statusCode, JSON.stringify(body)).toBe(400);
        }
        expect((await call(ID.mA1, 'POST', '/api/contacts', newContact({ version: 7 }))).statusCode).toBe(400);
        expect((await row(cid)).version).toBe(1);
      });
    });
  });

  describe('Stage 4: audit log, deletion, transfers, export, import (0009)', () => {
    const S4 = {
      teamC: id('51'), edC: id('41'), mC1: id('42'), mC2: id('43'), mC3: id('44'),
      teamD: id('52'), edD: id('45'), mD1: id('46'),
    };
    let n = 6_600_000_000; // the dashboard block uses 77..., Stage 3 88...
    const fresh = () => String(n++);
    const create = async (who: string, ownerId: string | undefined, extra: Record<string, unknown> = {}) => {
      const res = await call(who, 'POST', '/api/contacts', newContact({ phone: fresh(), ...(ownerId === undefined ? {} : { ownerId }), ...extra }));
      expect(res.statusCode, res.body).toBe(201);
      return res.json() as { id: string; phone: string; version: number };
    };
    const ownerOf = async (cid: string) => (await q<{ o: string }>('SELECT owner_id::text AS o FROM public.contacts WHERE id = $1', [cid]))[0]!.o;
    const audits = async (where: string, params: unknown[] = []) =>
      q<{ action: string; actor_id: string | null; system_actor: string | null; entity_id: string | null; details: Record<string, unknown> | null; before: unknown; after: unknown }>(
        `SELECT action, actor_id::text AS actor_id, system_actor, entity_id::text AS entity_id, details, before, after FROM public.audit_log WHERE ${where} ORDER BY id`, params);
    const errCode = async (p: ReturnType<typeof call>) => { const r = await p; return [r.statusCode, r.json().error?.code] as [number, string | undefined]; };
    const raw = (who: string, url: string, payload: object) =>
      app.inject({ method: 'POST', url, headers: { cookie: `hrdb_session=${sessions.get(who)!.token}`, origin: ORIGIN, 'x-csrf-token': sessions.get(who)!.csrf }, payload });

    beforeAll(async () => {
      const marker = await q<{ m9: boolean }>(
        `SELECT coalesce(obj_description(to_regprocedure('public.contact_soft_delete(uuid, integer, text)'), 'pg_proc'), '') LIKE 'HRDB migration 0009:%' AS m9`);
      if (!marker[0]!.m9) throw new Error('the throwaway database needs the proposed migration 0009 applied');
      await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
        ($1, 'D:ed_c', 'd-ed-c@svce.ac.in', 'ed', NULL, true), ($2, 'D:ed_d', 'd-ed-d@svce.ac.in', 'ed', NULL, true)`, [S4.edC, S4.edD]);
      await q(`INSERT INTO public.teams (id, name, ed_id) VALUES ($1, 'D:s4 team C', $2), ($3, 'D:s4 team D', $4)`, [S4.teamC, S4.edC, S4.teamD, S4.edD]);
      await q(`UPDATE public.users SET team_id = $1 WHERE id = $2`, [S4.teamC, S4.edC]);
      await q(`UPDATE public.users SET team_id = $1 WHERE id = $2`, [S4.teamD, S4.edD]);
      await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
        ($1, 'D:m_c1', 'd-m-c1@svce.ac.in', 'member', $5, true), ($2, 'D:m_c2', 'd-m-c2@svce.ac.in', 'member', $5, true),
        ($3, 'D:m_c3', 'd-m-c3@svce.ac.in', 'member', $5, true), ($4, 'D:m_d1', 'd-m-d1@svce.ac.in', 'member', $6, true)`,
        [S4.mC1, S4.mC2, S4.mC3, S4.mD1, S4.teamC, S4.teamD]);
      await signIn(S4.edC, 'd-ed-c@svce.ac.in');
      await signIn(S4.edD, 'd-ed-d@svce.ac.in');
      await signIn(S4.mC1, 'd-m-c1@svce.ac.in');
      await signIn(S4.mC2, 'd-m-c2@svce.ac.in');
      await signIn(S4.mD1, 'd-m-d1@svce.ac.in');
    });

    describe('feature 1: admin action audit log', () => {
      it('an admin change is recorded by the database: actor, action, record, before/after, no email or name values', async () => {
        const res = await call(ID.admin, 'POST', '/api/users', { name: 'D:audit_target', email: 'd-audit-target@svce.ac.in', teamId: S4.teamD });
        expect(res.statusCode).toBe(201);
        const uid = res.json().id as string;
        expect((await call(ID.admin, 'PATCH', `/api/users/${uid}`, { isActive: false, name: 'D:audit renamed' })).statusCode).toBe(200);
        const list = await call(ID.admin, 'GET', `/api/audit-log?entityType=user&entityId=${uid}`);
        expect(list.statusCode).toBe(200);
        const items = list.json().items as { action: string; actor: { kind: string; id: string | null; label: string }; before: unknown; after: unknown; details: unknown }[];
        expect(items.map((i) => i.action)).toEqual(['user.updated', 'user.created']); // newest first
        for (const i of items) expect(i.actor).toEqual({ kind: 'user', id: ID.admin, label: 'D:admin' });
        expect(items[0]).toMatchObject({ before: { is_active: true }, after: { is_active: false }, details: { changed: ['is_active', 'name'] } });
        expect(JSON.stringify(items)).not.toMatch(/d-audit-target|audit renamed|D:audit_target/);
      });

      it('signing in links the Google account as user.linked without the Google subject', async () => {
        const rows = await audits(`action = 'user.linked' AND entity_id = $1`, [S4.mC1]);
        expect(rows).toHaveLength(1);
        expect(JSON.stringify(rows)).not.toContain(`sub-${S4.mC1}`);
      });

      it('the earlier admin replacement left one user.admin_replaced event, by the admin who made it', async () => {
        const rows = await audits(`action = 'user.admin_replaced'`);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ actor_id: ID.admin, details: { outgoing_admin_id: ID.admin2 } });
      });

      it('only admins read the audit log', async () => {
        expect((await call(S4.edC, 'GET', '/api/audit-log')).statusCode).toBe(403);
        expect((await call(S4.mC1, 'GET', '/api/audit-log')).statusCode).toBe(403);
        const page = await call(ID.admin, 'GET', '/api/audit-log?pageSize=5&page=1');
        expect(page.json().page).toMatchObject({ page: 1, pageSize: 5 });
        expect(page.json().items).toHaveLength(5);
      });

      it('the application cannot change, remove or forge audit rows, even skipping the backend', async () => {
        expect((await raw(ID.admin, '/e2e-authz/raw-audit', {})).json()).toEqual({ update: '42501', delete: '42501', truncate: '42501', forge: '42501' });
      });
    });

    describe('feature 2: contact deletion (soft, audited, admin restore)', () => {
      it('members cannot delete; an ED cannot delete another team\'s contact (404); stale versions and missing reasons are refused', async () => {
        const c = await create(S4.edC, S4.mC1);
        expect((await call(S4.mC1, 'POST', `/api/contacts/${c.id}/delete`, { version: c.version, reason: 'mine to delete' })).statusCode).toBe(403);
        expect(await errCode(call(S4.edD, 'POST', `/api/contacts/${c.id}/delete`, { version: c.version, reason: 'not my team' }))).toEqual([404, 'not_found']);
        expect(await errCode(call(S4.edC, 'POST', `/api/contacts/${c.id}/delete`, { version: c.version + 1, reason: 'stale copy' }))).toEqual([409, 'version_conflict']);
        expect((await call(S4.edC, 'POST', `/api/contacts/${c.id}/delete`, { version: c.version, reason: ' x ' })).statusCode).toBe(400);
        expect((await call(S4.edC, 'POST', `/api/contacts/${c.id}/delete`, { version: c.version })).statusCode).toBe(400);
        expect((await call(S4.edC, 'GET', `/api/contacts/${c.id}`)).statusCode).toBe(200);
      });

      it('a Blacklisted contact is never deleted, not even by an admin (Q-4)', async () => {
        const c = await create(ID.admin, S4.mC1, { status: 'Blacklisted' });
        expect(await errCode(call(ID.admin, 'POST', `/api/contacts/${c.id}/delete`, { version: c.version, reason: 'try anyway' }))).toEqual([409, 'blacklisted_not_deletable']);
      });

      it('the team ED deletes: hidden everywhere, history kept, phone free again, audited; only an admin restores', async () => {
        const c = await create(S4.edC, S4.mC1);
        expect((await patchContact(S4.mC1, c.id, { status: 'Email sent' })).statusCode).toBe(200);
        const history = Number((await q<{ n: string }>('SELECT count(*) AS n FROM public.status_history WHERE contact_id = $1', [c.id]))[0]!.n);
        const del = await call(S4.edC, 'POST', `/api/contacts/${c.id}/delete`, { version: await versionOf(c.id), reason: 'Wrong company entered' });
        expect(del.statusCode, del.body).toBe(200);
        expect(del.json()).toEqual({ id: c.id, deleted: true });
        for (const who of [S4.mC1, S4.edC, ID.admin]) {
          expect((await call(who, 'GET', `/api/contacts/${c.id}`)).statusCode).toBe(404);
          expect((await call(who, 'GET', `/api/contacts/${c.id}/history`)).statusCode).toBe(404);
          expect((await call(who, 'GET', `/api/contacts?q=${c.phone}`)).json().page.total).toBe(0);
        }
        expect(Number((await q<{ n: string }>('SELECT count(*) AS n FROM public.status_history WHERE contact_id = $1', [c.id]))[0]!.n)).toBe(history);
        const ev = await audits(`action = 'contact.deleted' AND entity_id = $1`, [c.id]);
        expect(ev).toHaveLength(1);
        expect(ev[0]).toMatchObject({ actor_id: S4.edC, details: { reason: 'Wrong company entered', status: 'Email sent', owner_id: S4.mC1, owner_team_id: S4.teamC } });
        expect(JSON.stringify(ev)).not.toContain(c.phone);

        // Q-5: the number is free; restoring is refused while it is in use, then allowed.
        const again = await call(S4.mC2, 'POST', '/api/contacts', newContact({ phone: c.phone }));
        expect(again.statusCode).toBe(201);
        expect((await call(S4.edC, 'POST', `/api/contacts/${c.id}/restore`)).statusCode).toBe(403);
        expect((await call(S4.edC, 'GET', '/api/contacts/deleted')).statusCode).toBe(403);
        const listed = (await call(ID.admin, 'GET', '/api/contacts/deleted')).json().items as { id: string; deleteReason: string; deletedBy: { id: string } }[];
        expect(listed.find((x) => x.id === c.id)).toMatchObject({ deleteReason: 'Wrong company entered', deletedBy: { id: S4.edC } });
        expect(await errCode(call(ID.admin, 'POST', `/api/contacts/${c.id}/restore`))).toEqual([409, 'restore_conflict']);
        const dup = again.json() as { id: string };
        expect((await call(ID.admin, 'POST', `/api/contacts/${dup.id}/delete`, { version: await versionOf(dup.id), reason: 'Entered twice' })).statusCode).toBe(200);
        const restored = await call(ID.admin, 'POST', `/api/contacts/${c.id}/restore`);
        expect(restored.statusCode).toBe(200);
        expect(restored.json()).toMatchObject({ id: c.id, status: 'Email sent', ownerId: S4.mC1 });
        expect((await call(S4.mC1, 'GET', `/api/contacts/${c.id}/history`)).json().items).toHaveLength(history);
        expect(await audits(`action = 'contact.restored' AND entity_id = $1 AND actor_id = $2`, [c.id, ID.admin])).toHaveLength(1);
      });

      it('nothing in the application can hard-delete a contact', async () => {
        const c = await create(S4.edC, S4.mC1);
        expect((await call(ID.admin, 'DELETE', `/api/contacts/${c.id}`)).statusCode).toBe(404); // no such route
        expect((await raw(ID.admin, '/e2e-authz/raw-hard-delete', { contactId: c.id })).json()).toEqual({ sqlstate: '42501' });
      });
    });

    describe('feature 3: bulk transfers and handover', () => {
      const preview = (who: string, body: Record<string, unknown>) => call(who, 'POST', '/api/contacts/transfers/preview', body);
      const commit = (who: string, body: Record<string, unknown>) => call(who, 'POST', '/api/contacts/transfers', body);

      it('an ED previews and moves selected contacts within the team; status and follow-up kept; history and one audit event', async () => {
        const a = await create(S4.edC, S4.mC1, { followUpDate: '2027-01-15' });
        const b = await create(S4.edC, S4.mC1);
        expect((await patchContact(S4.mC1, b.id, { status: 'Call postponed' })).statusCode).toBe(200);
        const body = { kind: 'selected', contactIds: [a.id, b.id], toOwnerId: S4.mC2 };
        const p = await preview(S4.edC, body);
        expect(p.statusCode, p.body).toBe(200);
        expect(p.json()).toMatchObject({ count: 2, crossTeam: false, reasonRequired: false, to: { id: S4.mC2, teamId: S4.teamC } });
        expect(await ownerOf(a.id)).toBe(S4.mC1); // the preview changed nothing
        const done = await commit(S4.edC, { ...body, token: p.json().token });
        expect(done.statusCode, done.body).toBe(200);
        expect(done.json()).toMatchObject({ count: 2, toOwnerId: S4.mC2, fromDeactivated: false });
        expect([await ownerOf(a.id), await ownerOf(b.id)]).toEqual([S4.mC2, S4.mC2]);
        const kept = await q<{ status: string; f: string | null }>(`SELECT status::text AS status, follow_up_date::text AS f FROM public.contacts WHERE id = ANY($1::uuid[]) ORDER BY follow_up_date NULLS LAST`, [[a.id, b.id]]);
        expect(kept).toEqual([{ status: 'Not contacted', f: '2027-01-15' }, { status: 'Call postponed', f: null }]);
        const notes = await q<{ note: string }>(`SELECT note FROM public.status_history WHERE contact_id = $1 AND note LIKE 'Reassigned%'`, [a.id]);
        expect(notes).toHaveLength(1);
        const ev = await audits(`action = 'contacts.transferred' AND entity_id = $1`, [done.json().transferId]);
        expect(ev).toHaveLength(1);
        expect(ev[0]).toMatchObject({ actor_id: S4.edC, details: { count: 2, to_owner_id: S4.mC2, to_team_id: S4.teamC, from_teams: { [S4.teamC]: 2 }, reason: null, cross_team: false } });
        expect((ev[0]!.details!.contact_ids as string[]).sort()).toEqual([a.id, b.id].sort());
      });

      it('every selection is validated: members refused, other teams refused, the whole request refused', async () => {
        const mine = await create(S4.edC, S4.mC1);
        const theirs = await create(S4.edD, S4.mD1);
        expect((await preview(S4.mC1, { kind: 'selected', contactIds: [mine.id], toOwnerId: S4.mC2 })).statusCode).toBe(403);
        expect(await errCode(preview(S4.edC, { kind: 'selected', contactIds: [mine.id], toOwnerId: S4.mD1 }))).toEqual([422, 'invalid_owner']);
        expect(await errCode(preview(S4.edC, { kind: 'selected', contactIds: [mine.id, theirs.id], toOwnerId: S4.mC2 }))).toEqual([404, 'contacts_not_found']);
        expect(await errCode(preview(S4.edC, { kind: 'selected', contactIds: [mine.id], toOwnerId: S4.mC1 }))).toEqual([422, 'already_owner']);
        expect((await preview(S4.edC, { kind: 'handover', fromOwnerId: S4.mC1, toOwnerId: S4.mC2 })).statusCode).toBe(403);
        // A forged token, or one for different contacts, moves nothing.
        expect(await errCode(commit(S4.edC, { kind: 'selected', contactIds: [mine.id], toOwnerId: S4.mC2, token: '0'.repeat(64) }))).toEqual([409, 'transfer_stale']);
        expect(await ownerOf(mine.id)).toBe(S4.mC1);
      });

      it('Q-14b: if any contact changed after the preview, nothing is transferred', async () => {
        const a = await create(S4.edC, S4.mC1);
        const b = await create(S4.edC, S4.mC1);
        const body = { kind: 'selected', contactIds: [a.id, b.id], toOwnerId: S4.mC3 };
        const p = (await preview(S4.edC, body)).json();
        expect((await patchContact(S4.mC1, b.id, { notes: 'changed meanwhile' })).statusCode).toBe(200);
        expect(await errCode(commit(S4.edC, { ...body, token: p.token }))).toEqual([409, 'transfer_stale']);
        expect([await ownerOf(a.id), await ownerOf(b.id)]).toEqual([S4.mC1, S4.mC1]);
      });

      it('an admin moves contacts across teams only with a reason (Q-13); team snapshot recorded (Q-49)', async () => {
        const a = await create(S4.edC, S4.mC1);
        const body = { kind: 'selected', contactIds: [a.id], toOwnerId: S4.mD1 };
        expect((await preview(S4.edC, body)).statusCode).toBe(422);
        const p = (await preview(ID.admin, body)).json();
        expect(p).toMatchObject({ crossTeam: true, reasonRequired: true });
        expect(await errCode(commit(ID.admin, { ...body, token: p.token }))).toEqual([422, 'reason_required']);
        expect(await ownerOf(a.id)).toBe(S4.mC1);
        const done = await commit(ID.admin, { ...body, token: p.token, reason: 'Company moved to team D' });
        expect(done.statusCode).toBe(200);
        expect(await ownerOf(a.id)).toBe(S4.mD1);
        expect((await audits(`entity_id = $1`, [done.json().transferId]))[0]).toMatchObject({
          action: 'contacts.transferred', actor_id: ID.admin,
          details: { reason: 'Company moved to team D', cross_team: true, to_team_id: S4.teamD, from_teams: { [S4.teamC]: 1 } },
        });
      });

      it('handover (admin): all of a person\'s contacts and deactivation in one step (Q-15); refused as a whole when deactivation is not allowed', async () => {
        await create(S4.edC, S4.mC3);
        await create(S4.edC, S4.mC3);
        const owned = async (u: string) => Number((await q<{ n: string }>('SELECT count(*) AS n FROM public.contacts WHERE owner_id = $1 AND deleted_at IS NULL', [u]))[0]!.n);
        const before3 = await owned(S4.mC3);
        const before2 = await owned(S4.mC2);
        // An ED who leads a team cannot be deactivated (C4): the handover rolls back with it.
        await create(ID.admin, S4.edD);
        const edBody = { kind: 'handover', fromOwnerId: S4.edD, toOwnerId: S4.mD1 };
        const edPrev = (await preview(ID.admin, edBody)).json();
        expect(await errCode(commit(ID.admin, { ...edBody, token: edPrev.token, reason: 'Leaving', deactivateFrom: true }))).toEqual([409, 'ed_locked']);
        expect(await owned(S4.edD)).toBe(edPrev.count);

        const body = { kind: 'handover', fromOwnerId: S4.mC3, toOwnerId: S4.mC2 };
        const p = (await preview(ID.admin, body)).json();
        expect(p).toMatchObject({ kind: 'handover', count: before3, reasonRequired: true, from: { id: S4.mC3 } });
        const done = await commit(ID.admin, { ...body, token: p.token, reason: 'Left FORESE', deactivateFrom: true });
        expect(done.statusCode, done.body).toBe(200);
        expect(done.json()).toMatchObject({ count: before3, fromDeactivated: true });
        expect([await owned(S4.mC3), await owned(S4.mC2)]).toEqual([0, before2 + before3]);
        expect((await q<{ a: boolean }>('SELECT is_active AS a FROM public.users WHERE id = $1', [S4.mC3]))[0]!.a).toBe(false);
        expect((await audits(`entity_id = $1`, [done.json().transferId]))[0]).toMatchObject({
          action: 'contacts.handed_over', actor_id: ID.admin, details: { from_owner_id: S4.mC3, from_owner_deactivated: true, count: before3 },
        });
        expect(await errCode(preview(ID.admin, body))).toEqual([422, 'nothing_to_transfer']);
      });
    });

    describe('feature 4: CSV export', () => {
      const exp = (who: string, body: Record<string, unknown>) => call(who, 'POST', '/api/contacts/export', body);

      it('members cannot export; an ED exports only their own team', async () => {
        expect((await exp(S4.mC1, { scope: 'team' })).statusCode).toBe(403);
        expect(await errCode(exp(S4.edC, { scope: 'all' }))).toEqual([403, 'export_scope']);
        expect(await errCode(exp(S4.edC, { scope: 'team', teamId: S4.teamD }))).toEqual([403, 'export_scope']);
      });

      it('an ED export: own team only, no owner emails, formulas neutralised, deleted contacts left out, audited with the count', async () => {
        const evil = await create(S4.edC, S4.mC1, { company: '=HYPERLINK("http://evil.example","x")', notes: 'line one\nline, "two"' });
        const gone = await create(S4.edC, S4.mC1, { company: 'D:deleted co' });
        expect((await call(S4.edC, 'POST', `/api/contacts/${gone.id}/delete`, { version: gone.version, reason: 'Not needed' })).statusCode).toBe(200);
        const res = await exp(S4.edC, { scope: 'team' });
        expect(res.statusCode, res.body).toBe(200);
        const { csv, rowCount, fileName } = res.json() as { csv: string; rowCount: number; fileName: string };
        expect(fileName).toMatch(/^hrdb-contacts-d-s4-team-c-\d{4}-\d{2}-\d{2}\.csv$/);
        expect(csv.startsWith('﻿Company,HR name,Phone,Email,Status')).toBe(true);
        expect(csv.split('\r\n')[0]).not.toMatch(/Owner email|Team/);
        expect(csv).toContain(`"'=HYPERLINK(""http://evil.example"",""x"")"`);
        expect(csv).toContain('"line one\nline, ""two"""');
        expect(csv).toContain(evil.phone);
        expect(csv).not.toContain('D:deleted co');
        const visible = Number((await q<{ n: string }>(
          `SELECT count(*) AS n FROM public.contacts c JOIN public.users u ON u.id = c.owner_id WHERE u.team_id = $1 AND c.deleted_at IS NULL`, [S4.teamC]))[0]!.n);
        expect(rowCount).toBe(visible);
        const ev = await audits(`action = 'contacts.exported' AND actor_id = $1`, [S4.edC]);
        expect(ev.at(-1)).toMatchObject({ details: { scope: 'team', team_id: S4.teamC, row_count: visible, owner_emails_included: false } });
        expect(JSON.stringify(ev)).not.toContain(evil.phone);
      });

      it('an admin exports all contacts or one team, with owner email and team', async () => {
        const all = (await exp(ID.admin, { scope: 'all' })).json() as { csv: string; rowCount: number };
        expect(all.csv.split('\r\n')[0]).toContain('Owner email,Team');
        expect(all.rowCount).toBe(Number((await q<{ n: string }>('SELECT count(*) AS n FROM public.contacts WHERE deleted_at IS NULL'))[0]!.n));
        const one = (await exp(ID.admin, { scope: 'team', teamId: S4.teamD })).json() as { csv: string };
        expect(one.csv).toContain('d-m-d1@svce.ac.in');
        expect(one.csv).not.toContain('d-m-c1@svce.ac.in');
        expect(await errCode(exp(ID.admin, { scope: 'team' }))).toEqual([422, 'team_required']);
      });
    });

    describe('feature 5: CSV import', () => {
      const prev = (who: string, body: Record<string, unknown>) => call(who, 'POST', '/api/contacts/import/preview', body);
      const commitImport = (who: string, body: Record<string, unknown>) => call(who, 'POST', '/api/contacts/import', body);
      const count = async () => Number((await q<{ n: string }>('SELECT count(*) AS n FROM public.contacts'))[0]!.n);
      const uploads = async () => Number((await q<{ n: string }>('SELECT count(*) AS n FROM public.uploads'))[0]!.n);

      it('the template is downloadable', async () => {
        const res = await call(S4.mC1, 'GET', '/api/contacts/import/template');
        expect(res.json().csv).toBe('﻿hr_name,phone,email,company,interview_mode,hr_count,transport,internship,address\r\n');
      });

      it('preview: row outcomes without saving anything; "Already in HRDB" says nothing about the other contact', async () => {
        const other = await create(S4.edD, S4.mD1); // team D: invisible to the member
        const p1 = fresh(); const p2 = fresh();
        const csv = ['HR Name,Mobile,Mail,Company,Mode', `D:imp one,+91 ${p1},imp1@example.com,D:co,online`,
          'D:bad,12345,,D:co,', `D:dup,0${p1},,D:co,`, `D:theirs,${other.phone},,D:co,`, `D:two,${p2},,D:co,Offline`].join('\r\n');
        const [c0, u0] = [await count(), await uploads()];
        const res = await prev(S4.mC1, { csv, fileName: 'contacts.csv' });
        expect(res.statusCode, res.body).toBe(200);
        const body = res.json();
        expect(body.totals).toEqual({ rows: 5, new: 2, invalid: 1, duplicateInFile: 1, alreadyInHrdb: 1 });
        expect(body.rows.map((r: { row: number; status: string }) => [r.row, r.status])).toEqual([
          [2, 'new'], [3, 'invalid'], [4, 'duplicate_in_file'], [5, 'already_in_hrdb'], [6, 'new'],
        ]);
        expect(body.columns.mapped.map((m: { column: string }) => m.column)).toEqual(['hr_name', 'phone', 'email', 'company', 'interview_mode']);
        expect(JSON.stringify(body)).not.toMatch(new RegExp(`${S4.mD1}|${other.id}|D:s4 team D|d-m-d1|12345`));
        expect([await count(), await uploads()]).toEqual([c0, u0]);
      });

      it('commit: imports the valid new rows in one go, records the upload and audit; a retry with the same key imports nothing again', async () => {
        const p1 = fresh(); const p2 = fresh();
        const csv = `hr_name,phone,company\nD:imp a,${p1},D:co\nD:imp b,${p2},D:co\nD:imp bad,1,D:co\n`;
        const pv = (await prev(S4.mC1, { csv, fileName: 'mine.csv' })).json();
        const key = '0b5e0f52-6a4c-4e0e-9a3f-000000000001';
        const c0 = await count();
        const first = await commitImport(S4.mC1, { csv, fileName: 'mine.csv', token: pv.token, importKey: key });
        expect(first.statusCode, first.body).toBe(200);
        expect(first.json()).toMatchObject({ replayed: false, rowsTotal: 3, rowsAdded: 2, rowsSkipped: 1 });
        expect(await count()).toBe(c0 + 2);
        const owners = await q<{ o: string; by: string }>(`SELECT owner_id::text AS o, created_by::text AS by FROM public.contacts WHERE phone = ANY($1::text[])`, [[p1, p2]]);
        expect(owners).toEqual([{ o: S4.mC1, by: S4.mC1 }, { o: S4.mC1, by: S4.mC1 }]);
        const up = await q<{ k: string; f: string; by: string }>('SELECT import_key::text AS k, for_member_id::text AS f, uploaded_by::text AS by FROM public.uploads WHERE id = $1', [first.json().uploadId]);
        expect(up).toEqual([{ k: key, f: S4.mC1, by: S4.mC1 }]);
        expect((await audits(`action = 'contacts.imported' AND entity_id = $1`, [first.json().uploadId]))[0]).toMatchObject({
          actor_id: S4.mC1, details: { rows_total: 3, rows_added: 2, invalid: 1, for_member_id: S4.mC1 },
        });
        const retry = await commitImport(S4.mC1, { csv, fileName: 'mine.csv', token: pv.token, importKey: key });
        expect(retry.json()).toMatchObject({ replayed: true, uploadId: first.json().uploadId, rowsAdded: 2 });
        expect(await count()).toBe(c0 + 2);
        // A new preview of the same file: everything is now already in HRDB.
        const pv2 = (await prev(S4.mC1, { csv, fileName: 'mine.csv' })).json();
        expect(pv2.totals).toMatchObject({ new: 0, alreadyInHrdb: 2, invalid: 1 });
      });

      it('a changed file, another recipient, or a bad file is refused, and nothing is imported', async () => {
        const csv = `hr_name,phone,company\nD:x,${fresh()},D:co\n`;
        const pv = (await prev(S4.mC1, { csv, fileName: 'x.csv' })).json();
        const c0 = await count();
        const changed = `hr_name,phone,company\nD:x,${fresh()},D:co\n`;
        expect(await errCode(commitImport(S4.mC1, { csv: changed, fileName: 'x.csv', token: pv.token, importKey: '0b5e0f52-6a4c-4e0e-9a3f-000000000002' }))).toEqual([409, 'import_changed']);
        expect(await errCode(prev(S4.mC1, { csv, fileName: 'x.csv', forMemberId: S4.mC2 }))).toEqual([403, 'recipient_not_allowed']);
        expect(await errCode(prev(S4.edC, { csv, fileName: 'x.csv', forMemberId: S4.mD1 }))).toEqual([422, 'invalid_recipient']);
        expect(await errCode(prev(S4.edC, { csv, fileName: 'x.csv' }))).toEqual([422, 'recipient_required']);
        expect(await errCode(prev(S4.mC1, { csv: 'hr_name,phone\nx,1', fileName: 'x.csv' }))).toEqual([422, 'missing_columns']);
        const big = `hr_name,phone,company\n${'D:x,9000000000,D:co\n'.repeat(5001)}`;
        expect(await errCode(prev(S4.mC1, { csv: big, fileName: 'big.csv' }))).toEqual([422, 'too_many_rows']);
        expect(await count()).toBe(c0);
      });

      it('an ED imports for a member of their team', async () => {
        const csv = `hr_name,phone,company\nD:ed import,${fresh()},D:co\n`;
        const pv = (await prev(S4.edC, { csv, fileName: 'team.csv', forMemberId: S4.mC2 })).json();
        const res = await commitImport(S4.edC, { csv, fileName: 'team.csv', forMemberId: S4.mC2, token: pv.token, importKey: '0b5e0f52-6a4c-4e0e-9a3f-000000000003' });
        expect(res.json()).toMatchObject({ replayed: false, rowsAdded: 1 });
        const up = (await call(S4.edC, 'GET', `/api/uploads/${res.json().uploadId}`)).json();
        expect(up).toMatchObject({ forMemberId: S4.mC2, uploadedBy: S4.edC, rowsAdded: 1 });
        // The member sees the record too; the ED is a role label to them (C10).
        expect((await call(S4.mC2, 'GET', `/api/uploads/${res.json().uploadId}`)).json()).toMatchObject({ forMemberId: S4.mC2, uploadedBy: null, rowsAdded: 1 });
      });
    });
  });

  describe('Stage 6: concurrency and ownership guards (0010)', () => {
    const S6 = {
      teamE: id('61'), edE: id('60'), h1: id('62'), h2: id('63'), h3: id('64'), h4: id('65'), h5: id('66'), h6: id('67'),
      hOff: id('68'), r1: id('69'), r2: id('70'),
    };
    let n = 5_500_000_000; // Stage 4 uses 66..., the dashboard 77..., Stage 3 88...
    const fresh = () => String(n++);
    const create = async (who: string, ownerId: string, extra: Record<string, unknown> = {}) => {
      const res = await call(who, 'POST', '/api/contacts', newContact({ phone: fresh(), ownerId, ...extra }));
      expect(res.statusCode, res.body).toBe(201);
      return res.json() as { id: string; phone: string; version: number };
    };
    const softDelete = async (cid: string) => {
      const res = await call(ID.admin, 'POST', `/api/contacts/${cid}/delete`, { version: await versionOf(cid), reason: 'Stage 6 test deletion' });
      expect(res.statusCode, res.body).toBe(200);
    };
    /** As postgres: every contact the person owns, deleted ones included. */
    const ownedAll = async (u: string) => Number((await q<{ n: string }>('SELECT count(*) AS n FROM public.contacts WHERE owner_id = $1', [u]))[0]!.n);
    const row = async (cid: string) => (await q<{ o: string; deleted: boolean; status: string }>(
      'SELECT owner_id::text AS o, deleted_at IS NOT NULL AS deleted, status::text AS status FROM public.contacts WHERE id = $1', [cid]))[0]!;
    const isActive = async (u: string) => (await q<{ a: boolean }>('SELECT is_active AS a FROM public.users WHERE id = $1', [u]))[0]!.a;
    const errCode = async (p: PromiseLike<{ statusCode: number; json: () => { error?: { code?: string } } }>) => {
      const r = await p; return [r.statusCode, r.json().error?.code] as [number, string | undefined];
    };
    /** Waits until `count` hrdb_app sessions are waiting on a lock (they really run in parallel). */
    const lockWaiters = async (count: number) => {
      for (let i = 0; i < 100; i++) {
        const w = Number((await q<{ n: string }>(
          `SELECT count(*) AS n FROM pg_stat_activity WHERE usename = 'hrdb_app' AND wait_event_type = 'Lock' AND datname = current_database()`))[0]!.n);
        if (w >= count) return w;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`expected ${count} sessions waiting on a lock`);
    };
    /** Holds a row lock on users(id) in a separate postgres session until release(). */
    const holdUserRow = async (userId: string) => {
      const holder = new pg.Client({ connectionString: ADMIN_URL });
      await holder.connect();
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM public.users WHERE id = $1 FOR UPDATE', [userId]);
      return async () => { await holder.query('ROLLBACK'); await holder.end(); };
    };

    beforeAll(async () => {
      const marker = await q<{ m10: boolean }>(
        `SELECT coalesce(obj_description(to_regprocedure('public.contacts_handover_deleted(uuid, uuid)'), 'pg_proc'), '') LIKE 'HRDB migration 0010:%' AS m10`);
      if (!marker[0]!.m10) throw new Error('the throwaway database needs the proposed migration 0010 applied');
      await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES ($1, 'D:ed_e', 'd-ed-e@svce.ac.in', 'ed', NULL, true)`, [S6.edE]);
      await q(`INSERT INTO public.teams (id, name, ed_id) VALUES ($1, 'D:s6 team E', $2)`, [S6.teamE, S6.edE]);
      await q(`UPDATE public.users SET team_id = $1 WHERE id = $2`, [S6.teamE, S6.edE]);
      await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
        ($1, 'D:h1', 'd-h1@svce.ac.in', 'member', $12, true), ($2, 'D:h2', 'd-h2@svce.ac.in', 'member', $12, true),
        ($3, 'D:h3', 'd-h3@svce.ac.in', 'member', $12, true), ($4, 'D:h4', 'd-h4@svce.ac.in', 'member', $12, true),
        ($5, 'D:h5', 'd-h5@svce.ac.in', 'member', $12, true), ($6, 'D:h6', 'd-h6@svce.ac.in', 'member', $12, true),
        ($7, 'D:h_off', 'd-h-off@svce.ac.in', 'member', $12, false), ($8, 'D:r1', 'd-r1@svce.ac.in', 'member', $12, true),
        ($9, 'D:r2', 'd-r2@svce.ac.in', 'member', $12, true), ($10, 'D:h7', 'd-h7@svce.ac.in', 'member', $12, true),
        ($11, 'D:h8', 'd-h8@svce.ac.in', 'member', $12, true)`,
        [S6.h1, S6.h2, S6.h3, S6.h4, S6.h5, S6.h6, S6.hOff, S6.r1, S6.r2, id('71'), id('72'), S6.teamE]);
      await signIn(S6.edE, 'd-ed-e@svce.ac.in');
      await signIn(S6.h1, 'd-h1@svce.ac.in');
    });

    describe('handover (F-07)', () => {
      const preview = (from: string, to: string) => call(ID.admin, 'POST', '/api/contacts/transfers/preview', { kind: 'handover', fromOwnerId: from, toOwnerId: to });
      const commit = (from: string, to: string, token: string, deactivateFrom: boolean) =>
        call(ID.admin, 'POST', '/api/contacts/transfers', { kind: 'handover', fromOwnerId: from, toOwnerId: to, token, reason: 'Left FORESE', deactivateFrom });

      it('active, Blacklisted and deleted contacts all move; deleted ones stay deleted; a later restore goes to the new owner; audited', async () => {
        const a = await create(ID.admin, S6.h1);
        const b = await create(ID.admin, S6.h1, { status: 'Blacklisted' });
        const d = await create(ID.admin, S6.h1);
        await softDelete(d.id);
        const p = await preview(S6.h1, S6.h2);
        expect(p.json()).toMatchObject({ count: 2 }); // deleted contacts are not listed (RLS) but still move
        const done = await commit(S6.h1, S6.h2, p.json().token, true);
        expect(done.statusCode, done.body).toBe(200);
        expect(done.json()).toMatchObject({ count: 2, fromDeactivated: true });
        expect(await ownedAll(S6.h1)).toBe(0);
        expect(await isActive(S6.h1)).toBe(false);
        expect([await row(a.id), await row(b.id), await row(d.id)]).toEqual([
          { o: S6.h2, deleted: false, status: 'Not contacted' }, { o: S6.h2, deleted: false, status: 'Blacklisted' },
          { o: S6.h2, deleted: true, status: 'Not contacted' },
        ]);
        expect(await q<{ note: string }>(`SELECT note FROM public.status_history WHERE contact_id = $1 AND note LIKE 'Reassigned%'`, [d.id])).toHaveLength(1);
        const ev = await q<{ details: Record<string, unknown> }>(`SELECT details FROM public.audit_log WHERE action = 'contacts.handed_over' AND entity_id = $1`, [done.json().transferId]);
        expect(ev).toHaveLength(1);
        expect(ev[0]!.details).toMatchObject({ count: 2, deleted_contacts_moved: 1, from_owner_id: S6.h1, from_owner_deactivated: true });
        expect(ev[0]!.details.contact_ids).toHaveLength(2);
        const restored = await call(ID.admin, 'POST', `/api/contacts/${d.id}/restore`, {});
        expect(restored.statusCode, restored.body).toBe(200);
        expect(await row(d.id)).toMatchObject({ o: S6.h2, deleted: false });
        expect((await call(S6.h1, 'GET', '/api/contacts')).statusCode).toBe(401); // 0006: the deactivated person is signed out
      });

      it('a handover without deactivation, then deactivating the person: they own nothing, deleted contacts included', async () => {
        await create(ID.admin, S6.h3);
        const d = await create(ID.admin, S6.h3);
        await softDelete(d.id);
        const p = await preview(S6.h3, S6.h2);
        const done = await commit(S6.h3, S6.h2, p.json().token, false);
        expect(done.json()).toMatchObject({ count: 1, fromDeactivated: false });
        expect((await call(ID.admin, 'PATCH', `/api/users/${S6.h3}`, { isActive: false })).statusCode).toBe(200);
        expect([await ownedAll(S6.h3), await isActive(S6.h3)]).toEqual([0, false]);
        expect((await row(d.id)).o).toBe(S6.h2);
      });

      it('a failed handover changes nothing (deleted contacts and the person included); a handover to an inactive person is refused', async () => {
        const a = await create(ID.admin, S6.h4);
        const d = await create(ID.admin, S6.h4);
        await softDelete(d.id);
        const p = await preview(S6.h4, S6.h2);
        const late = await create(ID.admin, S6.h4); // added after the preview
        expect(await errCode(commit(S6.h4, S6.h2, p.json().token, true))).toEqual([409, 'transfer_stale']);
        expect([(await row(a.id)).o, (await row(d.id)).o, (await row(late.id)).o, await isActive(S6.h4)]).toEqual([S6.h4, S6.h4, S6.h4, true]);
        expect(await q(`SELECT 1 FROM public.audit_log WHERE action = 'contacts.handed_over' AND details->>'from_owner_id' = $1`, [S6.h4])).toHaveLength(0);
        expect(await errCode(preview(S6.h4, S6.hOff))).toEqual([422, 'invalid_owner']);
        // Direct SQL cannot give a contact to an inactive person either (0005's guard refuses first; 0010's trigger behind it).
        expect((await call(ID.admin, 'POST', '/e2e-authz/raw-contact', { ownerId: S6.hOff, phone: fresh() })).statusCode).not.toBe(200);
        expect(await ownedAll(S6.hOff)).toBe(0);
      });

      it('a contact given to the person while their handover runs: exactly one wins, and nobody deactivated keeps a contact', async () => {
        await create(ID.admin, S6.h5);
        const x = await create(ID.admin, S6.h6);
        const p = await preview(S6.h5, S6.h2);
        const release = await holdUserRow(S6.h5);
        let handover: Promise<Awaited<ReturnType<typeof call>>>;
        let reassign: Promise<Awaited<ReturnType<typeof call>>>;
        let waited: unknown = null;
        try {
          handover = Promise.resolve(commit(S6.h5, S6.h2, p.json().token, true));
          await lockWaiters(1);
          reassign = Promise.resolve(call(S6.edE, 'POST', `/api/contacts/${x.id}/reassign`, { ownerId: S6.h5 }));
          waited = await lockWaiters(2).catch((e: Error) => e.message);
        } finally {
          await release();
        }
        const [h, r] = await Promise.all([handover!, reassign!]);
        expect(waited, `handover ${h.statusCode} ${h.body} / reassignment ${r.statusCode} ${r.body}`).toBe(2);
        const outcome = [h.statusCode, h.json().error?.code ?? null, r.statusCode, r.json().error?.code ?? null];
        expect([[200, null, 409, 'owner_inactive'], [409, 'transfer_stale', 200, null]]).toContainEqual(outcome);
        if (h.statusCode === 200) {
          expect([await isActive(S6.h5), await ownedAll(S6.h5), (await row(x.id)).o]).toEqual([false, 0, S6.h6]);
        } else {
          expect([await isActive(S6.h5), (await row(x.id)).o]).toEqual([true, S6.h5]);
        }
      });

      it('Q-15: PATCH isActive=false is refused (409 owner_has_contacts) while the person owns a contact; nothing changes; a handover with deactivate does both', async () => {
        const h7 = id('71');
        await create(ID.admin, h7);
        const s = await signIn(h7, 'd-h7@svce.ac.in');
        const off = await call(ID.admin, 'PATCH', `/api/users/${h7}`, { isActive: false });
        expect([off.statusCode, off.json().error?.code]).toEqual([409, 'owner_has_contacts']);
        expect(off.json().error.message).toMatch(/owns 1 contact and cannot be deactivated/);
        expect([await isActive(h7), await ownedAll(h7)]).toEqual([true, 1]);
        expect((await call(s, 'GET', '/api/contacts')).statusCode).toBe(200); // still signed in (0006 did not fire)
        const p = await preview(h7, S6.h2);
        const done = await commit(h7, S6.h2, p.json().token, true);
        expect(done.statusCode, done.body).toBe(200);
        expect(done.json()).toMatchObject({ count: 1, deletedCount: 0, fromDeactivated: true });
        expect([await isActive(h7), await ownedAll(h7)]).toEqual([false, 0]);
      });
    });

    describe('Q-15: deactivation requires handover (0013, approved 2026-12-14)', () => {
      let at0013 = false;
      let k = 0;
      let p = 5_900_000_000;
      const phone = () => String(p++);
      /** A fresh active member without a team (the Q-15 fixtures stay out of the 14-member team limit). */
      const member = async () => {
        const u = id(String(9000 + ++k));
        await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES ($1, $2, $3, 'member', NULL, true)`,
          [u, `D:q15 ${k}`, `d-q15-${k}@svce.ac.in`]);
        return u;
      };
      const add = async (owner: string) => (await call(ID.admin, 'POST', '/api/contacts', newContact({ phone: phone(), ownerId: owner }))).json() as { id: string };
      const deactivate = (u: string) => call(ID.admin, 'PATCH', `/api/users/${u}`, { isActive: false });
      const handPreview = (from: string, to: string) => call(ID.admin, 'POST', '/api/contacts/transfers/preview', { kind: 'handover', fromOwnerId: from, toOwnerId: to });
      const handCommit = (from: string, to: string, token: string, deactivateFrom: boolean) =>
        call(ID.admin, 'POST', '/api/contacts/transfers', { kind: 'handover', fromOwnerId: from, toOwnerId: to, token, reason: 'Q-15 test', deactivateFrom });
      /** The invariant: nobody inactive owns a contact (deleted ones included). */
      const inactiveOwners = async () => Number((await q<{ n: string }>(
        `SELECT count(*) AS n FROM public.users u JOIN public.contacts c ON c.owner_id = u.id WHERE NOT u.is_active AND u.id::text LIKE 'dddddddd-0000-4000-8000-0000000090%'`))[0]!.n);
      type Res = Awaited<ReturnType<typeof call>>;
      /** Runs `first`, then `second`, both waiting on a held lock on `target`'s row, then releases it. */
      const race = async (target: string, first: () => PromiseLike<Res>, second: () => PromiseLike<Res>) => {
        const release = await holdUserRow(target);
        let a: Promise<Res> | undefined;
        let b: Promise<Res> | undefined;
        let waited: unknown = null;
        try {
          a = Promise.resolve(first());
          await lockWaiters(1);
          b = Promise.resolve(second());
          waited = await lockWaiters(2).catch((e: Error) => e.message);
        } finally {
          await release();
        }
        const [ra, rb] = await Promise.all([a!, b!]);
        expect(waited, `${ra.statusCode} ${ra.body} / ${rb.statusCode} ${rb.body}`).toBe(2);
        return [ra, rb] as const;
      };
      const code = (r: Res) => [r.statusCode, r.json().error?.code ?? null] as const;

      beforeAll(async () => {
        at0013 = (await q<{ v: boolean }>(`SELECT to_regprocedure('public.contacts_owned_counts(uuid)') IS NOT NULL AS v`))[0]!.v;
      });

      it('E1: a user who owns nothing is deactivated (and signed out)', async () => {
        const u = await member();
        expect((await deactivate(u)).statusCode).toBe(200);
        expect(await isActive(u)).toBe(false);
      });

      it('E2: active contacts: 409 with the count, nothing changes', async () => {
        const u = await member();
        await add(u); await add(u);
        const r = await deactivate(u);
        expect(code(r)).toEqual([409, 'owner_has_contacts']);
        expect(r.json().error.message).toMatch(/owns 2 contacts and cannot be deactivated .*Handover with "deactivate"/);
        expect([await isActive(u), await ownedAll(u)]).toEqual([true, 2]);
        expect(await q(`SELECT 1 FROM public.audit_log WHERE action = 'user.updated' AND entity_id = $1`, [u])).toHaveLength(0);
      });

      it('E3: only deleted contacts: 409 (0013 counts them); the handover moves them and deactivates (the gap is fixed)', async (ctx) => {
        if (!at0013) ctx.skip();
        const u = await member();
        const to = await member();
        const c = await add(u);
        await softDelete(c.id);
        const r = await deactivate(u);
        expect(code(r)).toEqual([409, 'owner_has_contacts']);
        expect(r.json().error.message).toMatch(/owns 0 contacts and 1 deleted contact/);
        const pv = await handPreview(u, to);
        expect(pv.statusCode, pv.body).toBe(200);
        expect(pv.json()).toMatchObject({ count: 0, deletedCount: 1, contacts: [] });
        const done = await handCommit(u, to, pv.json().token, true);
        expect(done.statusCode, done.body).toBe(200);
        expect(done.json()).toMatchObject({ count: 0, deletedCount: 1, fromDeactivated: true });
        expect([await isActive(u), await ownedAll(u), await row(c.id)]).toEqual([false, 0, { o: to, deleted: true, status: 'Not contacted' }]);
        const ev = await q<{ details: Record<string, unknown> }>(`SELECT details FROM public.audit_log WHERE action = 'contacts.handed_over' AND entity_id = $1`, [done.json().transferId]);
        expect(ev[0]!.details).toMatchObject({ count: 0, deleted_contacts_moved: 1, from_owner_deactivated: true, contact_ids: [] });
        // Nothing left to hand over now.
        expect(code(await handPreview(u, to))).toEqual([422, 'nothing_to_transfer']);
      });

      it('E3 before 0013: a deleted-only owner cannot be counted by the backend (documented gap; 0013 closes it)', async (ctx) => {
        if (at0013) ctx.skip();
        const u = await member();
        const to = await member();
        const c = await add(u);
        await softDelete(c.id);
        expect(code(await handPreview(u, to))).toEqual([422, 'nothing_to_transfer']);
      });

      it('E4: active and deleted contacts: 409 names both; the handover moves both', async (ctx) => {
        if (!at0013) ctx.skip();
        const u = await member();
        const to = await member();
        await add(u);
        const d = await add(u);
        await softDelete(d.id);
        const r = await deactivate(u);
        expect(code(r)).toEqual([409, 'owner_has_contacts']);
        expect(r.json().error.message).toMatch(/owns 1 contact and 1 deleted contact/);
        const pv = await handPreview(u, to);
        expect(pv.json()).toMatchObject({ count: 1, deletedCount: 1 });
        const done = await handCommit(u, to, pv.json().token, true);
        expect(done.json()).toMatchObject({ count: 1, deletedCount: 1, fromDeactivated: true });
        expect([await isActive(u), await ownedAll(u), await ownedAll(to)]).toEqual([false, 0, 2]);
      });

      it('E5/E6: a handover without deactivate, then PATCH: deactivated; a stale token after a deletion is refused', async () => {
        const u = await member();
        const to = await member();
        const a = await add(u);
        await add(u);
        const pv = await handPreview(u, to);
        await softDelete(a.id); // changes what the preview saw
        expect(code(await handCommit(u, to, pv.json().token, true))).toEqual([409, 'transfer_stale']);
        expect([await isActive(u), await ownedAll(u)]).toEqual([true, 2]);
        const pv2 = await handPreview(u, to);
        expect(pv2.json()).toMatchObject({ count: 1, deletedCount: at0013 ? 1 : 0 });
        expect((await handCommit(u, to, pv2.json().token, false)).statusCode).toBe(200);
        expect((await deactivate(u)).statusCode).toBe(200);
        expect([await isActive(u), await ownedAll(u)]).toEqual([false, 0]);
      });

      it('E7: a selected transfer moves the visible contacts away; a deleted one still blocks (0013) until a handover', async (ctx) => {
        if (!at0013) ctx.skip();
        const u = await member();
        const to = await member();
        const a = await add(u);
        const d = await add(u);
        await softDelete(d.id);
        const sp = await call(ID.admin, 'POST', '/api/contacts/transfers/preview', { kind: 'selected', contactIds: [a.id], toOwnerId: to });
        expect(sp.statusCode, sp.body).toBe(200);
        expect(sp.json()).toMatchObject({ count: 1, deletedCount: 0 });
        expect((await call(ID.admin, 'POST', '/api/contacts/transfers', { kind: 'selected', contactIds: [a.id], toOwnerId: to, token: sp.json().token })).statusCode).toBe(200);
        expect(code(await deactivate(u))).toEqual([409, 'owner_has_contacts']);
        const pv = await handPreview(u, to);
        expect((await handCommit(u, to, pv.json().token, true)).json()).toMatchObject({ count: 0, deletedCount: 1, fromDeactivated: true });
      });

      it('E8/E9: an inactive user: PATCH isActive=false and other changes are not refused; reactivation is unaffected', async () => {
        const u = await member();
        expect((await deactivate(u)).statusCode).toBe(200);
        expect((await deactivate(u)).statusCode).toBe(200);
        expect((await call(ID.admin, 'PATCH', `/api/users/${u}`, { name: 'D:q15 renamed' })).statusCode).toBe(200);
        expect((await call(ID.admin, 'PATCH', `/api/users/${u}`, { isActive: true })).statusCode).toBe(200);
        expect(await isActive(u)).toBe(true);
      });

      it('E10/E11: a team ED with contacts is ed_locked first; an admin is admin_replacement_required first', async () => {
        await create(ID.admin, S6.edE);
        expect(await errCode(deactivate(S6.edE))).toEqual([409, 'ed_locked']);
        expect(await isActive(S6.edE)).toBe(true);
        const otherAdmin = (await q<{ id: string }>(`SELECT id::text AS id FROM public.users WHERE role = 'admin' AND is_active AND id <> $1 LIMIT 1`, [ID.admin]))[0]!.id;
        expect(await errCode(deactivate(otherAdmin))).toEqual([409, 'admin_replacement_required']);
      });

      it('E13: over 2,000 contacts: 409 with the count, and the handover limit (2,000) still applies', async () => {
        const u = await member();
        await q('BEGIN');
        await q(`SET LOCAL hrdb.system_actor = 'e2e-q15'`);
        await q(`INSERT INTO public.contacts (owner_id, hr_name, company, phone)
                   SELECT $1, 'D:q15 bulk ' || g, 'D:q15 co', ($2::bigint + g)::text FROM generate_series(1, 2001) g`, [u, 5_910_000_000]);
        await q('COMMIT');
        const r = await deactivate(u);
        expect(code(r)).toEqual([409, 'owner_has_contacts']);
        expect(r.json().error.message).toMatch(/owns 2001 contacts/);
        const to = await member();
        expect(code(await handPreview(u, to))).toEqual([422, 'too_many_contacts']);
        expect([await isActive(u), await ownedAll(u)]).toEqual([true, 2001]);
      });

      it('E19: a direct UPDATE as hrdb_app, skipping the backend, is refused by the database (HRD10 -> 409)', async (ctx) => {
        if (!at0013) ctx.skip();
        const u = await member();
        await add(u);
        const r = await call(ID.admin, 'POST', '/e2e-authz/raw-deactivate', { userId: u });
        expect(code(r)).toEqual([409, 'owner_has_contacts']);
        expect(await isActive(u)).toBe(true);
      });

      describe('concurrency (each order is forced with a held row lock on the person)', () => {
        it('E14: deactivate vs a new contact for them: exactly one wins, in either order', async () => {
          for (const order of ['deactivate-first', 'create-first'] as const) {
            const u = await member();
            const go = () => deactivate(u);
            const mk = () => call(ID.admin, 'POST', '/api/contacts', newContact({ phone: phone(), ownerId: u }));
            const [x, y] = order === 'deactivate-first' ? await race(u, go, mk) : await race(u, mk, go);
            const [off, made] = order === 'deactivate-first' ? [x, y] : [y, x];
            if (order === 'deactivate-first') {
              expect(off.statusCode).toBe(200);
              expect([409, 422], made.body).toContain(made.statusCode);
              expect(await ownedAll(u)).toBe(0);
            } else expect([code(off), made.statusCode]).toEqual([[409, 'owner_has_contacts'], 201]);
            expect(await inactiveOwners()).toBe(0);
          }
        });

        it('E14: deactivate vs an import for them', async () => {
          for (const order of ['deactivate-first', 'import-first'] as const) {
            const u = await member();
            const csv = `hr_name,phone,company\nD:q15 imp a,${phone()},D:co\nD:q15 imp b,${phone()},D:co\n`;
            const pv = await call(ID.admin, 'POST', '/api/contacts/import/preview', { csv, fileName: 'q15.csv', forMemberId: u });
            expect(pv.statusCode, pv.body).toBe(200);
            const go = () => deactivate(u);
            const imp = () => call(ID.admin, 'POST', '/api/contacts/import', { csv, fileName: 'q15.csv', forMemberId: u, token: pv.json().token, importKey: randomUUID() });
            const [x, y] = order === 'deactivate-first' ? await race(u, go, imp) : await race(u, imp, go);
            const [off, im] = order === 'deactivate-first' ? [x, y] : [y, x];
            if (order === 'deactivate-first') {
              expect(off.statusCode).toBe(200);
              expect([409, 422], im.body).toContain(im.statusCode);
              expect(await ownedAll(u)).toBe(0);
            } else {
              expect([code(off), im.statusCode]).toEqual([[409, 'owner_has_contacts'], 200]);
              expect(await ownedAll(u)).toBe(2);
            }
            expect(await inactiveOwners()).toBe(0);
          }
        });

        it('E14: deactivate vs a transfer to them', async () => {
          for (const order of ['deactivate-first', 'transfer-first'] as const) {
            const u = await member();
            const from = await member();
            const c = await add(from);
            const sp = await call(ID.admin, 'POST', '/api/contacts/transfers/preview', { kind: 'selected', contactIds: [c.id], toOwnerId: u });
            const go = () => deactivate(u);
            const tr = () => call(ID.admin, 'POST', '/api/contacts/transfers', { kind: 'selected', contactIds: [c.id], toOwnerId: u, token: sp.json().token });
            const [x, y] = order === 'deactivate-first' ? await race(u, go, tr) : await race(u, tr, go);
            const [off, t] = order === 'deactivate-first' ? [x, y] : [y, x];
            if (order === 'deactivate-first') {
              expect(off.statusCode).toBe(200);
              expect([409, 422], t.body).toContain(t.statusCode);
              expect((await row(c.id)).o).toBe(from);
            } else {
              expect([code(off), t.statusCode]).toEqual([[409, 'owner_has_contacts'], 200]);
              expect((await row(c.id)).o).toBe(u);
            }
            expect(await inactiveOwners()).toBe(0);
          }
        });

        it('E14: deactivate vs restoring a deleted contact to them (restore to a new owner needs 0011)', async (ctx) => {
          const canRestoreTo = (await q<{ v: boolean }>(`SELECT to_regprocedure('public.contact_restore(uuid, uuid)') IS NOT NULL AS v`))[0]!.v;
          if (!canRestoreTo) ctx.skip();
          for (const order of ['deactivate-first', 'restore-first'] as const) {
            const u = await member();
            const from = await member();
            const c = await add(from);
            await softDelete(c.id);
            const go = () => deactivate(u);
            const rs = () => call(ID.admin, 'POST', `/api/contacts/${c.id}/restore`, { ownerId: u });
            const [x, y] = order === 'deactivate-first' ? await race(u, go, rs) : await race(u, rs, go);
            const [off, r] = order === 'deactivate-first' ? [x, y] : [y, x];
            if (order === 'deactivate-first') {
              expect(off.statusCode).toBe(200);
              expect([409, 422], r.body).toContain(r.statusCode);
              expect(await row(c.id)).toMatchObject({ o: from, deleted: true });
            } else {
              expect([code(off), r.statusCode]).toEqual([[409, 'owner_has_contacts'], 200]);
              expect(await row(c.id)).toMatchObject({ o: u, deleted: false });
            }
            expect(await inactiveOwners()).toBe(0);
          }
        });

        it('E15: deactivate vs a handover away from them: either both succeed (handover first) or the deactivation is refused', async () => {
          for (const order of ['deactivate-first', 'handover-first'] as const) {
            const u = await member();
            const to = await member();
            await add(u);
            const pv = await handPreview(u, to);
            const go = () => deactivate(u);
            const ho = () => handCommit(u, to, pv.json().token, false);
            const [x, y] = order === 'deactivate-first' ? await race(u, go, ho) : await race(u, ho, go);
            const [off, h] = order === 'deactivate-first' ? [x, y] : [y, x];
            expect(h.statusCode, h.body).toBe(200);
            if (order === 'deactivate-first') expect(code(off)).toEqual([409, 'owner_has_contacts']);
            else expect(off.statusCode).toBe(200);
            expect(await ownedAll(u)).toBe(0);
            expect(await inactiveOwners()).toBe(0);
          }
        });

        it('E16: deactivate vs a soft delete of their contact: refused either way (0013 counts deleted contacts)', async (ctx) => {
          if (!at0013) ctx.skip();
          const u = await member();
          const c = await add(u);
          const version = await versionOf(c.id);
          const [off, del] = await Promise.all([
            Promise.resolve(deactivate(u)),
            Promise.resolve(call(ID.admin, 'POST', `/api/contacts/${c.id}/delete`, { version, reason: 'Q-15 race deletion' })),
          ]);
          expect(code(off)).toEqual([409, 'owner_has_contacts']);
          expect(del.statusCode, del.body).toBe(200);
          expect([await isActive(u), await ownedAll(u)]).toEqual([true, 1]);
        });

        it('E17: deactivate vs reassigning their contact away: never leaves them inactive with a contact', async () => {
          const u = await member();
          const to = await member();
          const c = await add(u);
          const [off, re] = await Promise.all([
            Promise.resolve(deactivate(u)),
            Promise.resolve(call(ID.admin, 'POST', `/api/contacts/${c.id}/reassign`, { ownerId: to })),
          ]);
          expect(re.statusCode, re.body).toBe(200);
          expect([[200, null], [409, 'owner_has_contacts']]).toContainEqual(code(off));
          expect((await row(c.id)).o).toBe(to);
          expect(await inactiveOwners()).toBe(0);
        });
      });
    });

    describe('import idempotency (F-08: import key reuse)', () => {
      const prev = (body: Record<string, unknown>) => call(S6.edE, 'POST', '/api/contacts/import/preview', body);
      const commitImport = (body: Record<string, unknown>) => call(S6.edE, 'POST', '/api/contacts/import', body);
      const counts = async () => (await q<{ c: string; u: string; a: string }>(
        `SELECT (SELECT count(*) FROM public.contacts) AS c, (SELECT count(*) FROM public.uploads) AS u,
                (SELECT count(*) FROM public.audit_log WHERE action = 'contacts.imported') AS a`))[0]!;
      const forMemberId = S6.h2;
      const file = () => `hr_name,phone,company\nD:s6 a,${fresh()},D:co\nD:s6 b,${fresh()},D:co\n`;

      it('same key and the identical file: the first result is replayed; the server records its own fingerprint', async () => {
        const csv = file();
        const pv = (await prev({ csv, fileName: 's6.csv', forMemberId })).json();
        const key = '0b5e0f52-6a4c-4e0e-9a3f-000000000601';
        const first = await commitImport({ csv, fileName: 's6.csv', forMemberId, token: pv.token, importKey: key });
        expect(first.json()).toMatchObject({ replayed: false, rowsAdded: 2 });
        const c1 = await counts();
        const again = await commitImport({ csv, fileName: 's6.csv', forMemberId, token: pv.token, importKey: key });
        expect(again.json()).toMatchObject({ replayed: true, uploadId: first.json().uploadId, rowsAdded: 2 });
        expect(await counts()).toEqual(c1);
        const fp = await q<{ f: string }>('SELECT import_fingerprint AS f FROM public.uploads WHERE id = $1', [first.json().uploadId]);
        expect(fp[0]!.f).toBe(createHash('sha256').update('hrdb-import-v1\n').update(forMemberId).update('\n').update(csv, 'utf8').digest('hex'));
      });

      it('same key and a different file: 409 import_key_conflict, nothing imported, no upload or audit record', async () => {
        const csv = file();
        const pv = (await prev({ csv, fileName: 'one.csv', forMemberId })).json();
        const key = '0b5e0f52-6a4c-4e0e-9a3f-000000000602';
        expect((await commitImport({ csv, fileName: 'one.csv', forMemberId, token: pv.token, importKey: key })).json()).toMatchObject({ replayed: false });
        const other = file();
        const pv2 = (await prev({ csv: other, fileName: 'two.csv', forMemberId })).json();
        const c1 = await counts();
        expect(await errCode(commitImport({ csv: other, fileName: 'two.csv', forMemberId, token: pv2.token, importKey: key }))).toEqual([409, 'import_key_conflict']);
        expect(await counts()).toEqual(c1);
        // ... and a new key imports that file normally.
        const ok = await commitImport({ csv: other, fileName: 'two.csv', forMemberId, token: pv2.token, importKey: '0b5e0f52-6a4c-4e0e-9a3f-000000000603' });
        expect(ok.json()).toMatchObject({ replayed: false, rowsAdded: 2 });
        // A client cannot supply the fingerprint.
        expect((await commitImport({ csv, fileName: 'one.csv', forMemberId, token: pv.token, importKey: key, importFingerprint: 'ab'.repeat(32) })).statusCode).toBe(400);
      });

      it('two identical requests at the same moment: exactly one import is committed, the other is its replay', async () => {
        const csv = file();
        const pv = (await prev({ csv, fileName: 'twice.csv', forMemberId })).json();
        const body = { csv, fileName: 'twice.csv', forMemberId, token: pv.token, importKey: '0b5e0f52-6a4c-4e0e-9a3f-000000000604' };
        const c0 = await counts();
        const [r1, r2] = await Promise.all([commitImport(body), commitImport(body)]);
        expect([r1.statusCode, r2.statusCode]).toEqual([200, 200]);
        expect([r1.json().replayed, r2.json().replayed].sort()).toEqual([false, true]);
        expect(r1.json().uploadId).toBe(r2.json().uploadId);
        expect(await counts()).toEqual({ c: String(Number(c0.c) + 2), u: String(Number(c0.u) + 1), a: String(Number(c0.a) + 1) });
      });

      it('a failed commit leaves nothing behind, and its key can then be used for that file', async () => {
        const csv = file();
        const pv = (await prev({ csv, fileName: 'f.csv', forMemberId })).json();
        const key = '0b5e0f52-6a4c-4e0e-9a3f-000000000605';
        const c0 = await counts();
        expect(await errCode(commitImport({ csv, fileName: 'f.csv', forMemberId, token: '0'.repeat(64), importKey: key }))).toEqual([409, 'import_changed']);
        expect(await counts()).toEqual(c0);
        expect((await commitImport({ csv, fileName: 'f.csv', forMemberId, token: pv.token, importKey: key })).json()).toMatchObject({ replayed: false, rowsAdded: 2 });
      });
    });

    describe('admin replacement (F-04)', () => {
      const activeAdmins = async () =>
        (await q<{ id: string }>(`SELECT id::text AS id FROM public.users WHERE role = 'admin' AND is_active ORDER BY id`)).map((r) => r.id);

      it('two admins replacing each other at the same moment: exactly one succeeds, the other is refused; two active admins remain', async () => {
        const before = await activeAdmins();
        expect(before).toHaveLength(2);
        const [x, y] = [ID.admin, before.find((a) => a !== ID.admin)!];
        const yEmail = (await q<{ e: string }>('SELECT email AS e FROM public.users WHERE id = $1', [y]))[0]!.e;
        const ySession = await signIn(y, yEmail);
        const xSession = sessions.get(ID.admin)!;
        const replace = (s: Session, outgoingAdminId: string, replacementUserId: string) =>
          Promise.resolve(call(s, 'POST', '/api/admin-replacements', { outgoingAdminId, replacementUserId }));
        const release = await holdUserRow([x, y].sort()[0]!);
        let p1: ReturnType<typeof replace>;
        let p2: ReturnType<typeof replace>;
        try {
          p1 = replace(xSession, y, S6.r1);
          p2 = replace(ySession, x, S6.r2);
          await lockWaiters(2);
        } finally {
          await release();
        }
        const [r1, r2] = await Promise.all([p1!, p2!]);
        try {
          expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 403]);
          const lost = r1.statusCode === 200 ? r2 : r1;
          expect(lost.json().error.code).toBe('actor_not_active_admin');
          const [winner, winnerSession, outgoing, replacement] = r1.statusCode === 200 ? [x, xSession, y, S6.r1] : [y, ySession, x, S6.r2];
          expect(await activeAdmins()).toEqual([winner, replacement].sort());
          expect((await q<{ role: string }>('SELECT role::text AS role FROM public.users WHERE id = $1', [replacement === S6.r1 ? S6.r2 : S6.r1]))[0]!.role).toBe('member');
          // Repeating the successful request changes nothing.
          const again = await call(winnerSession, 'POST', '/api/admin-replacements', { outgoingAdminId: outgoing, replacementUserId: replacement });
          expect([again.statusCode, again.json().error?.code]).toEqual([409, 'not_an_active_admin']);
          expect(await activeAdmins()).toEqual([winner, replacement].sort());
          expect(Number((await q<{ n: string }>(`SELECT count(*) AS n FROM public.audit_log WHERE action = 'user.admin_replaced' AND entity_id = ANY($1::uuid[])`, [[S6.r1, S6.r2]]))[0]!.n)).toBe(1);
        } finally {
          // Put the two original admins back (one transaction, as postgres, attributed to this test) for the rest of the suite.
          await q('BEGIN');
          await q(`SELECT set_config('hrdb.system_actor', 'e2e-stage6-restore', true)`);
          await q(`UPDATE public.users SET role = 'member', team_id = $2 WHERE id = ANY($1::uuid[]) AND role = 'admin'`, [[S6.r1, S6.r2], S6.teamE]);
          await q(`UPDATE public.users SET role = 'admin', team_id = NULL, is_active = true WHERE id = ANY($1::uuid[])`, [[x, y]]);
          await q('COMMIT');
          await signIn(ID.admin, 'd-admin@svce.ac.in');
        }
        expect(await activeAdmins()).toEqual([x, y].sort());
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  // Stage 7 (migration 0011): runs only with HRDB_E2E_LOGIN_URL (the sign-in role on the throwaway).
  describe.skipIf(process.env.HRDB_E2E_LOGIN_URL === undefined)('Stage 7: verified identity and integrity (0011)', () => {
    const S7 = { team: id('81'), ed: id('80'), m1: id('82'), m2: id('83'), m3: id('84'), rl: id('85') };
    const errCode = async (p: PromiseLike<{ statusCode: number; json: () => { error?: { code?: string } } }>) => {
      const r = await p; return [r.statusCode, r.json().error?.code] as [number, string | undefined];
    };
    const sessionIdOf = async (s: Session) =>
      (await q<{ id: string }>('SELECT id::text AS id FROM hrdb_auth.sessions WHERE token_hash = $1', [hashSessionToken(s.token)]))[0]?.id;
    const injectOn = (target: App, s: Session, method: Method, url: string, payload?: unknown) => target.inject({
      method, url,
      headers: { cookie: `hrdb_session=${s.token}`, origin: ORIGIN, 'x-csrf-token': s.csrf },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    /** A second backend instance on the same database (its own pool), as in a multi-instance deployment. */
    let second: App;

    beforeAll(async () => {
      const m = await q<{ ok: boolean }>(`SELECT to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL AS ok`);
      if (!m[0]!.ok) throw new Error('HRDB_E2E_LOGIN_URL is set, so the throwaway database needs migration 0011 applied');
      await q('BEGIN');
      await q(`SELECT set_config('hrdb.system_actor', 'e2e-stage7-fixture', true)`);
      await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES ($1, 'S7:ed', 's7-ed@svce.ac.in', 'ed', NULL, true)`, [S7.ed]);
      await q(`INSERT INTO public.teams (id, name, ed_id) VALUES ($1, 'S7:team', $2)`, [S7.team, S7.ed]);
      await q(`UPDATE public.users SET team_id = $1 WHERE id = $2`, [S7.team, S7.ed]);
      await q(`INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
        ($1, 'S7:m1', 's7-m1@svce.ac.in', 'member', $5, true), ($2, 'S7:m2', 's7-m2@svce.ac.in', 'member', $5, true),
        ($3, 'S7:m3', 's7-m3@svce.ac.in', 'member', $5, true), ($4, 'S7:rl', 's7-rl@svce.ac.in', 'member', $5, true)`,
        [S7.m1, S7.m2, S7.m3, S7.rl, S7.team]);
      await q('COMMIT');
      for (const [u, e] of [[S7.ed, 's7-ed@svce.ac.in'], [S7.m1, 's7-m1@svce.ac.in'], [S7.m2, 's7-m2@svce.ac.in'], [S7.m3, 's7-m3@svce.ac.in'], [S7.rl, 's7-rl@svce.ac.in']] as const) {
        await signIn(u, e);
      }
      second = await buildApp({
        config: integrationConfig({ DATABASE_URL: APP_URL!, ...e2eLoginOverride(), DB_LOCK_TIMEOUT_MS: '800' }), googleVerifier: testVerifier(),
      });
    });
    afterAll(async () => {
      await second?.close();
    });

    describe('identity (F-03)', () => {
      it('the hrdb_app login itself cannot act as an admin by setting app.user_id, nor mint a session', async () => {
        const c = await app.db.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.user_id', $1, true)`, [ID.admin]);
          const r = await c.query<{ u: string | null; n: number }>(`SELECT public.current_app_user_id()::text AS u, (SELECT count(*)::int FROM public.users) AS n`);
          expect(r.rows[0]).toEqual({ u: null, n: 0 });
          await expect(c.query(`SELECT * FROM hrdb_auth.login_google('sub-x', 'd-admin@svce.ac.in', sha256('x'::bytea), '1 hour', '1 hour')`))
            .rejects.toMatchObject({ code: '42501' });
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
          c.release(true);
        }
      });

      it('an API change is attributed to the caller AND the session that made it', async () => {
        const res = await call(ID.admin, 'PATCH', `/api/users/${S7.m3}`, { name: 'S7:m3 renamed' });
        expect(res.statusCode, res.body).toBe(200);
        const row = (await q<{ actor: string; sid: string }>(
          `SELECT actor_id::text AS actor, session_id::text AS sid FROM public.audit_log
            WHERE action = 'user.updated' AND entity_id = $1 ORDER BY occurred_at DESC LIMIT 1`, [S7.m3]))[0]!;
        expect(row).toEqual({ actor: ID.admin, sid: await sessionIdOf(sessions.get(ID.admin)!) });
      });

      it('concurrent requests of different users, on two backend instances: each sees only its own identity and data', async () => {
        for (const u of [S7.m1, S7.m2, S7.m3]) expect((await call(u, 'POST', '/api/contacts', newContact())).statusCode).toBe(201);
        const users = [S7.m1, S7.m2, S7.m3];
        const results = await Promise.all(Array.from({ length: 30 }, (_, i) => {
          const u = users[i % 3]!;
          const target = i % 2 === 0 ? app : second;
          return injectOn(target, sessions.get(u)!, 'GET', i % 4 === 0 ? '/auth/session' : '/api/contacts').then((r) => ({ u, r }));
        }));
        for (const { u, r } of results) {
          expect(r.statusCode, r.body).toBe(200);
          const body = r.json() as { user?: { id: string }; items?: { ownerId: string }[] };
          if (body.user !== undefined) expect(body.user.id).toBe(u);
          else {
            expect(body.items!.length).toBeGreaterThan(0);
            expect(new Set(body.items!.map((c) => c.ownerId))).toEqual(new Set([u]));
          }
        }
      });

      it('a session that ends is refused at once on every instance (401), nothing is written', async () => {
        const s = await signIn(S7.m3, 's7-m3@svce.ac.in');
        expect((await injectOn(second, s, 'GET', '/api/contacts')).statusCode).toBe(200);
        await q(`UPDATE hrdb_auth.sessions SET revoked_at = now(), revoked_reason = 'admin' WHERE token_hash = $1`, [hashSessionToken(s.token)]);
        const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n;
        expect((await injectOn(app, s, 'POST', '/api/contacts', newContact())).statusCode).toBe(401);
        expect((await injectOn(second, s, 'GET', '/api/contacts')).statusCode).toBe(401);
        expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM public.contacts'))[0]!.n).toBe(before);
        await signIn(S7.m3, 's7-m3@svce.ac.in');
      });
    });

    describe('sign-in (Q-35)', () => {
      it('a refused sign-in is recorded with the attempted email, by the sign-in role, never as a user', async () => {
        const email = 's7-nobody@svce.ac.in';
        const res = await app.inject({ method: 'POST', url: '/auth/google', headers: { origin: ORIGIN }, payload: { credential: signIdToken({ email, sub: 'sub-s7-nobody' }) } });
        expect(res.statusCode).toBe(403);
        const rows = await q<{ actor: string | null; sys: string; reason: string }>(
          `SELECT actor_id::text AS actor, system_actor AS sys, details ->> 'reason' AS reason FROM public.audit_log
            WHERE action = 'auth.login_denied' AND details ->> 'email' = $1`, [email]);
        expect(rows).toEqual([{ actor: null, sys: 'auth:google-sign-in', reason: 'not_registered' }]);
      });

      it('without a sign-in connection, sign-in on 0011 fails closed (503 auth_not_configured) and mints nothing', async () => {
        const bare = await buildApp({ config: integrationConfig({ DATABASE_URL: APP_URL! }), googleVerifier: testVerifier() });
        try {
          const before = (await q<{ n: number }>('SELECT count(*)::int AS n FROM hrdb_auth.sessions'))[0]!.n;
          const res = await bare.inject({ method: 'POST', url: '/auth/google', headers: { origin: ORIGIN }, payload: { credential: signIdToken({ email: 's7-m1@svce.ac.in', sub: `sub-${S7.m1}` }) } });
          expect([res.statusCode, res.json().error.code]).toEqual([503, 'auth_not_configured']);
          expect((await q<{ n: number }>('SELECT count(*)::int AS n FROM hrdb_auth.sessions'))[0]!.n).toBe(before);
        } finally {
          await bare.close();
        }
      });
    });

    describe('lock timeout', () => {
      it('a request blocked by a held row lock answers 503 database_busy with Retry-After, changes nothing; the retry succeeds', async () => {
        const c = (await call(S7.m1, 'POST', '/api/contacts', newContact())).json() as { id: string; version: number; notes: string | null };
        const holder = new pg.Client({ connectionString: ADMIN_URL });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT 1 FROM public.contacts WHERE id = $1 FOR UPDATE', [c.id]);
          const res = await injectOn(second, sessions.get(S7.m1)!, 'PATCH', `/api/contacts/${c.id}`, { version: c.version, notes: 'during the lock' });
          expect(res.statusCode, res.body).toBe(503);
          expect(res.headers['retry-after']).toBe('2');
          expect(res.json()).toEqual({ error: { code: 'database_busy', message: 'The database is busy right now; nothing was changed. Try again in a moment.' } });
          expect(res.body).not.toMatch(/lock|contacts|statement|canceling/i);
        } finally {
          await holder.query('ROLLBACK');
          await holder.end();
        }
        const after = (await q<{ notes: string | null; version: number }>('SELECT notes, version FROM public.contacts WHERE id = $1', [c.id]))[0]!;
        expect(after).toEqual({ notes: c.notes, version: c.version });
        const retry = await injectOn(second, sessions.get(S7.m1)!, 'PATCH', `/api/contacts/${c.id}`, { version: c.version, notes: 'after the lock' });
        expect(retry.statusCode, retry.body).toBe(200);
        expect(retry.json().notes).toBe('after the lock');
      });
    });

    describe('shared import rate limit (F-09)', () => {
      it('30 attempts per 10 minutes per user, counted across both instances, failed attempts included; the 31st is 429', async () => {
        const csv = (k: number) => `hr_name,company,phone\nS7 HR ${k},S7 Co,${5_800_000_000 + k}\n`;
        const s = sessions.get(S7.rl)!;
        const codes: number[] = [];
        codes.push((await injectOn(app, s, 'POST', '/api/contacts/import/preview', { csv: 'not,a,valid,header\n', fileName: 'bad.csv' })).statusCode);
        for (let k = 1; k < 30; k++) {
          codes.push((await injectOn(k % 2 === 0 ? app : second, s, 'POST', '/api/contacts/import/preview', { csv: csv(k), fileName: 's7.csv' })).statusCode);
        }
        expect(codes[0]).toBe(422);
        expect(codes.slice(1).every((c) => c === 200)).toBe(true);
        const over = await injectOn(second, s, 'POST', '/api/contacts/import/preview', { csv: csv(99), fileName: 's7.csv' });
        expect([over.statusCode, over.json().error.code, over.headers['retry-after']]).toEqual([429, 'rate_limited', '60']);
        expect((await injectOn(app, s, 'POST', '/api/contacts/import/preview', { csv: csv(98), fileName: 's7.csv' })).statusCode).toBe(429);
        expect((await q<{ n: number }>(`SELECT count(*)::int AS n FROM hrdb_auth.rate_limit_hits WHERE user_id = $1`, [S7.rl]))[0]!.n).toBe(30);
        // Another user is not affected.
        expect((await injectOn(second, sessions.get(S7.m2)!, 'POST', '/api/contacts/import/preview', { csv: csv(97), fileName: 's7.csv' })).statusCode).toBe(200);
        // The window slides: once the attempts are older than 10 minutes the user may import again.
        await q(`UPDATE hrdb_auth.rate_limit_hits SET hit_at = hit_at - interval '11 minutes' WHERE user_id = $1`, [S7.rl]);
        expect((await injectOn(app, s, 'POST', '/api/contacts/import/preview', { csv: csv(96), fileName: 's7.csv' })).statusCode).toBe(200);
      });
    });

    describe('ownership (restore, Q-51)', () => {
      it('a contact whose owner was deactivated is not restored to them; an admin names a new owner, in one recorded step', async () => {
        const c = (await call(S7.m2, 'POST', '/api/contacts', newContact())).json() as { id: string };
        expect((await call(ID.admin, 'POST', `/api/contacts/${c.id}/delete`, { version: await versionOf(c.id), reason: 'Stage 7 test deletion' })).statusCode).toBe(200);
        // Q-15: m2 still owns contacts (an earlier one, and this deleted one), so the backend refuses a plain
        // deactivation at every level (from 0013 the database does too). An inactive owner can then exist only
        // from before 0013 (its pre-check refuses that on apply) or by a superuser bypassing triggers
        // (documented): that is how the state is made here, as postgres, to show 0011's restore guard holds.
        const off = await call(ID.admin, 'PATCH', `/api/users/${S7.m2}`, { isActive: false });
        expect([off.statusCode, off.json().error?.code]).toEqual([409, 'owner_has_contacts']);
        const at0013 = (await q<{ v: boolean }>(`SELECT to_regprocedure('public.contacts_owned_counts(uuid)') IS NOT NULL AS v`))[0]!.v;
        await q('BEGIN');
        if (at0013) await q(`SET LOCAL session_replication_role = replica`);
        await q('UPDATE public.users SET is_active = false WHERE id = $1', [S7.m2]);
        await q('COMMIT');
        expect(await errCode(call(ID.admin, 'POST', `/api/contacts/${c.id}/restore`, {}))).toEqual([409, 'restore_owner_inactive']);
        expect(await errCode(call(ID.admin, 'POST', `/api/contacts/${c.id}/restore`, { ownerId: ID.admin }))).toEqual([422, 'invalid_owner']);
        expect(await errCode(call(S7.ed, 'POST', `/api/contacts/${c.id}/restore`, { ownerId: S7.m1 }))).toEqual([403, 'forbidden']);
        expect((await q<{ d: boolean }>('SELECT deleted_at IS NOT NULL AS d FROM public.contacts WHERE id = $1', [c.id]))[0]!.d).toBe(true);
        const ok = await call(ID.admin, 'POST', `/api/contacts/${c.id}/restore`, { ownerId: S7.m1 });
        expect(ok.statusCode, ok.body).toBe(200);
        expect(ok.json().ownerId).toBe(S7.m1);
        const audit = await q<{ actor: string; sid: string | null }>(
          `SELECT actor_id::text AS actor, session_id::text AS sid FROM public.audit_log WHERE action = 'contact.restored' AND entity_id = $1`, [c.id]);
        expect(audit).toEqual([{ actor: ID.admin, sid: await sessionIdOf(sessions.get(ID.admin)!) }]);
        expect((await q<{ n: number }>(`SELECT count(*)::int AS n FROM public.status_history WHERE contact_id = $1 AND changed_by = $2 AND note LIKE 'Reassigned%'`, [c.id, ID.admin]))[0]!.n).toBe(1);
      });

      it('Q-51: a user who owns contacts cannot be made an admin by replacement (409), nothing changes', async () => {
        const admins = async () => (await q<{ id: string }>(`SELECT id::text AS id FROM public.users WHERE role = 'admin' AND is_active ORDER BY id`)).map((r) => r.id);
        const before = await admins();
        // The other active admin: ID.admin2 was replaced earlier in this file (Q-18 race), so it is looked up.
        const otherAdmin = before.find((a) => a !== ID.admin)!;
        expect(before).toHaveLength(2);
        const res = await call(ID.admin, 'POST', '/api/admin-replacements', { outgoingAdminId: otherAdmin, replacementUserId: S7.m1 });
        expect([res.statusCode, res.json().error?.code]).toEqual([409, 'replacement_owns_contacts']);
        expect(await admins()).toEqual(before);
        expect((await q<{ role: string }>('SELECT role::text AS role FROM public.users WHERE id = $1', [S7.m1]))[0]!.role).toBe('member');
      });
    });

    it('a NUL character in a contact field is 422 invalid_value, not a 500 (F-13)', async () => {
      const res = await call(S7.m1, 'POST', '/api/contacts', newContact({ hrName: 'A\u0000B' }));
      expect([res.statusCode, res.json().error.code]).toEqual([422, 'invalid_value']);
    });
  });

  describe('requests without a valid session or CSRF token', () => {
    const routes: [Method, string][] = [
      ['GET', '/api/contacts'], ['POST', '/api/contacts'], ['GET', '/api/users'], ['POST', '/api/users'], ['GET', '/api/teams'],
      ['POST', '/api/teams'], ['GET', '/api/hr-pitch'], ['POST', '/api/hr-pitch'], ['GET', '/api/uploads'], ['POST', '/api/uploads'],
      ['GET', '/api/audit-log'], ['GET', '/api/contacts/deleted'], ['POST', '/api/contacts/export'], ['POST', '/api/contacts/transfers/preview'],
      ['POST', '/api/contacts/transfers'], ['GET', '/api/contacts/import/template'], ['POST', '/api/contacts/import/preview'], ['POST', '/api/contacts/import'],
      ['POST', `/api/contacts/${id('999')}/delete`], ['POST', `/api/contacts/${id('999')}/restore`],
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

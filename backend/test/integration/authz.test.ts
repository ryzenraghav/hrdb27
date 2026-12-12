/**
 * B4 against the live hrdb27 database as hrdb_app: REFUSALS ONLY. hrdb27 has no users, so every
 * identity here is unknown to the database; nothing can be created or changed, and every
 * transaction rolls back. (Row counts cannot be checked as hrdb_app without an identity: RLS hides
 * every row. The run is followed by a read-only fingerprint of hrdb27 as postgres instead.) The positive paths run on a throwaway database (test/e2e/authz.e2e).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { InactiveAccountError, loadActor } from '../../src/authz/actor.js';
import { translateDbError } from '../../src/db/pgErrors.js';
import { withUserTransaction } from '../../src/db/transaction.js';
import { integrationConfig } from '../helpers/config.js';
import { testVerifier } from '../helpers/googleTokens.js';
import { newUserId } from '../helpers/ids.js';

const ORIGIN = 'http://localhost:5173';
let app: App;

beforeAll(async () => {
  app = await buildApp({ config: integrationConfig(), googleVerifier: testVerifier() });
});
afterAll(async () => {
  await app.close();
});

describe('B4 data routes on hrdb27 (hrdb_app)', () => {
  it.each([
    ['GET', '/api/contacts'], ['POST', '/api/contacts'], ['PATCH', '/api/contacts/00000000-0000-4000-8000-000000000001'],
    ['POST', '/api/contacts/00000000-0000-4000-8000-000000000001/reassign'], ['GET', '/api/users'], ['POST', '/api/users'],
    ['GET', '/api/teams'], ['POST', '/api/teams'], ['GET', '/api/hr-pitch'], ['DELETE', '/api/hr-pitch/00000000-0000-4000-8000-000000000001'],
    ['GET', '/api/uploads'], ['POST', '/api/uploads'],
  ] as const)('%s %s without a session is 401, before validation', async (method, url) => {
    const res = await app.inject({ method, url, headers: { origin: ORIGIN }, ...(method === 'GET' || method === 'DELETE' ? {} : { payload: { anything: 1 } }) });
    expect(res.statusCode).toBe(401);
  });

  it('a forged session cookie is 401', async () => {
    const res = await app.inject({ url: '/api/contacts', headers: { cookie: `hrdb_session=${'A'.repeat(43)}` } });
    expect(res.statusCode).toBe(401);
  });
});

describe('actor loading and refusals in the real database (rolled back)', () => {
  it('an identity with no active users row has no role: 401 account_inactive', async () => {
    const userId = newUserId();
    await expect(withUserTransaction(app.db, userId, (tx) => loadActor(tx, userId), { readOnly: true })).rejects.toBeInstanceOf(InactiveAccountError);
  });

  it('the database\'s own refusal of an unknown user\'s write maps to 403 (rolled back)', async () => {
    const userId = newUserId();
    const err = await withUserTransaction(app.db, userId, (tx) =>
      tx.query(`INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ($1, 'Probe', 'Probe', '0000000000')`, [userId]),
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: '42501' });
    expect(translateDbError(err)).toMatchObject({ statusCode: 403, code: 'forbidden' });
  });

  it.each([
    ['users', `INSERT INTO public.users (email, name) VALUES ('probe@svce.ac.in', 'Probe')`],
    ['hr_pitch', `INSERT INTO public.hr_pitch (section_title, body) VALUES ('Probe', 'Probe')`],
    ['uploads', `INSERT INTO public.uploads (file_name, for_member_id) VALUES ('p.csv', gen_random_uuid())`],
  ])('an unknown user cannot write %s (403 after mapping)', async (_t, sql) => {
    const err = await withUserTransaction(app.db, newUserId(), (tx) => tx.query(sql, [])).catch((e: unknown) => e);
    expect(translateDbError(err)).toMatchObject({ statusCode: 403 });
  });

  it('an unknown user cannot create a team: the BEFORE trigger refuses first (422), before the RLS check', async () => {
    // validate_team_ed runs before the policy WITH CHECK; the ED is invisible to this identity, so
    // it reports "does not exist". Refused either way; nothing is written.
    const err = await withUserTransaction(app.db, newUserId(), (tx) =>
      tx.query(`INSERT INTO public.teams (name, ed_id) VALUES ('Probe', gen_random_uuid())`, []),
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'P0001' });
    expect(translateDbError(err)).toMatchObject({ statusCode: 422, code: 'invalid_team_ed' });
  });

});

/**
 * Migration state of hrdb27 (read-only, as hrdb_app; catalogs only). Each of 0005 and 0006 must be
 * exactly one reviewed version, wholly present or wholly absent, never partial or edited; and the
 * level must be the one this run expects:
 *   HRDB_EXPECTED_MIGRATION=0007  (0005, 0006 and 0007 applied: a throwaway copy; 0007 is NOT applied to hrdb27)
 *   HRDB_EXPECTED_MIGRATION=0006  (default: hrdb27's recorded state, both applied on 2026-12-11)
 *   HRDB_EXPECTED_MIGRATION=0005  (0005 applied, 0006 not)
 *   HRDB_EXPECTED_MIGRATION=0004  (neither applied: a copy from before 2026-12-11)
 * Pinned values: db/plans/20261211_apply_0005_0006.md section 4 (policy text is read under
 * search_path pg_catalog, pg_temp, as the migrations read it); 0007's were read from a throwaway
 * copy on 2026-12-12 (db/plans/20261212_initial_user_seed.md).
 */
const PINS = {
  guard0004: 'e71af3f5fde463a2b2ebe74716a2eb2b',
  guard0005: 'b16dbdb0f80cb8d5ffa29c259f47e72f',
  insert0004: 'ddb8d0681fdd9a2a0552a5c195a28ed3',
  insert0005: '7d6ca296602767bf833a69ea93209feb',
  comment0005: 'HRDB migration 0005: stamps created_by; members create only for themselves and never reassign; EDs assign only to active members of their own team; admins to any active member or ED.',
  revoke0006: 'da7e04292a3b8eb00dd1cc706b4ed5ba',
  comment0006: 'HRDB migration 0006: revokes every active session of a user whose is_active changes from true.',
  trigger0006: 'CREATE TRIGGER trg_users_revoke_sessions_on_deactivation AFTER UPDATE OF is_active ON public.users FOR EACH ROW WHEN (((old.is_active IS TRUE) AND (new.is_active IS NOT TRUE))) EXECUTE FUNCTION hrdb_auth.revoke_sessions_on_deactivation() [O]',
  admins0007: '3ef48e8b42d81d3626bd8fc3d3a97cb7',
  comment0007: 'HRDB migration 0007: at commit, users must be empty or have exactly two active admins.',
  triggers0007: '61eb8c8ac83f4d6d635d0d1f9ee3ea5a',
} as const;

interface StateRow {
  guard_src: string; guard_comment: string; insert_policy: string; revoke_src: string; revoke_comment: string; revoke_trigger: string;
  admins_src: string; admins_comment: string; admins_triggers: string;
}

async function readMigrationState(): Promise<StateRow> {
  const client = await app.db.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL search_path = pg_catalog, pg_temp');
    const { rows } = await client.query<StateRow>(`
      SELECT (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.contacts_write_guard()'::regprocedure) AS guard_src,
             coalesce(obj_description('public.contacts_write_guard()'::regprocedure, 'pg_proc'), '') AS guard_comment,
             (SELECT md5(with_check) FROM pg_policies WHERE schemaname = 'public' AND policyname = 'contacts_insert_policy') AS insert_policy,
             coalesce((SELECT md5(p.prosrc) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                        WHERE n.nspname = 'hrdb_auth' AND p.proname = 'revoke_sessions_on_deactivation'), '') AS revoke_src,
             coalesce((SELECT obj_description(p.oid, 'pg_proc') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                        WHERE n.nspname = 'hrdb_auth' AND p.proname = 'revoke_sessions_on_deactivation'), '') AS revoke_comment,
             coalesce((SELECT pg_get_triggerdef(oid) || ' [' || tgenabled::text || ']' FROM pg_trigger
                        WHERE tgname = 'trg_users_revoke_sessions_on_deactivation'), '') AS revoke_trigger,
             coalesce((SELECT md5(prosrc) FROM pg_proc WHERE oid = to_regprocedure('public.enforce_two_active_admins()')), '') AS admins_src,
             coalesce(obj_description(to_regprocedure('public.enforce_two_active_admins()'), 'pg_proc'), '') AS admins_comment,
             coalesce((SELECT md5(string_agg(pg_get_triggerdef(oid) || ' [' || tgenabled::text || ']', E'\n' ORDER BY tgname))
                         FROM pg_trigger WHERE tgname LIKE 'trg_users_two_active_admins%'), '') AS admins_triggers`);
    return rows[0]!;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/** '0004' | '0005' for the contact rules, or a description of what is wrong. */
function contactRulesVersion(s: StateRow): string {
  if (s.guard_src === PINS.guard0004 && s.guard_comment === '' && s.insert_policy === PINS.insert0004) return '0004';
  if (s.guard_src === PINS.guard0005 && s.guard_comment === PINS.comment0005 && s.insert_policy === PINS.insert0005) return '0005';
  return `not a reviewed version (guard ${s.guard_src}, marker "${s.guard_comment.slice(0, 22)}", insert policy ${s.insert_policy})`;
}

/** 'absent' | '0006' for session revocation, or a description of what is wrong. */
function sessionRevocationVersion(s: StateRow): string {
  if (s.revoke_src === '' && s.revoke_comment === '' && s.revoke_trigger === '') return 'absent';
  if (s.revoke_src === PINS.revoke0006 && s.revoke_comment === PINS.comment0006 && s.revoke_trigger === PINS.trigger0006) return '0006';
  return `partial or not the reviewed version (function ${s.revoke_src || 'missing'}, trigger ${s.revoke_trigger ? 'present' : 'missing'})`;
}

/** 'absent' | '0007' for the two-active-admins rule, or a description of what is wrong. */
function adminRuleVersion(s: StateRow): string {
  if (s.admins_src === '' && s.admins_comment === '' && s.admins_triggers === '') return 'absent';
  if (s.admins_src === PINS.admins0007 && s.admins_comment === PINS.comment0007 && s.admins_triggers === PINS.triggers0007) return '0007';
  return `partial or not the reviewed version (function ${s.admins_src || 'missing'}, triggers ${s.admins_triggers || 'missing'})`;
}

describe('hrdb27 migration state (read-only)', () => {
  const expected = process.env.HRDB_EXPECTED_MIGRATION || '0006'; // unset or empty: hrdb27's recorded state
  const want = {
    '0004': ['0004', 'absent', 'absent'], '0005': ['0005', 'absent', 'absent'],
    '0006': ['0005', '0006', 'absent'], '0007': ['0005', '0006', '0007'],
  }[expected];

  it('HRDB_EXPECTED_MIGRATION is 0004, 0005, 0006 or 0007', () => {
    expect(want, `HRDB_EXPECTED_MIGRATION=${expected}`).toBeDefined();
  });

  it(`contact ownership rules are exactly the reviewed ${want?.[0] ?? '?'} version (migration 0005 ${expected === '0004' ? 'not applied' : 'applied'})`, async () => {
    expect(contactRulesVersion(await readMigrationState())).toBe(want?.[0]);
  });

  it(`session revocation on deactivation is ${want?.[1] === '0006' ? 'exactly the reviewed 0006 version' : 'wholly absent (0006 not applied)'}`, async () => {
    expect(sessionRevocationVersion(await readMigrationState())).toBe(want?.[1]);
  });

  it(`the two-active-admins rule is ${want?.[2] === '0007' ? 'exactly the reviewed 0007 version' : 'wholly absent (0007 not applied)'}`, async () => {
    expect(adminRuleVersion(await readMigrationState())).toBe(want?.[2]);
  });
});

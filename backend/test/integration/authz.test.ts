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
import { SessionNotVerifiedError, withUserTransaction } from '../../src/db/transaction.js';
import { generateSessionToken, hashSessionToken } from '../../src/auth/sessionToken.js';
import { integrationConfig } from '../helpers/config.js';
import { testVerifier } from '../helpers/googleTokens.js';
import { newUserId } from '../helpers/ids.js';
import { hasVerifiedIdentity } from '../helpers/migration.js';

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
  it('an identity with no active users row has no role: 401 account_inactive (from 0011 a hand-set identity is refused outright)', async () => {
    const userId = newUserId();
    // Probe first: the attempt's promise must not exist (and reject) before something awaits it.
    const verified = await hasVerifiedIdentity(app.db);
    const attempt = withUserTransaction(app.db, userId, (tx) => loadActor(tx, userId), { readOnly: true });
    if (!verified) {
      await expect(attempt).rejects.toBeInstanceOf(InactiveAccountError);
      return;
    }
    // 0011: without a session the database gives the transaction no identity at all, so no actor
    // is ever loaded, not even a role-less one; the request fails before any data is read.
    await expect(attempt).rejects.toThrow('Transaction identity does not match the authenticated user');
    // A session token the database does not know: 401 before the callback runs.
    let ran = false;
    await expect(
      withUserTransaction(app.db, userId, async () => { ran = true; }, { readOnly: true, tokenHash: hashSessionToken(generateSessionToken()) }),
    ).rejects.toBeInstanceOf(SessionNotVerifiedError);
    expect(ran).toBe(false);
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
 *   HRDB_EXPECTED_MIGRATION=0011  (0005-0011 applied: a throwaway copy; 0007-0011 are NOT applied to hrdb27)
 *   HRDB_EXPECTED_MIGRATION=0010  (0005-0010 applied: a throwaway copy; 0007-0010 are NOT applied to hrdb27)
 *   HRDB_EXPECTED_MIGRATION=0009  (0005-0009 applied: a throwaway copy; 0007-0009 are NOT applied to hrdb27)
 *   HRDB_EXPECTED_MIGRATION=0008  (0005-0008 applied: a throwaway copy; 0007 and 0008 are NOT applied to hrdb27)
 *   HRDB_EXPECTED_MIGRATION=0007  (0005, 0006 and 0007 applied: a throwaway copy; 0007 is NOT applied to hrdb27)
 *   HRDB_EXPECTED_MIGRATION=0006  (default: hrdb27's recorded state, both applied on 2026-12-11)
 *   HRDB_EXPECTED_MIGRATION=0005  (0005 applied, 0006 not)
 *   HRDB_EXPECTED_MIGRATION=0004  (neither applied: a copy from before 2026-12-11)
 * Pinned values: db/plans/20261211_apply_0005_0006.md section 4 (policy text is read under
 * search_path pg_catalog, pg_temp, as the migrations read it); 0007's were read from a throwaway
 * copy on 2026-12-12 (db/plans/20261212_initial_user_seed.md); 0008's from a throwaway copy on
 * 2026-12-13 (db/plans/20261213_stage3_backend_correctness.md); 0009's from a throwaway copy on
 * 2026-12-13 (db/plans/20261213_stage4_missing_features.md); 0010's from a throwaway copy on
 * 2026-12-13 (db/plans/20261213_stage6_critical_fixes.md); 0011's from throwaway copies built from the
 * checksum-verified migration files on 2026-12-13 (db/plans/20261213_phase2_qa_report.md). 0011 deliberately
 * rewrites parts of 0005 and 0009 (the contact insert policy and the 0009 policies are wrapped in
 * scalar sub-selects; audit_log_stamp records the session; contact_restore gains a two-argument form):
 * at 0011 those components must match the 0011 pins ('0005+0011', '0009+0011'), not the originals.
 *
 * NOTE: from Stage 3 the backend itself needs 0008 (it reads contacts.version), so the contact
 * routes only work against a database at level 0008. From Stage 4 the deletion, restore, audit
 * and import routes also need 0009; the rest of the API still works at 0008. From Stage 6 a
 * handover and an import commit also need 0010.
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
  blacklist0008: '821b1a4ac87e4882f0b023292fdccffa',
  bump0008: 'cfdb37a704c09d8c785c0c541c1ae176',
  blacklistComment0008: 'HRDB migration 0008: only an active admin may insert a Blacklisted contact or change a status to or from Blacklisted (Q-3).',
  bumpComment0008: 'HRDB migration 0008: every update of a contact increments contacts.version (optimistic concurrency).',
  triggers0008: '85544c6361742d84fdb7e76f9a39173c',
  checks0008: "contacts_phone_canonical:CHECK (((phone)::text ~ '^[1-9][0-9]{9}$'::text)):true | contacts_version_positive:CHECK ((version >= 1)):true",
  version0008: 'integer notnull=true default=1',
  functions0009: 'audit_admin_change=7e5eb4c16c90c6dd51e77809e793f4f0,audit_contact_deletion=ff80973dd8938507679876efdfdabb4a,audit_log_append_only=278e80f9ed335ceb98fe07567bfa5d96,audit_log_stamp=1fd4d9069946c675162989e23e9d8d1b,contact_restore=e04ce188952292881f8da4bc3094c6e7,contact_soft_delete=bd77320abe9376dcb46358f09398f808,contacts_deleted_list=3c4bb503349d98d849cde3ff0f8a0c26',
  triggers0009: 'ddc1fe6de648f2f22fba8cb61863320c',
  policies0009: '40ec4eda465e3cd96386ba000202f7bf',
  checks0009: '3ae4cbb551e601ddf93641806b389faf',
  indexes0009: '6bb7ad993c1f7810d911296af9c1b885',
  functions0010: 'contacts_handover_deleted=911d19c83a6ebccfebbee7ca3513f460:true:search_path=pg_catalog, pg_temp,contacts_owner_active_guard=e4dcadeb03af7b885b114e961c3173cf:true:search_path=pg_catalog, pg_temp,users_admin_actor_guard=4cdf757a7b7744ceda3ed181da999348:true:search_path=pg_catalog, pg_temp',
  triggers0010: 'edbd0206b4830f9f5e96af269cb6574f',
  checks0010: 'fdec8a64f63646d1b3a03629af54ebc8',
  column0010: 'text notnull=false',
  insert0005at0011: 'b4e7ddbab12a4141025142c56f8eda09',
  functions0009at0011: 'audit_admin_change=7e5eb4c16c90c6dd51e77809e793f4f0,audit_contact_deletion=ff80973dd8938507679876efdfdabb4a,audit_log_append_only=278e80f9ed335ceb98fe07567bfa5d96,audit_log_stamp=34050129e45388022e0fcb4d98643ad6,contact_restore=e04ce188952292881f8da4bc3094c6e7,contact_restore=04bca273d52a3072a945e31f8e9b4eca,contact_soft_delete=bd77320abe9376dcb46358f09398f808,contacts_deleted_list=3c4bb503349d98d849cde3ff0f8a0c26',
  policies0009at0011: 'ad6f4bc873d0d46386a3bcc2208021da',
  functions0011: '742492215a7f386c4e5eede028384291',
  grants0011: 'app:login_google=false,app:record_sign_in_denied=false,app:begin_request=true,login:login_google=true,login:record_sign_in_denied=true,login:begin_request=false',
  // The three hr_pitch write policies (M-1): as 0004 created them, as 0011 left them (EDs and admins),
  // and Admin-only from 0012.
  pitch0004: 'df860cd26acd6259a046faa610d33601',
  pitch0011: 'a7e258907caa733fe8e52c08941ab09a',
  pitch0012: 'e7a126ff7fc5987e95c514b1660a4d17',
  // Q-15: deactivation requires handover.
  functions0013: 'contacts_owned_counts=2c5f01926c8742d75784d863973d3d1b:true:search_path=pg_catalog, pg_temp,users_deactivate_owns_no_contacts=14d555859d5c8fce98b5ae52bc617525:true:search_path=pg_catalog, pg_temp',
  trigger0013: 'CREATE TRIGGER trg_users_deactivate_owns_no_contacts BEFORE UPDATE OF is_active ON public.users FOR EACH ROW WHEN ((old.is_active AND (NOT new.is_active))) EXECUTE FUNCTION public.users_deactivate_owns_no_contacts() [O]',
  grants0013: 'app:counts=true,login:counts=false,public:counts=false,app:trigger_fn=false',
} as const;

interface StateRow {
  guard_src: string; guard_comment: string; insert_policy: string; revoke_src: string; revoke_comment: string; revoke_trigger: string;
  admins_src: string; admins_comment: string; admins_triggers: string;
  c8_blacklist: string; c8_bump: string; c8_blacklist_comment: string; c8_bump_comment: string; c8_triggers: string;
  c8_checks: string; c8_version: string;
  c9_functions: string; c9_triggers: string; c9_policies: string; c9_checks: string; c9_indexes: string; c9_table: boolean;
  c10_functions: string; c10_triggers: string; c10_checks: string; c10_column: string;
  c11_new: number; c11_functions: string; c11_grants: string;
  c12_pitch: string; c13_functions: string; c13_trigger: string; c13_grants: string;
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
                         FROM pg_trigger WHERE tgname LIKE 'trg_users_two_active_admins%'), '') AS admins_triggers,
             coalesce((SELECT md5(prosrc) FROM pg_proc WHERE oid = to_regprocedure('public.contacts_blacklist_guard()')), '') AS c8_blacklist,
             coalesce((SELECT md5(prosrc) FROM pg_proc WHERE oid = to_regprocedure('public.contacts_bump_version()')), '') AS c8_bump,
             coalesce(obj_description(to_regprocedure('public.contacts_blacklist_guard()'), 'pg_proc'), '') AS c8_blacklist_comment,
             coalesce(obj_description(to_regprocedure('public.contacts_bump_version()'), 'pg_proc'), '') AS c8_bump_comment,
             coalesce((SELECT md5(string_agg(pg_get_triggerdef(oid) || ' [' || tgenabled::text || ']', E'\n' ORDER BY tgname))
                         FROM pg_trigger WHERE tgname IN ('trg_contacts_blacklist_guard', 'trg_contacts_version')), '') AS c8_triggers,
             coalesce((SELECT string_agg(conname || ':' || pg_get_constraintdef(oid) || ':' || convalidated, ' | ' ORDER BY conname)
                         FROM pg_constraint WHERE conname IN ('contacts_phone_canonical', 'contacts_version_positive')), '') AS c8_checks,
             coalesce((SELECT format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull || ' default=' || pg_get_expr(d.adbin, d.adrelid)
                         FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                        WHERE a.attrelid = 'public.contacts'::regclass AND a.attname = 'version' AND NOT a.attisdropped), '') AS c8_version,
             coalesce((SELECT string_agg(proname || '=' || md5(prosrc), ',' ORDER BY proname) FROM pg_proc
                        WHERE pronamespace = 'public'::regnamespace AND proname IN ('audit_log_stamp', 'audit_log_append_only',
                          'audit_admin_change', 'audit_contact_deletion', 'contact_soft_delete', 'contact_restore', 'contacts_deleted_list')), '') AS c9_functions,
             coalesce((SELECT md5(string_agg(pg_get_triggerdef(oid) || ' [' || tgenabled::text || ']', E'\n' ORDER BY tgname)) FROM pg_trigger
                        WHERE tgname IN ('trg_audit_log_stamp', 'trg_audit_log_append_only', 'trg_audit_log_no_truncate', 'trg_users_audit',
                          'trg_teams_audit', 'trg_hr_pitch_audit', 'trg_contacts_deletion_audit')), '') AS c9_triggers,
             coalesce((SELECT md5(string_agg(policyname || '|' || cmd || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' ORDER BY policyname))
                         FROM pg_policies WHERE policyname IN ('contacts_select_policy', 'contacts_update_policy', 'uploads_insert_policy',
                           'audit_log_select_policy', 'audit_log_insert_policy')), '') AS c9_policies,
             coalesce((SELECT md5(string_agg(conname || ':' || pg_get_constraintdef(oid), E'\n' ORDER BY conname)) FROM pg_constraint
                        WHERE conname IN ('audit_log_attribution', 'audit_log_system_actor_text', 'audit_log_action_format', 'audit_log_entity_type',
                          'audit_log_json_objects', 'audit_log_size', 'contacts_deletion_reason', 'contacts_deleted_by_fk', 'uploads_import_key_key')), '') AS c9_checks,
             coalesce((SELECT md5(string_agg(indexdef, E'\n' ORDER BY indexname)) FROM pg_indexes WHERE schemaname = 'public'
                        AND indexname IN ('contacts_unique_phone', 'contacts_unique_email', 'audit_log_occurred_idx', 'audit_log_entity_idx',
                          'audit_log_actor_idx', 'audit_log_pkey', 'uploads_import_key_key')), '') AS c9_indexes,
             to_regclass('public.audit_log') IS NOT NULL AS c9_table,
             coalesce((SELECT string_agg(proname || '=' || md5(prosrc) || ':' || prosecdef || ':' || array_to_string(proconfig, ';'), ',' ORDER BY proname)
                         FROM pg_proc WHERE pronamespace = 'public'::regnamespace
                          AND proname IN ('users_admin_actor_guard', 'contacts_owner_active_guard', 'contacts_handover_deleted')), '') AS c10_functions,
             coalesce((SELECT md5(string_agg(pg_get_triggerdef(oid) || ' [' || tgenabled::text || ']', E'\n' ORDER BY tgname)) FROM pg_trigger
                        WHERE tgname IN ('trg_users_admin_actor_ins', 'trg_users_admin_actor_upd', 'trg_contacts_owner_active')), '') AS c10_triggers,
             coalesce((SELECT md5(string_agg(conname || ':' || pg_get_constraintdef(oid) || ':' || convalidated, E'\n' ORDER BY conname)) FROM pg_constraint
                        WHERE conname IN ('uploads_import_fingerprint_format', 'uploads_import_fingerprint_needs_key',
                          'uploads_import_fingerprint_required')), '') AS c10_checks,
             coalesce((SELECT format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull FROM pg_attribute a
                        WHERE a.attrelid = 'public.uploads'::regclass AND a.attname = 'import_fingerprint' AND NOT a.attisdropped), '') AS c10_column,
             (SELECT count(*)::int FROM unnest(ARRAY[to_regprocedure('hrdb_auth.identity_mac(uuid,uuid)'), to_regprocedure('hrdb_auth.begin_request(bytea)'),
                to_regprocedure('public.current_app_session_id()'), to_regprocedure('hrdb_auth.record_sign_in_denied(text,text)'),
                to_regprocedure('public.users_admin_owns_no_contacts()'), to_regprocedure('public.contacts_owner_eligible_guard()'),
                to_regprocedure('public.contacts_restore_owner_guard()'), to_regprocedure('public.contact_restore(uuid,uuid)'),
                to_regprocedure('public.take_rate_limit(text,integer,integer)')]) AS f WHERE f IS NOT NULL) AS c11_new,
             coalesce((SELECT md5(string_agg(p.oid::regprocedure::text || '=' || md5(p.prosrc) || ':' || p.prosecdef || ':' || coalesce(array_to_string(p.proconfig, ';'), ''),
                                             E'\n' ORDER BY p.oid::regprocedure::text))
                         FROM pg_proc p WHERE p.oid = ANY (ARRAY[to_regprocedure('hrdb_auth.identity_mac(uuid,uuid)'), to_regprocedure('hrdb_auth.begin_request(bytea)'),
                           to_regprocedure('public.current_app_user_id()'), to_regprocedure('public.current_app_session_id()'),
                           to_regprocedure('public.audit_log_stamp()'), to_regprocedure('hrdb_auth.record_sign_in_denied(text,text)'),
                           to_regprocedure('public.enforce_team_membership_rules()'), to_regprocedure('public.validate_team_ed()'),
                           to_regprocedure('public.users_admin_owns_no_contacts()'), to_regprocedure('public.contacts_owner_eligible_guard()'),
                           to_regprocedure('public.contacts_restore_owner_guard()'), to_regprocedure('public.contact_restore(uuid,uuid)'),
                           to_regprocedure('public.take_rate_limit(text,integer,integer)')]::oid[])), '') AS c11_functions,
             CASE WHEN to_regrole('hrdb_login') IS NOT NULL AND to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL THEN
               'app:login_google=' || has_function_privilege('hrdb_app', to_regprocedure('hrdb_auth.login_google(text,text,bytea,interval,interval,text,inet)'), 'EXECUTE')
               || ',app:record_sign_in_denied=' || has_function_privilege('hrdb_app', to_regprocedure('hrdb_auth.record_sign_in_denied(text,text)'), 'EXECUTE')
               || ',app:begin_request=' || has_function_privilege('hrdb_app', to_regprocedure('hrdb_auth.begin_request(bytea)'), 'EXECUTE')
               || ',login:login_google=' || has_function_privilege('hrdb_login', to_regprocedure('hrdb_auth.login_google(text,text,bytea,interval,interval,text,inet)'), 'EXECUTE')
               || ',login:record_sign_in_denied=' || has_function_privilege('hrdb_login', to_regprocedure('hrdb_auth.record_sign_in_denied(text,text)'), 'EXECUTE')
               || ',login:begin_request=' || has_function_privilege('hrdb_login', to_regprocedure('hrdb_auth.begin_request(bytea)'), 'EXECUTE')
             ELSE '' END AS c11_grants,
             coalesce((SELECT md5(string_agg(policyname || '|' || cmd || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' ORDER BY policyname))
                         FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hr_pitch'
                          AND policyname IN ('hr_pitch_insert_policy', 'hr_pitch_update_policy', 'hr_pitch_delete_policy')), '') AS c12_pitch,
             coalesce((SELECT string_agg(proname || '=' || md5(prosrc) || ':' || prosecdef || ':' || array_to_string(proconfig, ';'), ',' ORDER BY proname)
                         FROM pg_proc WHERE pronamespace = 'public'::regnamespace
                          AND proname IN ('users_deactivate_owns_no_contacts', 'contacts_owned_counts')), '') AS c13_functions,
             coalesce((SELECT pg_get_triggerdef(oid) || ' [' || tgenabled::text || ']' FROM pg_trigger
                        WHERE tgname = 'trg_users_deactivate_owns_no_contacts'), '') AS c13_trigger,
             CASE WHEN to_regprocedure('public.contacts_owned_counts(uuid)') IS NOT NULL AND to_regrole('hrdb_login') IS NOT NULL THEN
               'app:counts=' || has_function_privilege('hrdb_app', to_regprocedure('public.contacts_owned_counts(uuid)'), 'EXECUTE')
               || ',login:counts=' || has_function_privilege('hrdb_login', to_regprocedure('public.contacts_owned_counts(uuid)'), 'EXECUTE')
               || ',public:counts=' || EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = to_regprocedure('public.contacts_owned_counts(uuid)') AND a.grantee = 0)
               || ',app:trigger_fn=' || has_function_privilege('hrdb_app', to_regprocedure('public.users_deactivate_owns_no_contacts()'), 'EXECUTE')
             ELSE '' END AS c13_grants`);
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
  if (s.guard_src === PINS.guard0005 && s.guard_comment === PINS.comment0005 && s.insert_policy === PINS.insert0005at0011) return '0005+0011';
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

/** 'absent' | '0008' for contact integrity (canonical phones, admin-only Blacklisted, versions). */
function contactIntegrityVersion(s: StateRow): string {
  const parts = [s.c8_blacklist, s.c8_bump, s.c8_blacklist_comment, s.c8_bump_comment, s.c8_triggers, s.c8_checks, s.c8_version];
  if (parts.every((p) => p === '')) return 'absent';
  if (s.c8_blacklist === PINS.blacklist0008 && s.c8_bump === PINS.bump0008 && s.c8_blacklist_comment === PINS.blacklistComment0008
      && s.c8_bump_comment === PINS.bumpComment0008 && s.c8_triggers === PINS.triggers0008 && s.c8_checks === PINS.checks0008
      && s.c8_version === PINS.version0008) return '0008';
  return `partial or not the reviewed version (guard ${s.c8_blacklist || 'missing'}, version column ${s.c8_version || 'missing'}, checks ${s.c8_checks || 'missing'})`;
}

/** 'absent' | '0009' for the audit log, soft deletion and import records, or what is wrong. */
function auditLifecycleVersion(s: StateRow): string {
  if (!s.c9_table && s.c9_functions === '' && s.c9_triggers === '' && s.c9_checks === '') return 'absent';
  if (s.c9_table && s.c9_functions === PINS.functions0009 && s.c9_triggers === PINS.triggers0009 && s.c9_policies === PINS.policies0009
      && s.c9_checks === PINS.checks0009 && s.c9_indexes === PINS.indexes0009) return '0009';
  if (s.c9_table && s.c9_functions === PINS.functions0009at0011 && s.c9_triggers === PINS.triggers0009 && s.c9_policies === PINS.policies0009at0011
      && s.c9_checks === PINS.checks0009 && s.c9_indexes === PINS.indexes0009) return '0009+0011';
  return `partial or not the reviewed version (functions ${s.c9_functions ? 'differ' : 'missing'}, triggers ${s.c9_triggers || 'missing'}, policies ${s.c9_policies}, checks ${s.c9_checks || 'missing'}, indexes ${s.c9_indexes})`;
}

/** 'absent' | '0010' for the concurrency and ownership guards and import fingerprints, or what is wrong. */
function concurrencyGuardsVersion(s: StateRow): string {
  if (s.c10_functions === '' && s.c10_triggers === '' && s.c10_checks === '' && s.c10_column === '') return 'absent';
  if (s.c10_functions === PINS.functions0010 && s.c10_triggers === PINS.triggers0010 && s.c10_checks === PINS.checks0010
      && s.c10_column === PINS.column0010) return '0010';
  return `partial or not the reviewed version (functions ${s.c10_functions ? 'differ' : 'missing'}, triggers ${s.c10_triggers || 'missing'}, checks ${s.c10_checks || 'missing'}, column ${s.c10_column || 'missing'})`;
}

/** 'absent' | '0011' for verified identity, trigger search paths, ownership integrity and the shared rate limit. */
function verifiedIdentityVersion(s: StateRow): string {
  if (s.c11_new === 0 && s.c11_grants === '') return 'absent';
  if (s.c11_new === 9 && s.c11_functions === PINS.functions0011 && s.c11_grants === PINS.grants0011) return '0011';
  return `partial or not the reviewed version (${s.c11_new} of 9 new functions, functions ${s.c11_functions}, grants ${s.c11_grants || 'missing'})`;
}

/** 'ed+admin' (0004 to 0011) | '0012' (Admin-only) for the hr_pitch write policies, or what is wrong. */
function pitchWriteVersion(s: StateRow): string {
  if (s.c12_pitch === PINS.pitch0004 || s.c12_pitch === PINS.pitch0011) return 'ed+admin';
  if (s.c12_pitch === PINS.pitch0012) return '0012';
  return `not a reviewed version (hr_pitch write policies ${s.c12_pitch || 'missing'})`;
}

/** 'absent' | '0013' for Q-15 (deactivation requires handover), or what is wrong. */
function deactivationRuleVersion(s: StateRow): string {
  if (s.c13_functions === '' && s.c13_trigger === '' && s.c13_grants === '') return 'absent';
  if (s.c13_functions === PINS.functions0013 && s.c13_trigger === PINS.trigger0013 && s.c13_grants === PINS.grants0013) return '0013';
  return `partial or not the reviewed version (functions ${s.c13_functions || 'missing'}, trigger ${s.c13_trigger || 'missing'}, grants ${s.c13_grants || 'missing'})`;
}

describe('hrdb27 migration state (read-only)', () => {
  const expected = process.env.HRDB_EXPECTED_MIGRATION || '0006'; // unset or empty: hrdb27's recorded state
  const E = ['ed+admin', 'absent'];
  const want = {
    '0004': ['0004', 'absent', 'absent', 'absent', 'absent', 'absent', 'absent', ...E], '0005': ['0005', 'absent', 'absent', 'absent', 'absent', 'absent', 'absent', ...E],
    '0006': ['0005', '0006', 'absent', 'absent', 'absent', 'absent', 'absent', ...E], '0007': ['0005', '0006', '0007', 'absent', 'absent', 'absent', 'absent', ...E],
    '0008': ['0005', '0006', '0007', '0008', 'absent', 'absent', 'absent', ...E], '0009': ['0005', '0006', '0007', '0008', '0009', 'absent', 'absent', ...E],
    '0010': ['0005', '0006', '0007', '0008', '0009', '0010', 'absent', ...E],
    '0011': ['0005+0011', '0006', '0007', '0008', '0009+0011', '0010', '0011', ...E],
    '0012': ['0005+0011', '0006', '0007', '0008', '0009+0011', '0010', '0011', '0012', 'absent'],
    '0013': ['0005+0011', '0006', '0007', '0008', '0009+0011', '0010', '0011', '0012', '0013'],
  }[expected];

  it('HRDB_EXPECTED_MIGRATION is 0004, 0005, 0006, 0007, 0008, 0009, 0010, 0011, 0012 or 0013', () => {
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

  it(`contact integrity is ${want?.[3] === '0008' ? 'exactly the reviewed 0008 version' : 'wholly absent (0008 not applied)'}`, async () => {
    expect(contactIntegrityVersion(await readMigrationState())).toBe(want?.[3]);
  });

  it(`the audit log and contact lifecycle are ${want?.[4]?.startsWith('0009') ? `exactly the reviewed ${want[4]} version` : 'wholly absent (0009 not applied)'}`, async () => {
    expect(auditLifecycleVersion(await readMigrationState())).toBe(want?.[4]);
  });

  it(`the concurrency and ownership guards are ${want?.[5] === '0010' ? 'exactly the reviewed 0010 version' : 'wholly absent (0010 not applied)'}`, async () => {
    expect(concurrencyGuardsVersion(await readMigrationState())).toBe(want?.[5]);
  });

  it(`verified identity and ownership integrity are ${want?.[6] === '0011' ? 'exactly the reviewed 0011 version (hrdb_app cannot sign anyone in)' : 'wholly absent (0011 not applied)'}`, async () => {
    expect(verifiedIdentityVersion(await readMigrationState())).toBe(want?.[6]);
  });

  it(`HR pitch writes are ${want?.[7] === '0012' ? 'Admin-only (the reviewed 0012 policies)' : 'allowed to EDs and admins in the database (0012 not applied)'}`, async () => {
    expect(pitchWriteVersion(await readMigrationState())).toBe(want?.[7]);
  });

  it(`deactivation requires handover (Q-15) is ${want?.[8] === '0013' ? 'exactly the reviewed 0013 version' : 'wholly absent (0013 not applied)'}`, async () => {
    expect(deactivationRuleVersion(await readMigrationState())).toBe(want?.[8]);
  });
});

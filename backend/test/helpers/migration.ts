/**
 * Phase 2 (2026-12-13): the integration suite runs at every migration level from 0004 to 0011.
 * From 0011 (verified identity) a hand-set app.user_id gives NO identity: current_app_user_id()
 * returns a user only for a transaction stamped by hrdb_auth.begin_request(<session token hash>)
 * (or a superuser session). Tests written before 0011 relied on the hand-set identity; they now
 * assert the level's own rule, never a weaker one: before 0011 the setting IS the identity, from
 * 0011 it is not, and the database fails closed.
 *
 * The probe reads the catalog only; it is the same one the backend uses (db/transaction.ts).
 */
import { VERIFIED_IDENTITY_PROBE_SQL } from '../../src/db/transaction.js';

interface Queryable {
  query<R extends Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

/** true when migration 0011 (hrdb_auth.begin_request) is applied to the database behind `db`. */
export async function hasVerifiedIdentity(db: Queryable): Promise<boolean> {
  const { rows } = await db.query<{ verified: boolean }>(VERIFIED_IDENTITY_PROBE_SQL);
  return rows[0]?.verified === true;
}

/**
 * What current_app_user_id() must return inside a transaction whose identity was set by hand to
 * `user`: the user before 0011, NULL (no identity) from 0011.
 */
export function expectedHelperIdentity(verified: boolean, user: string): string | null {
  return verified ? null : user;
}

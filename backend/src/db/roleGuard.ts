import type { PoolClient } from 'pg';
import type { DbPool } from './pool.js';

/**
 * Safety check on the database session the pool hands out. The backend relies on row-level
 * security as a second layer, which only works if the session role is restricted. The server
 * refuses to start (and readiness reports down) when any rule fails.
 */
export interface RoleFacts {
  currentUser: string;
  sessionUser: string;
  isSuperuser: boolean;
  bypassRls: boolean;
  rowSecurity: string;
  identitySet: boolean;
}

export type RoleProblem =
  | 'unexpected_role'
  | 'superuser'
  | 'bypass_rls'
  | 'row_security_off'
  | 'identity_already_set';

export function evaluateRole(facts: RoleFacts, expectedRole: string): RoleProblem[] {
  const problems: RoleProblem[] = [];
  if (facts.currentUser !== expectedRole || facts.sessionUser !== expectedRole) problems.push('unexpected_role');
  if (facts.isSuperuser) problems.push('superuser');
  if (facts.bypassRls) problems.push('bypass_rls');
  if (facts.rowSecurity !== 'on') problems.push('row_security_off');
  // A pooled session must never carry an identity outside a transaction (see B2).
  if (facts.identitySet) problems.push('identity_already_set');
  return problems;
}

const ROLE_FACTS_SQL = `
  SELECT current_user                                            AS cur_user,
         session_user                                            AS sess_user,
         r.rolsuper                                              AS is_superuser,
         r.rolbypassrls                                          AS bypass_rls,
         current_setting('row_security')                         AS row_security,
         coalesce(current_setting('app.user_id', true), '') <> '' AS identity_set
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = current_user`;

interface RoleFactsRow {
  cur_user: string;
  sess_user: string;
  is_superuser: boolean;
  bypass_rls: boolean;
  row_security: string;
  identity_set: boolean;
}

export async function readRoleFacts(client: Pick<PoolClient, 'query'>): Promise<RoleFacts> {
  const { rows } = await client.query<RoleFactsRow>(ROLE_FACTS_SQL);
  const row = rows[0];
  if (row === undefined) throw new Error('role lookup returned no row');
  return {
    currentUser: row.cur_user,
    sessionUser: row.sess_user,
    isSuperuser: row.is_superuser,
    bypassRls: row.bypass_rls,
    rowSecurity: row.row_security,
    identitySet: row.identity_set,
  };
}

export class UnsafeDatabaseRoleError extends Error {
  readonly problems: RoleProblem[];
  constructor(problems: RoleProblem[]) {
    super(`Database session failed the role safety check: ${problems.join(', ')}`);
    this.name = 'UnsafeDatabaseRoleError';
    this.problems = problems;
  }
}

/** Throws unless a fresh pooled session is the expected, restricted role. */
export async function assertSafeRole(pool: DbPool, expectedRole: string): Promise<RoleFacts> {
  const client = await pool.connect();
  try {
    const facts = await readRoleFacts(client);
    const problems = evaluateRole(facts, expectedRole);
    if (problems.length > 0) throw new UnsafeDatabaseRoleError(problems);
    return facts;
  } finally {
    client.release();
  }
}

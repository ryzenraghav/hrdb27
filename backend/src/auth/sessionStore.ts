import type { DbPool } from '../db/pool.js';
import type { TxClient } from '../db/transaction.js';

import { HttpError } from '../lib/httpErrors.js';

/**
 * Access to server-side sessions, through the hrdb_auth functions of migration 0003 only.
 * hrdb_app has no privileges on hrdb_auth.sessions itself; every call below is a parameterised
 * SELECT of one SECURITY DEFINER function. Only token HASHES (32 bytes) are ever sent.
 */

export type LoginOutcome =
  | 'ok'
  | 'not_registered'
  | 'ambiguous_email'
  | 'inactive'
  | 'identity_conflict'
  | 'email_mismatch';

export type LoginResult =
  | { outcome: 'ok'; userId: string; sessionId: string; expiresAt: Date }
  | { outcome: Exclude<LoginOutcome, 'ok'> };

export interface LoginParams {
  googleSub: string;
  email: string;
  tokenHash: Buffer;
  lifetimeMinutes: number;
  idleMinutes: number;
  userAgent: string | null;
  ip: string | null;
}

export interface ResolvedSession {
  userId: string;
  sessionId: string;
  expiresAt: Date;
}

export interface SessionStore {
  login(params: LoginParams): Promise<LoginResult>;
  /** The session for this token hash if it is valid and its user active; otherwise null. */
  resolve(tokenHash: Buffer): Promise<ResolvedSession | null>;
  /** Logout. True if an active session was revoked. */
  revoke(tokenHash: Buffer): Promise<boolean>;
  /** "Log out everywhere" for the user whose identity is set in this transaction (B2). */
  revokeAllForCurrentUser(tx: TxClient): Promise<number>;
  /** Deletes sessions that ended more than 7 days ago. Returns the number deleted. */
  cleanup(): Promise<number>;
  /** Q-35 (migration 0011): records a refused sign-in with the attempted email. */
  recordSignInDenied?(email: string, reason: Exclude<LoginOutcome, 'ok'>): Promise<void>;
}

const KNOWN_OUTCOMES = new Set<LoginOutcome>([
  'ok', 'not_registered', 'ambiguous_email', 'inactive', 'identity_conflict', 'email_mismatch',
]);

/**
 * Stage 7 (migration 0011): sign-in runs on its own login role (hrdb_login, LOGIN_DATABASE_URL),
 * because login_google mints a session for whoever it is told and hrdb_app may no longer call it.
 * Without a login pool, sign-in uses the application pool (databases before 0011).
 */
export class SignInNotConfiguredError extends HttpError {
  constructor() {
    super(503, 'auth_not_configured', 'Google sign-in is not configured.');
    this.name = 'SignInNotConfiguredError';
  }
}

export class PgSessionStore implements SessionStore {
  private readonly loginPool: DbPool;
  constructor(private readonly pool: DbPool, loginPool?: DbPool | null) {
    this.loginPool = loginPool ?? pool;
  }

  async login(p: LoginParams): Promise<LoginResult> {
    const { rows } = await this.loginPool.query<{
      outcome: string;
      hrdb_user_id: string | null;
      new_session_id: string | null;
      session_expires_at: Date | null;
    }>(
      `SELECT outcome, hrdb_user_id, new_session_id, session_expires_at
         FROM hrdb_auth.login_google($1, $2, $3, make_interval(mins => $4), make_interval(mins => $5), $6, $7::inet)`,
      [p.googleSub, p.email, p.tokenHash, p.lifetimeMinutes, p.idleMinutes, p.userAgent, p.ip],
    ).catch((err: unknown) => {
      // 0011 without a login pool: hrdb_app may not mint sessions. Fail closed, clearly.
      if ((err as { code?: string }).code === '42501') throw new SignInNotConfiguredError();
      throw err;
    });
    const row = rows[0];
    if (row === undefined || !KNOWN_OUTCOMES.has(row.outcome as LoginOutcome)) {
      throw new Error('login_google returned an unexpected result');
    }
    if (row.outcome === 'ok') {
      if (row.hrdb_user_id === null || row.new_session_id === null || row.session_expires_at === null) {
        throw new Error('login_google returned ok without a session');
      }
      return { outcome: 'ok', userId: row.hrdb_user_id, sessionId: row.new_session_id, expiresAt: row.session_expires_at };
    }
    return { outcome: row.outcome as Exclude<LoginOutcome, 'ok'> };
  }

  async resolve(tokenHash: Buffer): Promise<ResolvedSession | null> {
    const { rows } = await this.pool.query<{ session_user_id: string; session_id: string; session_expires_at: Date }>(
      'SELECT session_user_id, session_id, session_expires_at FROM hrdb_auth.resolve_session($1)',
      [tokenHash],
    );
    const row = rows[0];
    return row === undefined ? null : { userId: row.session_user_id, sessionId: row.session_id, expiresAt: row.session_expires_at };
  }

  async revoke(tokenHash: Buffer): Promise<boolean> {
    const { rows } = await this.pool.query<{ revoked: boolean }>('SELECT hrdb_auth.revoke_session($1) AS revoked', [tokenHash]);
    return rows[0]?.revoked === true;
  }

  async revokeAllForCurrentUser(tx: TxClient): Promise<number> {
    const { rows } = await tx.query<{ n: number }>('SELECT hrdb_auth.revoke_my_sessions() AS n', []);
    return rows[0]?.n ?? 0;
  }

  async recordSignInDenied(email: string, reason: Exclude<LoginOutcome, 'ok'>): Promise<void> {
    if (this.loginPool === this.pool) return; // before 0011 there is nowhere to record it
    await this.loginPool.query('SELECT hrdb_auth.record_sign_in_denied($1, $2) AS recorded', [email, reason]);
  }

  async cleanup(): Promise<number> {
    const { rows } = await this.pool.query<{ n: number }>('SELECT hrdb_auth.cleanup_sessions() AS n');
    return rows[0]?.n ?? 0;
  }
}

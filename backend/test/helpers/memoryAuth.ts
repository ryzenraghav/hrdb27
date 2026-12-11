import { randomUUID } from 'node:crypto';
import type { TrustedUserId } from '../../src/auth/identity.js';
import type { LoginParams, LoginResult, ResolvedSession, SessionStore } from '../../src/auth/sessionStore.js';
import type { ProfileLoader, UserProfile } from '../../src/modules/auth/profile.js';

/**
 * In-memory stand-in for the hrdb_auth functions, for HTTP tests that must not touch a database.
 * It follows the same rules as migration 0003 (link by sub, then by email; refusal outcomes;
 * absolute expiry; idle timeout; inactive users lose their sessions). The real functions are
 * tested against PostgreSQL in tests/db and in the end-to-end suite.
 */

export interface MemoryUser {
  id: string;
  name: string | null;
  email: string;
  role: UserProfile['role'];
  teamId: string | null;
  isActive: boolean;
  googleSub: string | null;
}

interface MemorySession {
  id: string;
  userId: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  idleMs: number;
  revoked: string | null;
}

export class MemoryAuth implements SessionStore {
  readonly users = new Map<string, MemoryUser>();
  /** Keyed by hex token hash: the store never sees a raw token. */
  readonly sessions = new Map<string, MemorySession>();
  readonly loginCalls: LoginParams[] = [];
  now = Date.now();

  addUser(u: Partial<MemoryUser> & { email: string }): MemoryUser {
    const user: MemoryUser = {
      id: randomUUID(),
      name: 'Test User',
      role: 'member',
      teamId: null,
      isActive: true,
      googleSub: null,
      ...u,
    };
    this.users.set(user.id, user);
    return user;
  }

  advance(ms: number): void {
    this.now += ms;
  }

  sessionByHash(hash: Buffer): MemorySession | undefined {
    return this.sessions.get(hash.toString('hex'));
  }

  async login(p: LoginParams): Promise<LoginResult> {
    this.loginCalls.push(p);
    if (p.tokenHash.length !== 32) throw new Error('22023 token hash must be 32 bytes');
    const email = p.email.trim().toLowerCase();
    let user = [...this.users.values()].find((u) => u.googleSub === p.googleSub);
    if (user !== undefined) {
      if (user.email.toLowerCase() !== email) return { outcome: 'email_mismatch' };
    } else {
      const matches = [...this.users.values()].filter((u) => u.email.trim().toLowerCase() === email);
      if (matches.length === 0) return { outcome: 'not_registered' };
      if (matches.length > 1) return { outcome: 'ambiguous_email' };
      user = matches[0]!;
      if (user.googleSub !== null) return { outcome: 'identity_conflict' };
    }
    if (!user.isActive) return { outcome: 'inactive' };
    user.googleSub ??= p.googleSub;
    const s: MemorySession = {
      id: randomUUID(),
      userId: user.id,
      createdAt: this.now,
      lastSeenAt: this.now,
      expiresAt: this.now + p.lifetimeMinutes * 60_000,
      idleMs: p.idleMinutes * 60_000,
      revoked: null,
    };
    this.sessions.set(p.tokenHash.toString('hex'), s);
    return { outcome: 'ok', userId: user.id, sessionId: s.id, expiresAt: new Date(s.expiresAt) };
  }

  async resolve(tokenHash: Buffer): Promise<ResolvedSession | null> {
    const s = this.sessionByHash(tokenHash);
    if (s === undefined || s.revoked !== null || s.expiresAt <= this.now || s.lastSeenAt + s.idleMs <= this.now) return null;
    const user = this.users.get(s.userId);
    if (user === undefined || !user.isActive) {
      s.revoked = 'user_inactive';
      return null;
    }
    s.lastSeenAt = this.now;
    return { userId: s.userId, sessionId: s.id, expiresAt: new Date(s.expiresAt) };
  }

  async revoke(tokenHash: Buffer): Promise<boolean> {
    const s = this.sessionByHash(tokenHash);
    if (s === undefined || s.revoked !== null || s.expiresAt <= this.now) return false;
    s.revoked = 'logout';
    return true;
  }

  async revokeAllForCurrentUser(): Promise<number> {
    throw new Error('MemoryAuth: revokeAllForCurrentUser needs the database (tested end to end)');
  }

  async cleanup(): Promise<number> {
    return 0;
  }

  profileLoader: ProfileLoader = async (userId: TrustedUserId) => {
    const u = this.users.get(userId);
    if (u === undefined || !u.isActive) return null;
    return { id: u.id, name: u.name, email: u.email, role: u.role, teamId: u.teamId };
  };
}

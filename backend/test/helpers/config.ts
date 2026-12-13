import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig, type AppConfig } from '../../src/config/env.js';

/** Minimal valid environment for unit tests (no database is contacted). */
export const BASE_ENV = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://hrdb_app@localhost:5433/hrdb27',
} as const;

export function unitConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({ ...BASE_ENV, ...overrides });
}

/**
 * Config for integration tests: backend/.env if present, then the process environment, forced
 * to NODE_ENV=test. The database password still comes only from the PostgreSQL password file.
 */
export function integrationConfig(overrides: Record<string, string> = {}): AppConfig {
  const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', ...overrides };
  env.DATABASE_URL ??= BASE_ENV.DATABASE_URL;
  return loadConfig(env);
}

/**
 * Stage 7 (migration 0011): the sign-in-only connection for end-to-end runs, from HRDB_E2E_LOGIN_URL.
 * Accepted only for a throwaway database (127.0.0.1, never port 5433, database hrdb_e2e, role
 * hrdb_login); absent, the app has no sign-in pool (fine before 0011).
 */
export function e2eLoginOverride(): Record<string, string> {
  const raw = process.env.HRDB_E2E_LOGIN_URL;
  if (raw === undefined || raw === '') return {};
  const u = new URL(raw);
  if (u.hostname !== '127.0.0.1' || u.port === '5433' || u.port === '' || u.pathname !== '/hrdb_e2e' || decodeURIComponent(u.username) !== 'hrdb_login') {
    throw new Error(`refusing to use ${u.hostname}:${u.port}${u.pathname} as ${u.username} for end-to-end sign-in`);
  }
  return { LOGIN_DATABASE_URL: raw };
}

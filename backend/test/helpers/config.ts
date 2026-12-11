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

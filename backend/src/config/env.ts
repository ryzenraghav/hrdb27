import { z } from 'zod';

/**
 * Environment configuration, validated once at startup.
 *
 * Security rules enforced here (the app refuses to start otherwise):
 *  - DATABASE_URL must NOT contain a password. The password comes only from the PostgreSQL
 *    password file (%APPDATA%\postgresql\pgpass.conf, or PGPASSFILE).
 *  - PGPASSWORD must not be set.
 *  - The runtime role must be the restricted application role (default hrdb_app), never postgres.
 * Error messages name the variable and the rule, never the value.
 */

const booleanString = z
  .enum(['true', 'false', '1', '0'], { error: 'must be true or false' })
  .transform((v) => v === 'true' || v === '1');

const ROLE_NAME = /^[a-z_][a-z0-9_]*$/;

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PRETTY: booleanString.optional(),
  ENABLE_API_DOCS: booleanString.optional(),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(10_000),

  DATABASE_URL: z.string({ error: 'is required' }).min(1, { error: 'is required' }),
  DB_EXPECTED_ROLE: z.string().regex(ROLE_NAME, { error: 'must be a plain role name' }).default('hrdb_app'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(300_000).default(10_000),
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(15_000),
  DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(30_000),

  // ---- Authentication (B3) ----
  // OAuth 2.0 client ID of the Google Sign-In web client. Public (not a secret); it is the
  // audience every Google ID token must carry. Required in production.
  GOOGLE_CLIENT_ID: z
    .string()
    .regex(/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/, { error: 'must be a Google OAuth web client ID' })
    .optional(),
  // Browser origins allowed to make state-changing requests (comma-separated, e.g.
  // https://hrdb.svce.ac.in). Requests from any other origin, or with no Origin header, are refused.
  ALLOWED_ORIGINS: z.string().optional(),
  SESSION_TTL_MINUTES: z.coerce.number().int().min(5).max(43_200).default(720),
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(10_080).default(120),
  // Secure cookies (HTTPS only). Default: on in production, where it cannot be turned off.
  COOKIE_SECURE: booleanString.optional(),

  PGPASSFILE: z.string().min(1).optional(),
  // Allowed only when absent: any value at all is rejected.
  PGPASSWORD: z
    .never({ error: 'must not be set: the database password is read only from the PostgreSQL password file' })
    .optional(),
});

export type NodeEnv = z.infer<typeof EnvSchema>['NODE_ENV'];
export type LogLevel = z.infer<typeof EnvSchema>['LOG_LEVEL'];

export interface DbConnectionTarget {
  host: string;
  port: number;
  database: string;
  user: string;
}

export interface DbConfig extends DbConnectionTarget {
  expectedRole: string;
  poolMax: number;
  connectionTimeoutMs: number;
  statementTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  idleTimeoutMs: number;
}

export interface AuthConfig {
  /** null: Google sign-in is not configured (allowed outside production; sign-in returns 503). */
  googleClientId: string | null;
  allowedOrigins: string[];
  sessionTtlMinutes: number;
  sessionIdleMinutes: number;
  cookieSecure: boolean;
  /** __Host- prefix when secure: the browser then enforces Secure, Path=/ and no Domain. */
  cookieName: string;
}

export const DEV_DEFAULT_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

export interface AppConfig {
  env: NodeEnv;
  host: string;
  port: number;
  logLevel: LogLevel;
  logPretty: boolean;
  enableApiDocs: boolean;
  shutdownTimeoutMs: number;
  db: DbConfig;
  auth: AuthConfig;
}

export class ConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Parses DATABASE_URL into connection fields; collects problems instead of throwing. */
function parseDatabaseUrl(raw: string, expectedRole: string, issues: string[]): DbConnectionTarget | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    issues.push('DATABASE_URL: is not a valid URL (expected postgresql://<role>@<host>:<port>/<database>)');
    return null;
  }
  const before = issues.length;
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    issues.push('DATABASE_URL: must start with postgresql://');
  }
  if (url.password !== '') {
    issues.push('DATABASE_URL: must not contain a password; put it in the PostgreSQL password file instead');
  }
  const user = decodeURIComponent(url.username);
  if (user === '') {
    issues.push('DATABASE_URL: must name the database role (postgresql://<role>@host:port/db)');
  } else if (user === 'postgres') {
    issues.push('DATABASE_URL: must not use the postgres administrator role at runtime');
  } else if (user !== expectedRole) {
    issues.push(`DATABASE_URL: role must be the application role set in DB_EXPECTED_ROLE (${expectedRole})`);
  }
  if (url.hostname === '') issues.push('DATABASE_URL: must include a host');
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (database === '' || database.includes('/')) issues.push('DATABASE_URL: must name one database');
  if (url.search !== '' || url.hash !== '') {
    issues.push('DATABASE_URL: query parameters are not supported; use the DB_* variables');
  }
  if (issues.length > before) return null;

  const port = url.port === '' ? 5432 : Number(url.port);
  // URL keeps IPv6 hosts in brackets; pg and pgpass want them bare.
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  return { host, port, database, user };
}

/** Parses ALLOWED_ORIGINS: each entry must be exactly scheme://host[:port] (no path, no slash). */
function parseOrigins(raw: string | undefined, env: NodeEnv, issues: string[]): string[] {
  if (raw === undefined || raw.trim() === '') {
    if (env === 'production') issues.push('ALLOWED_ORIGINS: is required in production');
    return env === 'production' ? [] : [...DEV_DEFAULT_ORIGINS];
  }
  const out: string[] = [];
  for (const entry of raw.split(',').map((o) => o.trim()).filter((o) => o !== '')) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      issues.push(`ALLOWED_ORIGINS: "${entry}" is not a valid origin`);
      continue;
    }
    if (url.origin !== entry || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
      issues.push(`ALLOWED_ORIGINS: "${entry}" must be exactly scheme://host[:port] with no path or trailing slash`);
      continue;
    }
    if (env === 'production' && url.protocol !== 'https:') {
      issues.push(`ALLOWED_ORIGINS: "${entry}" must use https in production`);
      continue;
    }
    out.push(entry);
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  const e = parsed.data;
  const issues: string[] = [];
  const target = parseDatabaseUrl(e.DATABASE_URL, e.DB_EXPECTED_ROLE, issues);
  const allowedOrigins = parseOrigins(e.ALLOWED_ORIGINS, e.NODE_ENV, issues);
  const cookieSecure = e.COOKIE_SECURE ?? e.NODE_ENV === 'production';
  if (e.NODE_ENV === 'production') {
    if (!cookieSecure) issues.push('COOKIE_SECURE: cannot be false in production');
    if (e.GOOGLE_CLIENT_ID === undefined) issues.push('GOOGLE_CLIENT_ID: is required in production');
  }
  if (e.SESSION_IDLE_MINUTES > e.SESSION_TTL_MINUTES) {
    issues.push('SESSION_IDLE_MINUTES: must not exceed SESSION_TTL_MINUTES');
  }
  if (issues.length > 0 || target === null) throw new ConfigError(issues);

  return {
    env: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    logPretty: e.LOG_PRETTY ?? e.NODE_ENV === 'development',
    enableApiDocs: e.ENABLE_API_DOCS ?? e.NODE_ENV !== 'production',
    shutdownTimeoutMs: e.SHUTDOWN_TIMEOUT_MS,
    db: {
      ...target,
      expectedRole: e.DB_EXPECTED_ROLE,
      poolMax: e.DB_POOL_MAX,
      connectionTimeoutMs: e.DB_CONNECTION_TIMEOUT_MS,
      statementTimeoutMs: e.DB_STATEMENT_TIMEOUT_MS,
      idleInTransactionTimeoutMs: e.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      idleTimeoutMs: e.DB_IDLE_TIMEOUT_MS,
    },
    auth: {
      googleClientId: e.GOOGLE_CLIENT_ID ?? null,
      allowedOrigins,
      sessionTtlMinutes: e.SESSION_TTL_MINUTES,
      sessionIdleMinutes: e.SESSION_IDLE_MINUTES,
      cookieSecure,
      cookieName: cookieSecure ? '__Host-hrdb_session' : 'hrdb_session',
    },
  };
}

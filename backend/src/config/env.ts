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
  // Stage 8.1: 'loopback' trusts X-Forwarded-For only from a reverse proxy on this machine (Caddy on
  // 127.0.0.1 / ::1), so the client address recorded with a session is the visitor's, not the proxy's.
  // 'none' (default) ignores the header. Never trust a remote proxy here.
  TRUST_PROXY: z.enum(['none', 'loopback']).default('none'),

  DATABASE_URL: z.string({ error: 'is required' }).min(1, { error: 'is required' }),
  DB_EXPECTED_ROLE: z.string().regex(ROLE_NAME, { error: 'must be a plain role name' }).default('hrdb_app'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(300_000).default(10_000),
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(15_000),
  DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(600_000).default(30_000),
  // Stage 7: how long a statement waits for a row or table lock before giving up (HTTP 503
  // database_busy, Retry-After). Must be below DB_STATEMENT_TIMEOUT_MS.
  DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(300_000).default(5_000),
  // Stage 7 (migration 0011): the sign-in-only connection, as the login role (default hrdb_login),
  // same host, port and database as DATABASE_URL, password from the password file. Required once
  // 0011 is applied; without it sign-in answers 503 auth_not_configured there.
  LOGIN_DATABASE_URL: z.string().min(1).optional(),
  DB_LOGIN_ROLE: z.string().regex(ROLE_NAME, { error: 'must be a plain role name' }).default('hrdb_login'),
  // Stage 8: TLS to the database. disable | require (encrypt, no certificate check) | verify-full
  // (encrypt, check the certificate chain and the host name). Default: disable for a loopback host,
  // verify-full otherwise. In production a non-loopback host must use verify-full.
  DB_SSL_MODE: z.enum(['disable', 'require', 'verify-full']).optional(),
  // A PEM file with the CA that signed the server certificate (verify-full; default: Node's CAs).
  DB_SSL_ROOT_CERT: z.string().min(1).optional(),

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

export type DbSslMode = 'disable' | 'require' | 'verify-full';

export interface DbSslConfig {
  mode: DbSslMode;
  /** PEM file with the server's CA (verify-full), or null for Node's built-in CAs. */
  rootCertPath: string | null;
}

export interface DbConfig extends DbConnectionTarget {
  expectedRole: string;
  /** Stage 8: TLS for both pools (they name the same host). */
  ssl: DbSslConfig;
  poolMax: number;
  connectionTimeoutMs: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  /** The sign-in-only connection (Stage 7), or null when LOGIN_DATABASE_URL is not set. */
  login: DbConnectionTarget | null;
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
  /** Stage 8.1: whether X-Forwarded-For from a loopback proxy is trusted. */
  trustProxy: 'none' | 'loopback';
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

/** Parses DATABASE_URL (or LOGIN_DATABASE_URL) into connection fields; collects problems instead of throwing. */
function parseDatabaseUrl(
  raw: string,
  expectedRole: string,
  issues: string[],
  name = 'DATABASE_URL',
  roleSetting = 'DB_EXPECTED_ROLE',
): DbConnectionTarget | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    issues.push(`${name}: is not a valid URL (expected postgresql://<role>@<host>:<port>/<database>)`);
    return null;
  }
  const before = issues.length;
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    issues.push(`${name}: must start with postgresql://`);
  }
  if (url.password !== '') {
    issues.push(`${name}: must not contain a password; put it in the PostgreSQL password file instead`);
  }
  const user = decodeURIComponent(url.username);
  if (user === '') {
    issues.push(`${name}: must name the database role (postgresql://<role>@host:port/db)`);
  } else if (user === 'postgres') {
    issues.push(`${name}: must not use the postgres administrator role at runtime`);
  } else if (user !== expectedRole) {
    issues.push(name === 'DATABASE_URL'
      ? `DATABASE_URL: role must be the application role set in DB_EXPECTED_ROLE (${expectedRole})`
      : `${name}: role must be the role set in ${roleSetting} (${expectedRole})`);
  }
  if (url.hostname === '') issues.push(`${name}: must include a host`);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (database === '' || database.includes('/')) issues.push(`${name}: must name one database`);
  if (url.search !== '' || url.hash !== '') {
    issues.push(`${name}: query parameters are not supported; use the DB_* variables`);
  }
  if (issues.length > before) return null;

  const port = url.port === '' ? 5432 : Number(url.port);
  // URL keeps IPv6 hosts in brackets; pg and pgpass want them bare.
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  return { host, port, database, user };
}

/** True for a host on this machine: the loopback addresses, localhost, or a Unix socket folder. */
export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host.startsWith('/');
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
  let login: DbConnectionTarget | null = null;
  if (e.LOGIN_DATABASE_URL !== undefined) {
    if (e.DB_LOGIN_ROLE === e.DB_EXPECTED_ROLE) {
      issues.push('DB_LOGIN_ROLE: must differ from DB_EXPECTED_ROLE (sign-in runs on its own role)');
    }
    login = parseDatabaseUrl(e.LOGIN_DATABASE_URL, e.DB_LOGIN_ROLE, issues, 'LOGIN_DATABASE_URL', 'DB_LOGIN_ROLE');
    if (login !== null && target !== null
        && (login.host !== target.host || login.port !== target.port || login.database !== target.database)) {
      issues.push('LOGIN_DATABASE_URL: must name the same host, port and database as DATABASE_URL');
    }
  }
  const loopback = target !== null && isLoopbackHost(target.host);
  const sslMode: DbSslMode = e.DB_SSL_MODE ?? (target === null || loopback ? 'disable' : 'verify-full');
  if (e.NODE_ENV === 'production' && target !== null && !loopback && sslMode !== 'verify-full') {
    issues.push('DB_SSL_MODE: a database that is not on this machine must use verify-full in production');
  }
  if (e.DB_SSL_ROOT_CERT !== undefined && sslMode !== 'verify-full') {
    issues.push('DB_SSL_ROOT_CERT: only used with DB_SSL_MODE=verify-full');
  }
  if (e.DB_LOCK_TIMEOUT_MS >= e.DB_STATEMENT_TIMEOUT_MS) {
    issues.push('DB_LOCK_TIMEOUT_MS: must be below DB_STATEMENT_TIMEOUT_MS');
  }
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
    trustProxy: e.TRUST_PROXY,
    db: {
      ...target,
      expectedRole: e.DB_EXPECTED_ROLE,
      ssl: { mode: sslMode, rootCertPath: e.DB_SSL_ROOT_CERT ?? null },
      poolMax: e.DB_POOL_MAX,
      connectionTimeoutMs: e.DB_CONNECTION_TIMEOUT_MS,
      statementTimeoutMs: e.DB_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: e.DB_LOCK_TIMEOUT_MS,
      login,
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

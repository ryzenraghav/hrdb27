import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env.js';
import { BASE_ENV } from '../helpers/config.js';

function issuesFor(env: Record<string, string | undefined>): string[] {
  try {
    loadConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).issues;
  }
  throw new Error('expected loadConfig to throw');
}

describe('loadConfig', () => {
  it('parses a minimal valid environment with safe defaults', () => {
    const c = loadConfig({ ...BASE_ENV });
    expect(c.host).toBe('127.0.0.1');
    expect(c.port).toBe(3000);
    expect(c.shutdownTimeoutMs).toBe(10_000);
    expect(c.db).toMatchObject({
      host: 'localhost',
      port: 5433,
      database: 'hrdb27',
      user: 'hrdb_app',
      expectedRole: 'hrdb_app',
      poolMax: 10,
    });
    expect(c.enableApiDocs).toBe(true);
    expect(c.db).not.toHaveProperty('password');
  });

  it('turns API docs off by default in production', () => {
    expect(
      loadConfig({
        ...BASE_ENV,
        NODE_ENV: 'production',
        GOOGLE_CLIENT_ID: '123456789012-abc.apps.googleusercontent.com',
        ALLOWED_ORIGINS: 'https://hrdb.svce.ac.in',
      }).enableApiDocs,
    ).toBe(false);
  });

  it('defaults the port to 5432 when the URL has none', () => {
    expect(loadConfig({ ...BASE_ENV, DATABASE_URL: 'postgresql://hrdb_app@localhost/hrdb27' }).db.port).toBe(5432);
  });

  it('requires DATABASE_URL', () => {
    expect(issuesFor({ NODE_ENV: 'test' }).join()).toMatch(/DATABASE_URL/);
  });

  it('rejects a password in DATABASE_URL without echoing it', () => {
    const secret = 'S3cret-Value-Do-Not-Log';
    const issues = issuesFor({ ...BASE_ENV, DATABASE_URL: `postgresql://hrdb_app:${secret}@localhost:5433/hrdb27` });
    expect(issues.join()).toMatch(/must not contain a password/);
    expect(issues.join()).not.toContain(secret);
  });

  it('rejects PGPASSWORD without echoing it', () => {
    const secret = 'Another-Secret-Value';
    const issues = issuesFor({ ...BASE_ENV, PGPASSWORD: secret });
    expect(issues.join()).toMatch(/PGPASSWORD/);
    expect(issues.join()).not.toContain(secret);
  });

  it('rejects the postgres administrator role', () => {
    const issues = issuesFor({ ...BASE_ENV, DATABASE_URL: 'postgresql://postgres@localhost:5433/hrdb27' });
    expect(issues.join()).toMatch(/must not use the postgres administrator role/);
  });

  it('rejects a role other than DB_EXPECTED_ROLE', () => {
    const issues = issuesFor({ ...BASE_ENV, DATABASE_URL: 'postgresql://someone@localhost:5433/hrdb27' });
    expect(issues.join()).toMatch(/role must be the application role/);
  });

  it('rejects postgres even if DB_EXPECTED_ROLE is set to postgres', () => {
    const issues = issuesFor({
      ...BASE_ENV,
      DB_EXPECTED_ROLE: 'postgres',
      DATABASE_URL: 'postgresql://postgres@localhost:5433/hrdb27',
    });
    expect(issues.join()).toMatch(/postgres administrator role/);
  });

  it.each([
    ['not a url', /not a valid URL/],
    ['mysql://hrdb_app@localhost/hrdb27', /must start with postgresql/],
    ['postgresql://localhost:5433/hrdb27', /must name the database role/],
    ['postgresql://hrdb_app@localhost:5433/', /must name one database/],
    ['postgresql://hrdb_app@localhost:5433/hrdb27?sslmode=disable', /query parameters/],
  ])('rejects malformed DATABASE_URL %s', (url, message) => {
    expect(issuesFor({ ...BASE_ENV, DATABASE_URL: url }).join()).toMatch(message);
  });

  it.each([
    ['PORT', '70000'],
    ['PORT', 'abc'],
    ['DB_POOL_MAX', '0'],
    ['DB_POOL_MAX', '500'],
    ['LOG_LEVEL', 'loud'],
    ['NODE_ENV', 'staging'],
    ['LOG_PRETTY', 'yes'],
    ['DB_EXPECTED_ROLE', 'hrdb_app; drop'],
  ])('rejects invalid %s=%s', (key, value) => {
    expect(issuesFor({ ...BASE_ENV, [key]: value }).join()).toContain(key);
  });
});

// Stage 8 (live pilot preparation): TLS settings for the database connection, and no-store on every
// API and sign-in response so that no browser, proxy or CDN keeps personal data or session state.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { buildApp, trustProxyOption } from '../../src/app.js';
import { ConfigError, isLoopbackHost, loadConfig } from '../../src/config/env.js';
import { sslOptions, type DbPool } from '../../src/db/pool.js';
import { requestForLog } from '../../src/lib/logger.js';
import { BASE_ENV, unitConfig } from '../helpers/config.js';

const PROD = {
  ...BASE_ENV,
  NODE_ENV: 'production',
  GOOGLE_CLIENT_ID: '123456789012-abcdefghijklmnop.apps.googleusercontent.com',
  ALLOWED_ORIGINS: 'https://hrdb.example.org',
};

function issuesFor(env: Record<string, string | undefined>): string[] {
  try {
    loadConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).issues;
  }
  return [];
}

describe('database TLS (DB_SSL_MODE)', () => {
  it('recognises hosts on this machine', () => {
    for (const h of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '/var/run/postgresql']) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ['db.example.org', '10.0.0.5', '192.168.1.2', 'postgres.railway.internal', '127.0.0.1.example.org']) {
      expect(isLoopbackHost(h)).toBe(false);
    }
  });

  it('defaults: disable for a loopback host, verify-full for any other host', () => {
    expect(loadConfig({ ...BASE_ENV }).db.ssl).toEqual({ mode: 'disable', rootCertPath: null });
    const remote = loadConfig({ ...BASE_ENV, DATABASE_URL: 'postgresql://hrdb_app@db.example.org:5432/hrdb27' });
    expect(remote.db.ssl).toEqual({ mode: 'verify-full', rootCertPath: null });
  });

  it('production: a remote database must use verify-full; a local one may run without TLS', () => {
    const remote = { ...PROD, DATABASE_URL: 'postgresql://hrdb_app@db.example.org:5432/hrdb27' };
    expect(issuesFor({ ...remote, DB_SSL_MODE: 'require' })).toContain(
      'DB_SSL_MODE: a database that is not on this machine must use verify-full in production');
    expect(issuesFor({ ...remote, DB_SSL_MODE: 'disable' })).toContain(
      'DB_SSL_MODE: a database that is not on this machine must use verify-full in production');
    expect(loadConfig(remote).db.ssl.mode).toBe('verify-full');
    expect(loadConfig({ ...PROD, DATABASE_URL: 'postgresql://hrdb_app@127.0.0.1:5432/hrdb27' }).db.ssl.mode).toBe('disable');
  });

  it('a CA file only goes with verify-full', () => {
    expect(issuesFor({ ...BASE_ENV, DB_SSL_ROOT_CERT: '/x/ca.pem' })).toContain('DB_SSL_ROOT_CERT: only used with DB_SSL_MODE=verify-full');
    expect(loadConfig({ ...BASE_ENV, DB_SSL_MODE: 'verify-full', DB_SSL_ROOT_CERT: '/x/ca.pem' }).db.ssl)
      .toEqual({ mode: 'verify-full', rootCertPath: '/x/ca.pem' });
  });

  it('maps to the pg TLS option: off, encrypt-only, or verified (with the CA file read once)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hrdb-ca-'));
    try {
      const ca = join(dir, 'ca.pem');
      writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n');
      expect(sslOptions({ mode: 'disable', rootCertPath: null })).toBe(false);
      expect(sslOptions({ mode: 'require', rootCertPath: null })).toEqual({ rejectUnauthorized: false });
      expect(sslOptions({ mode: 'verify-full', rootCertPath: null })).toEqual({ rejectUnauthorized: true });
      expect(sslOptions({ mode: 'verify-full', rootCertPath: ca })).toEqual({ rejectUnauthorized: true, ca: expect.stringContaining('TEST') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('no-store on API and sign-in responses', () => {
  const pool = { connect: vi.fn(), query: vi.fn(), end: vi.fn(async () => undefined), on: vi.fn() } as unknown as DbPool;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  afterAll(async () => {
    await app?.close();
  });

  it('every /api and /auth answer (401, 404 and 204 included) says Cache-Control: no-store', async () => {
    app = await buildApp({ config: unitConfig(), pool });
    for (const [method, url] of [['GET', '/api/contacts'], ['GET', '/api/contacts?x=1'], ['GET', '/auth/session'], ['POST', '/auth/logout'], ['GET', '/api/nope']] as const) {
      const res = await app.inject({ method, url, headers: { origin: 'http://localhost:5173' } });
      expect(res.headers['cache-control'], `${method} ${url}`).toBe('no-store');
    }
  });
});

describe('Stage 8.1: client address behind the proxy, and request logs without query strings', () => {
  it('TRUST_PROXY is none by default, accepts loopback, and refuses anything else', () => {
    expect(loadConfig({ ...BASE_ENV }).trustProxy).toBe('none');
    expect(loadConfig({ ...BASE_ENV, TRUST_PROXY: 'loopback' }).trustProxy).toBe('loopback');
    expect(() => loadConfig({ ...BASE_ENV, TRUST_PROXY: 'true' })).toThrow(ConfigError);
  });

  it('X-Forwarded-For is believed only from a loopback proxy, and only with TRUST_PROXY=loopback', async () => {
    expect(trustProxyOption({ trustProxy: 'none' })).toBe(false);
    expect(trustProxyOption(loadConfig({ ...BASE_ENV, TRUST_PROXY: 'loopback' }))).toEqual(['127.0.0.1', '::1']);
    const probe = async (trustProxy: ReturnType<typeof trustProxyOption>, remoteAddress: string) => {
      const app = Fastify({ trustProxy });
      app.get('/ip-probe', async (request) => ({ ip: request.ip }));
      try {
        return (await app.inject({ method: 'GET', url: '/ip-probe', remoteAddress, headers: { 'x-forwarded-for': '203.0.113.7' } })).json().ip as string;
      } finally {
        await app.close();
      }
    };
    expect(await probe(trustProxyOption({ trustProxy: 'loopback' }), '127.0.0.1')).toBe('203.0.113.7');
    expect(await probe(trustProxyOption({ trustProxy: 'loopback' }), '::1')).toBe('203.0.113.7');
    expect(await probe(trustProxyOption({ trustProxy: 'loopback' }), '198.51.100.9')).toBe('198.51.100.9');
    expect(await probe(trustProxyOption({ trustProxy: 'none' }), '127.0.0.1')).toBe('127.0.0.1');
  });

  it('a request is logged with its path only: no query string, no fragment', () => {
    expect(requestForLog({ method: 'GET', url: '/api/contacts?search=9876543210&page=2', id: 'r1' }))
      .toEqual({ method: 'GET', url: '/api/contacts', id: 'r1' });
    expect(requestForLog({ method: 'POST', url: '/auth/google', id: 'r2' })).toEqual({ method: 'POST', url: '/auth/google', id: 'r2' });
    expect(requestForLog({ method: 'GET', url: '/x#frag?y', id: 'r3' }).url).toBe('/x');
  });
});

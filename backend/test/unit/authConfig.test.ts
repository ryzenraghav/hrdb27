import { describe, expect, it } from 'vitest';
import { ConfigError, DEV_DEFAULT_ORIGINS } from '../../src/config/env.js';
import { unitConfig } from '../helpers/config.js';
import { TEST_CLIENT_ID } from '../helpers/googleTokens.js';

const PROD = {
  NODE_ENV: 'production',
  GOOGLE_CLIENT_ID: TEST_CLIENT_ID,
  ALLOWED_ORIGINS: 'https://hrdb.svce.ac.in',
};

function issues(env: Record<string, string>): string[] {
  try {
    unitConfig(env);
    return [];
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as ConfigError).issues;
  }
}

describe('auth configuration', () => {
  it('defaults outside production: dev origins, 12 h / 2 h sessions, non-secure cookie', () => {
    const { auth } = unitConfig();
    expect(auth).toEqual({
      googleClientId: null,
      allowedOrigins: DEV_DEFAULT_ORIGINS,
      sessionTtlMinutes: 720,
      sessionIdleMinutes: 120,
      cookieSecure: false,
      cookieName: 'hrdb_session',
    });
  });

  it('production: secure __Host- cookie by default', () => {
    const { auth } = unitConfig(PROD);
    expect(auth.cookieSecure).toBe(true);
    expect(auth.cookieName).toBe('__Host-hrdb_session');
    expect(auth.allowedOrigins).toEqual(['https://hrdb.svce.ac.in']);
  });

  it('production refuses insecure cookies, missing client ID, missing or http origins', () => {
    expect(issues({ ...PROD, COOKIE_SECURE: 'false' })).toContain('COOKIE_SECURE: cannot be false in production');
    const { GOOGLE_CLIENT_ID: _c, ...noClient } = PROD;
    expect(issues(noClient)).toContain('GOOGLE_CLIENT_ID: is required in production');
    const { ALLOWED_ORIGINS: _o, ...noOrigins } = PROD;
    expect(issues(noOrigins)).toContain('ALLOWED_ORIGINS: is required in production');
    expect(issues({ ...PROD, ALLOWED_ORIGINS: 'http://hrdb.svce.ac.in' }).join()).toMatch(/must use https/);
  });

  it('rejects origins that are not exact scheme://host[:port]', () => {
    for (const bad of ['https://a.svce.ac.in/', 'https://a.svce.ac.in/path', 'a.svce.ac.in', 'ftp://a', '*']) {
      expect(issues({ ALLOWED_ORIGINS: bad }).join()).toMatch(/ALLOWED_ORIGINS/);
    }
    expect(unitConfig({ ALLOWED_ORIGINS: 'http://localhost:5173, https://x.svce.ac.in' }).auth.allowedOrigins).toEqual([
      'http://localhost:5173',
      'https://x.svce.ac.in',
    ]);
  });

  it('rejects malformed client IDs and impossible session lengths', () => {
    expect(issues({ GOOGLE_CLIENT_ID: 'not-a-client-id' }).join()).toMatch(/GOOGLE_CLIENT_ID/);
    expect(issues({ SESSION_IDLE_MINUTES: '800' }).join()).toMatch(/must not exceed/);
    expect(issues({ SESSION_TTL_MINUTES: '1' }).join()).toMatch(/SESSION_TTL_MINUTES/);
    expect(issues({ SESSION_TTL_MINUTES: '50000' }).join()).toMatch(/SESSION_TTL_MINUTES/);
  });
});

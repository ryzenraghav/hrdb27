// PRODUCTION SMOKE (READ-ONLY). The ONLY script in this suite that may be pointed at production,
// and only with the owner's approval for that run. It cannot load anything:
//   - exactly 1 VU and 2 iterations, about 30 s; setup() aborts if the options were overridden
//     from the command line (--vus, --duration, --iterations) and every iteration checks its VU;
//   - GET only: lib/http.js refuses any other method when the target is read-only;
//   - no exports, imports, previews or transfers (those write audit or rate-limit rows);
//   - signed-in checks run only if YOU pass your own browser session in HRDB_SESSION (prompted by
//     run-prod-smoke.ps1, kept in memory for that one process). Response bodies are discarded; the
//     report has timings and status counts only. Sign out in the browser afterwards.
// Without HRDB_SESSION it checks the site and that unauthenticated API calls get 401.
//
// TARGET=prod-smoke PROD_BASE_URL=https://<production host> k6 run scenarios/prod-smoke.js
// For validation on the local throwaway environment: TARGET=local HRDB_PERF_STATE=<state.json>.
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { request } from '../lib/http.js';
import { parseUrl, TARGET } from '../lib/config.js';
import { routeThresholds, SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';

function target() {
  if (TARGET === 'prod-smoke') {
    const base = (__ENV.PROD_BASE_URL || '').replace(/\/$/, '');
    const u = parseUrl(base);
    if (u.scheme !== 'https') throw new Error('GUARD: PROD_BASE_URL must be https://<host>');
    return { baseUrl: base, origin: base, local: false };
  }
  if (TARGET === 'local') {
    if (!__ENV.HRDB_PERF_STATE) throw new Error('GUARD: TARGET=local needs HRDB_PERF_STATE (the local environment\'s state.json)');
    const state = JSON.parse(open(__ENV.HRDB_PERF_STATE));
    if (state.marker !== 'hrdb-perf-local-v1') throw new Error('GUARD: not the local perf environment');
    return { baseUrl: state.baseUrl, origin: state.origin, local: true };
  }
  throw new Error(`GUARD: prod-smoke.js accepts TARGET=prod-smoke or local, not '${TARGET}'`);
}
const t = target();
const session = __ENV.HRDB_SESSION ? { role: 'own', token: __ENV.HRDB_SESSION.trim(), csrf: '' } : null;
if (session && !/^[A-Za-z0-9_-]{43}$/.test(session.token)) throw new Error('HRDB_SESSION does not look like an HRDB session cookie value (43 characters)');
const ctx = { baseUrl: t.baseUrl, origin: t.origin, cookieName: '__Host-hrdb_session', readOnly: true, writes: false };

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: { smoke: { executor: 'per-vu-iterations', vus: 1, iterations: 2, maxDuration: '2m' } },
  thresholds: Object.assign(routeThresholds(), {
    http_req_failed: ['rate<=0'],
    checks: ['rate>=1'],
    'http_req_duration{kind:read}': ['p(95)<1500'],
  }),
};

export function setup() {
  const sc = exec.test.options.scenarios || {};
  const names = Object.keys(sc);
  if (names.length !== 1 || sc[names[0]].vus !== 1 || sc[names[0]].iterations > 2 || sc[names[0]].executor !== 'per-vu-iterations') {
    exec.test.abort('GUARD: prod-smoke options were overridden (vus/duration/iterations); refusing to run');
  }
  return {};
}

export default function () {
  if (exec.vu.idInTest > 1) exec.test.abort('GUARD: more than one VU in prod-smoke');
  if (__ENV.CHECK_SPA !== 'off' && !t.local) {
    const home = request(ctx, null, 'GET', '/', { name: 'GET / (site)', kind: 'read' });
    check(home.res, { 'site answers 200': (r) => r.status === 200 });
  }
  const anon = request(ctx, null, 'GET', '/api/contacts', { name: 'GET /api/contacts (no session)', kind: 'auth', expect: [401] });
  check(anon.res, { 'no session: 401': (r) => r.status === 401 });
  const anonSession = request(ctx, null, 'GET', '/auth/session', { name: 'GET /auth/session (no session)', kind: 'auth', expect: [401] });
  check(anonSession.res, { 'no session: /auth/session 401': (r) => r.status === 401 });
  const health = request(ctx, null, 'GET', '/health', { name: 'GET /health', kind: 'health', expect: t.local ? [200] : [404] });
  check(health.res, { 'health is not public on production (404), local 200': (r) => r.status === (t.local ? 200 : 404) });
  sleep(2);
  if (session) {
    const s = request(ctx, session, 'GET', '/auth/session', { name: 'GET /auth/session', kind: 'auth' });
    check(s.res, { 'your session is valid': (r) => r.status === 200 });
    sleep(1);
    for (const [path, name] of [['/api/dashboard', 'GET /api/dashboard'], ['/api/contacts?pageSize=10', 'GET /api/contacts'], ['/api/teams', 'GET /api/teams'], ['/api/hr-pitch', 'GET /api/hr-pitch']]) {
      const r = request(ctx, session, 'GET', path, { name });
      check(r.res, { [`${name} 200`]: (x) => x.status === 200 });
      sleep(1);
    }
  }
  sleep(3);
}

export const handleSummary = summaryHandler('prod-smoke', () => ({ 'signed-in checks': session ? 'yes (your own session; bodies discarded)' : 'no (public checks only)' }));

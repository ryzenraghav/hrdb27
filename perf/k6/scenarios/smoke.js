// SMOKE: does every role's workflow work at all? 1 VU per role, a few iterations, plus the platform
// checks (health, unauthenticated and forged-session refusals). Run first, after every deploy of the
// test environment, and before any heavier test. LOCAL (or approved rehearsal) only; the production
// smoke is scenarios/prod-smoke.js.
import { check } from 'k6';
import { loadTarget, verifyTarget, sessionFor } from '../lib/config.js';
import { request } from '../lib/http.js';
import { memberJourney, edJourney, adminJourney } from '../lib/workflows.js';
import { routeThresholds, SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';

const ctx = loadTarget('smoke', { allowed: ['local', 'rehearsal'] });
const THINK = [0.2, 0.6];

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    platform: { executor: 'per-vu-iterations', vus: 1, iterations: 1, exec: 'platform', maxDuration: '1m' },
    members: { executor: 'per-vu-iterations', vus: 1, iterations: 3, exec: 'members', maxDuration: '2m' },
    eds: { executor: 'per-vu-iterations', vus: 1, iterations: 3, exec: 'eds', maxDuration: '2m' },
    admins: { executor: 'per-vu-iterations', vus: 1, iterations: 2, exec: 'admins', maxDuration: '2m' },
  },
  thresholds: Object.assign(routeThresholds(), {
    http_req_failed: ['rate<=0'],
    checks: ['rate>=1'],
    'http_req_duration{kind:read}': ['p(95)<500'],
    'http_req_duration{kind:write}': ['p(95)<800'],
    'http_req_duration{kind:health}': ['p(95)<100'],
  }),
};

export function setup() {
  verifyTarget(ctx);
  return { runBlock: Math.floor(Math.random() * 1000) };
}

const withData = (data) => Object.assign({}, ctx, { think: THINK, runBlock: data.runBlock });

export function platform() {
  const live = request(ctx, null, 'GET', '/health', { name: 'GET /health', kind: 'health' });
  check(live.res, { 'liveness 200': (r) => r.status === 200 });
  const ready = request(ctx, null, 'GET', '/health/ready', { name: 'GET /health/ready', kind: 'health' });
  check(ready.res, { 'readiness 200': (r) => r.status === 200 });
  const anon = request(ctx, null, 'GET', '/api/contacts', { name: 'GET /api/contacts (no session)', kind: 'auth', expect: [401] });
  check(anon.res, { 'no session: 401': (r) => r.status === 401 });
  const forged = request(ctx, null, 'GET', '/api/contacts', { name: 'GET /api/contacts (forged session)', kind: 'auth', expect: [401], cookie: `${ctx.cookieName}=${'A'.repeat(43)}` });
  check(forged.res, { 'forged session: 401': (r) => r.status === 401 });
  const sess = request(ctx, ctx.sessions.members[0], 'GET', '/auth/session', { name: 'GET /auth/session', kind: 'auth', capture: true });
  check(sess, { 'session has a CSRF token and no token echo': (r) => r.json !== null && typeof r.json.csrfToken === 'string' && !r.res.body.includes(ctx.sessions.members[0].token) });
}
export function members(data) { memberJourney(withData(data), sessionFor(ctx.sessions.members)); }
export function eds(data) { edJourney(withData(data), sessionFor(ctx.sessions.eds)); }
export function admins(data) { adminJourney(withData(data), sessionFor(ctx.sessions.admins)); }

export const handleSummary = summaryHandler('smoke');

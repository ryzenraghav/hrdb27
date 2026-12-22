// FOCUSED: authentication and session handling under load (LOCAL or approved rehearsal only).
//   valid      GET /auth/session with valid synthetic sessions (resolve_session + profile, 2 DB calls)
//   forged     well-formed but unknown tokens: 401, still one DB lookup each (the cost of junk traffic)
//   malformed  a cookie that is not token-shaped: 401 without touching the database
//   origin     POST without Origin, and with a foreign Origin: 403 before any session work
//   csrf       POST with a valid session and Origin but no CSRF header: 403 csrf_failed
//   google     POST /auth/google with a malformed credential: 401, rejected before any network call
//              (a real Google sign-in cannot be load-tested: it needs Google-issued ID tokens)
//   logout     at the end: logout ends one spare session; logout-all ends every session of the
//              reserved auth user (never a workload session). run.ps1 mints fresh sessions first.
// Note: HRDB has no rate limit on sign-in or on unauthenticated requests (only CSV import is limited).
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { loadTarget, verifyTarget, PROFILE } from '../lib/config.js';
import { request, errorCode } from '../lib/http.js';
import { SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';
import exec from 'k6/execution';

const ctx = loadTarget('auth', { allowed: ['local', 'rehearsal'] });
const D = PROFILE === 'full' ? '3m' : '45s';
const rate = (r, execName, extra) => Object.assign({ executor: 'constant-arrival-rate', rate: r, timeUnit: '1s', duration: D, preAllocatedVUs: 10, maxVUs: 60, exec: execName }, extra || {});
const revoked = new Counter('sessions_revoked');

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    valid: rate(20, 'valid'),
    forged: rate(10, 'forged'),
    malformed: rate(10, 'malformed'),
    origin: rate(4, 'origin'),
    csrf: rate(4, 'csrf'),
    google: rate(2, 'google'),
    logout: { executor: 'per-vu-iterations', vus: 1, iterations: 1, exec: 'logout', startTime: PROFILE === 'full' ? '3m10s' : '50s', maxDuration: '1m' },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    'http_req_duration{case:valid}': ['p(95)<250'],
    'http_req_duration{case:forged}': ['p(95)<250'],
    'http_req_duration{case:malformed}': ['p(95)<50'],
    'http_req_duration{case:origin}': ['p(95)<50'],
    'http_req_duration{case:csrf}': ['p(95)<250'],
    'http_req_duration{case:google}': ['p(95)<100'],
    'http_req_duration{case:logout}': ['max>=0'],
    sessions_revoked: ['count>=6'],
  },
};

export function setup() {
  verifyTarget(ctx);
  const spare = ctx.sessions.authSpares[0];
  const r = request(ctx, spare, 'GET', '/auth/session', { name: 'setup: spare session', kind: 'setup', expect: [200, 401] });
  if (r.res.status !== 200) exec.test.abort('the auth test\'s spare sessions were already revoked by an earlier run: mint again first (run.ps1 does this)');
  return {};
}

const anyOf = (list) => list[Math.floor(Math.random() * list.length)];
const randomToken = () => { let s = ''; const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'; for (let i = 0; i < 43; i += 1) s += a[Math.floor(Math.random() * 64)]; return s; };

export function valid() {
  const s = anyOf(ctx.sessions.members.concat(ctx.sessions.eds));
  const r = request(ctx, s, 'GET', '/auth/session', { name: 'GET /auth/session', kind: 'auth', tags: { case: 'valid' } });
  check(r.res, { 'valid session: 200': (x) => x.status === 200 });
}
export function forged() {
  const r = request(ctx, null, 'GET', '/api/contacts', { name: 'GET /api/contacts (forged session)', kind: 'auth', expect: [401], cookie: `${ctx.cookieName}=${randomToken()}`, tags: { case: 'forged' } });
  check(r.res, { 'forged session: 401': (x) => x.status === 401 });
}
export function malformed() {
  const r = request(ctx, null, 'GET', '/api/contacts', { name: 'GET /api/contacts (malformed cookie)', kind: 'auth', expect: [401], cookie: `${ctx.cookieName}=not-a-token`, tags: { case: 'malformed' } });
  check(r.res, { 'malformed cookie: 401': (x) => x.status === 401 });
}
export function origin() {
  const s = anyOf(ctx.sessions.members);
  const none = request(ctx, s, 'POST', '/api/contacts', { name: 'POST /api/contacts (no Origin)', kind: 'auth', expect: [403], origin: null, body: {}, capture: true, tags: { case: 'origin' } });
  check(none, { 'no Origin: 403 origin_not_allowed': (x) => x.res.status === 403 && errorCode(x) === 'origin_not_allowed' });
  const foreign = request(ctx, s, 'POST', '/api/contacts', { name: 'POST /api/contacts (foreign Origin)', kind: 'auth', expect: [403], origin: 'https://evil.example', body: {}, capture: true, tags: { case: 'origin' } });
  check(foreign, { 'foreign Origin: 403 origin_not_allowed': (x) => x.res.status === 403 && errorCode(x) === 'origin_not_allowed' });
}
export function csrf() {
  const s = anyOf(ctx.sessions.admins);
  const r = request(ctx, s, 'POST', '/api/hr-pitch', { name: 'POST /api/hr-pitch (no CSRF)', kind: 'auth', expect: [403], csrf: false, body: { sectionTitle: 'x', body: 'x' }, capture: true, tags: { case: 'csrf' } });
  check(r, { 'no CSRF header: 403 csrf_failed, nothing written': (x) => x.res.status === 403 && errorCode(x) === 'csrf_failed' });
}
export function google() {
  const r = request(ctx, null, 'POST', '/auth/google', { name: 'POST /auth/google (malformed credential)', kind: 'auth', expect: [401], body: { credential: 'not-a-google-id-token' }, capture: true, tags: { case: 'google' } });
  check(r, { 'malformed Google credential: 401 invalid_google_token': (x) => x.res.status === 401 && errorCode(x) === 'invalid_google_token' });
}
export function logout() {
  const [one, two, three] = ctx.sessions.authSpares;
  const out = request(ctx, one, 'POST', '/auth/logout', { name: 'POST /auth/logout', kind: 'auth', expect: [204], tags: { case: 'logout' } });
  check(out.res, { 'logout: 204': (x) => x.status === 204 });
  if (out.res.status === 204) revoked.add(1);
  const after = request(ctx, one, 'GET', '/auth/session', { name: 'GET /auth/session (after logout)', kind: 'auth', expect: [401], tags: { case: 'logout' } });
  check(after.res, { 'logged-out session: 401': (x) => x.status === 401 });
  const all = request(ctx, two, 'POST', '/auth/logout-all', { name: 'POST /auth/logout-all', kind: 'auth', capture: true, tags: { case: 'logout' } });
  check(all, { 'logout-all: 200 and every other session of that user revoked': (x) => x.res.status === 200 && x.json && x.json.revokedSessions >= 5 });
  if (all.json && all.json.revokedSessions) revoked.add(all.json.revokedSessions);
  const gone = request(ctx, three, 'GET', '/auth/session', { name: 'GET /auth/session (after logout-all)', kind: 'auth', expect: [401], tags: { case: 'logout' } });
  check(gone.res, { 'other session after logout-all: 401': (x) => x.status === 401 });
}

export const handleSummary = summaryHandler('auth', (data) => {
  const out = {};
  for (const c of ['valid', 'forged', 'malformed', 'origin', 'csrf', 'google']) {
    const m = data.metrics[`http_req_duration{case:${c}}`];
    if (m) out[c] = `p95 ${m.values['p(95)'].toFixed(1)} ms over ${m.values.count} requests`;
  }
  out['sessions revoked by logout tests'] = data.metrics.sessions_revoked ? data.metrics.sessions_revoked.values.count : 0;
  out['finding'] = 'No rate limit exists on sign-in or unauthenticated requests; forged tokens cost one database lookup each.';
  return out;
});

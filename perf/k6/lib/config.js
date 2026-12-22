// Target selection and the PRODUCTION GUARD for every k6 script in this suite.
//
// Layers (any one of them stops a run that could reach production):
//   1. TARGET must be 'local' (the throwaway environment of tools/local-env.sh) or 'rehearsal'
//      (a disposable VM: refused until HRDB_REHEARSAL_APPROVED=yes, and not validated yet).
//      'prod-smoke' is accepted only by scenarios/prod-smoke.js, which is GET-only and 1 VU.
//   2. The base URL comes from the run's state file (HRDB_PERF_STATE), not from the command line.
//      A BASE_URL that differs is refused. Local means http://127.0.0.1:<port> on the state's port;
//      port 3000 (the production backend port, reachable through an SSH tunnel) and the PostgreSQL
//      ports are refused.
//   3. Any host listed in config/production-hosts.json is refused.
//   4. At run time, setup() checks /health/ready (production's Caddy answers 404 there) and that
//      sample synthetic sessions resolve to seedtest.*@svce.ac.in users. Those sessions are minted
//      only in throwaway databases, so even a mis-pointed run cannot sign in to production.
import http from 'k6/http';
import exec from 'k6/execution';

const DENY = JSON.parse(open('../config/production-hosts.json'));
export const TARGET = (__ENV.TARGET || 'local').toLowerCase();
export const PROFILE = (__ENV.PROFILE || 'full').toLowerCase();
if (!['full', 'short'].includes(PROFILE)) throw new Error(`PROFILE must be full or short (got ${PROFILE})`);

export function parseUrl(u) {
  const m = /^(https?):\/\/(\[[^\]]+\]|[^/:?#]+)(?::(\d+))?(\/[^?#]*)?$/i.exec(String(u || ''));
  if (m === null) throw new Error('GUARD: the base URL must look like http(s)://host[:port] with no query');
  const scheme = m[1].toLowerCase();
  return { scheme, host: m[2].toLowerCase().replace(/^\[|\]$/g, ''), port: m[3] ? Number(m[3]) : (scheme === 'https' ? 443 : 80) };
}

const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];
export function isProductionHost(host) {
  const h = host.toLowerCase().replace(/\.$/, '');
  return DENY.hosts.some((d) => {
    const e = d.toLowerCase();
    return e.startsWith('.') ? h === e.slice(1) || h.endsWith(e) : h === e;
  });
}

function refuse(msg) {
  throw new Error(`GUARD: ${msg}. Nothing was sent. See perf/k6/README.md, "Safety".`);
}

/**
 * Resolves and checks the target for a script. `allowed` lists the TARGET values the script accepts.
 * Returns { target, baseUrl, origin, sessions: {all, members, eds, admins, reserved...}, writes }.
 */
export function loadTarget(script, { allowed = ['local'] } = {}) {
  if (TARGET === 'prod-smoke' || TARGET === 'production' || TARGET === 'prod') {
    refuse(`${script} never runs against production (TARGET=${TARGET}); only scenarios/prod-smoke.js may, read-only`);
  }
  if (!allowed.includes(TARGET)) refuse(`${script} accepts TARGET ${allowed.join(' or ')}, not '${TARGET}'`);
  if (TARGET === 'rehearsal' && __ENV.HRDB_REHEARSAL_APPROVED !== 'yes') {
    refuse('the rehearsal target needs the owner\'s approval first (HRDB_REHEARSAL_APPROVED=yes)');
  }
  const statePath = __ENV.HRDB_PERF_STATE;
  if (!statePath) refuse('HRDB_PERF_STATE is not set (the state.json written by tools/local-env.sh up)');
  const state = JSON.parse(open(statePath));
  const wantMarker = TARGET === 'local' ? 'hrdb-perf-local-v1' : 'hrdb-perf-rehearsal-v1';
  if (state.marker !== wantMarker) refuse(`the state file is not a ${TARGET} perf environment`);
  if (__ENV.BASE_URL && __ENV.BASE_URL.replace(/\/$/, '') !== state.baseUrl) refuse('BASE_URL differs from the environment\'s own URL');

  const url = parseUrl(state.baseUrl);
  if (isProductionHost(url.host)) refuse(`${url.host} is listed as production`);
  if (TARGET === 'local') {
    if (url.scheme !== 'http' || !LOOPBACK.includes(url.host)) refuse('the local target must be http on 127.0.0.1');
    if (DENY.refusedLoopbackPorts.includes(url.port)) refuse(`port ${url.port} is refused (3000 may be an SSH tunnel to production)`);
    if (url.port !== state.appPort) refuse('the port is not this environment\'s backend port');
  } else {
    if (url.scheme !== 'https') refuse('the rehearsal target must be https');
    if (!__ENV.HRDB_REHEARSAL_HOST || __ENV.HRDB_REHEARSAL_HOST.toLowerCase() !== url.host) refuse('HRDB_REHEARSAL_HOST must name the rehearsal host exactly');
  }

  const raw = JSON.parse(open(state.sessionsFile));
  if (raw.marker !== state.marker || raw.baseUrl !== state.baseUrl) refuse('the sessions file belongs to another environment');
  const all = raw.sessions; // ~100 small objects: no need for a SharedArray
  const sessions = {
    all,
    members: all.filter((s) => s.role === 'member' && s.reserved === null),
    eds: all.filter((s) => s.role === 'ed'),
    admins: all.filter((s) => s.role === 'admin'),
    rateLimitUser: all.find((s) => s.reserved === 'ratelimit' && !s.spare),
    authUser: all.find((s) => s.reserved === 'auth' && !s.spare),
    authSpares: all.filter((s) => s.reserved === 'auth' && s.spare),
  };
  return {
    target: TARGET,
    script,
    baseUrl: state.baseUrl,
    origin: state.origin,
    cookieName: '__Host-hrdb_session',
    readOnly: false,
    writes: (__ENV.WRITES || 'on') === 'on',
    sessions,
  };
}

/** setup(): stop the whole test unless the target is demonstrably the synthetic environment. */
export function verifyTarget(ctx) {
  const ready = http.get(`${ctx.baseUrl}/health/ready`, { tags: { name: 'guard: readiness', kind: 'guard' }, responseCallback: http.expectedStatuses(200) });
  let ok = ready.status === 200;
  try { ok = ok && JSON.parse(ready.body).status === 'ready'; } catch (e) { ok = false; }
  if (!ok) exec.test.abort(`GUARD: ${ctx.baseUrl}/health/ready did not answer 200 ready (got ${ready.status}); production answers 404 there`);
  // Warm the backend's connection pool (10 connections): opening a PostgreSQL connection costs about
  // 200-300 ms (SCRAM sign-in), and idle connections close after 30 s. The cold cost is reported by
  // the README's findings; the scenarios measure the warm system.
  http.batch(Array.from({ length: 12 }, () => ['GET', `${ctx.baseUrl}/health/ready`, null, { tags: { name: 'warm-up', kind: 'warmup' } }]));
  const sample = [ctx.sessions.admins[0], ctx.sessions.eds[0], ctx.sessions.members[0]];
  for (const s of sample) {
    const r = http.get(`${ctx.baseUrl}/auth/session`, {
      headers: { cookie: `${ctx.cookieName}=${s.token}` },
      tags: { name: 'guard: synthetic session', kind: 'guard' },
      responseCallback: http.expectedStatuses(200),
    });
    let email = '';
    try { email = JSON.parse(r.body).user.email; } catch (e) { email = ''; }
    if (r.status !== 200) exec.test.abort(`GUARD: a synthetic ${s.role} session was refused (${r.status}). Sessions expire after 2 h idle: run 'local-env.ps1 mint'`);
    if (!/^seedtest\..+@svce\.ac\.in$/.test(email)) exec.test.abort('GUARD: the session belongs to a non-synthetic user; stopping');
  }
}

/** The session a VU uses for its whole life (spread evenly over a pool). */
export function sessionFor(pool) {
  return pool[(exec.vu.idInTest - 1) % pool.length];
}

// HRDB k6 suite: mint SYNTHETIC sessions in the LOCAL THROWAWAY database (never production).
//
// The backend signs a user in by verifying a Google ID token and then calling
// hrdb_auth.login_google as hrdb_login. A load test cannot obtain Google tokens, so this script makes
// the same database call with a synthetic Google subject, exactly as tests/rehearsal/workflows.mjs
// does. It is only ever allowed against the throwaway cluster that local-env.sh created:
//   - the state file must carry the suite's marker, and the port must not be 5432 or 5433;
//   - host is always 127.0.0.1;
//   - every user must be a synthetic seedtest.*@svce.ac.in roster entry;
//   - each minted session is checked through the backend (/auth/session) before it is saved.
// On production a synthetic subject would be linked to (or conflict with) a real account, which is
// why these guards exist. Output: <PERF_ROOT>/secrets/sessions.json (tokens; never in the repository).
//
// Usage (from local-env.sh): PERF_STATE=<state.json> PGPASSFILE=<cluster pgpass> BACKEND_DIR=<backend> node mint-sessions.mjs
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { createRequire } from 'node:module';

const fail = (msg) => { console.error(`MINT|REFUSED|${msg}`); process.exit(2); };
const state = JSON.parse(readFileSync(process.env.PERF_STATE ?? fail('PERF_STATE is not set'), 'utf8'));
if (state.marker !== 'hrdb-perf-local-v1') fail('the state file is not the perf suite\'s');
if ([5432, 5433].includes(state.pgPort)) fail(`port ${state.pgPort} is a live PostgreSQL port`);
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(state.baseUrl) || state.appPort === 3000) fail('the backend must be this run\'s local one');
if (!process.env.PGPASSFILE) fail('PGPASSFILE (the throwaway cluster\'s password file) is not set');

const require = createRequire(`${process.env.BACKEND_DIR}/package.json`);
const pg = require('pg');

// The roster as the seed stored it: team|role|email|name (tests/db/seed/make_seed_inputs.py).
const roster = readFileSync(state.rosterFile, 'utf8').trim().split(/\r?\n/).map((line) => {
  const [team, role, email, name] = line.split('|');
  return { team, role: role.toLowerCase(), email: email.toLowerCase(), name };
});
if (roster.length !== 92) fail(`expected the 92-person synthetic roster, found ${roster.length}`);
for (const u of roster) if (!/^seedtest\.[a-z0-9.+]+@svce\.ac\.in$/.test(u.email)) fail('the roster holds a non-synthetic address');

const login = new pg.Client({ host: '127.0.0.1', port: state.pgPort, user: 'hrdb_login', database: 'hrdb27', application_name: 'hrdb-perf-mint' });
await login.connect();
// Belt and braces: this must be the throwaway cluster (no real users can exist there).
const sub = (email) => 'perf-synthetic-' + createHash('sha256').update(email).digest('hex').slice(0, 24);

async function mintOne(email) {
  const token = randomBytes(32).toString('base64url');
  const { rows: [r] } = await login.query(
    `SELECT outcome FROM hrdb_auth.login_google($1, $2, $3, make_interval(mins => 720), make_interval(mins => 120), 'hrdb-perf-k6', '127.0.0.1'::inet)`,
    [sub(email), email, createHash('sha256').update(token, 'utf8').digest()]);
  if (r.outcome !== 'ok') throw new Error(`sign-in outcome ${r.outcome}`);
  const csrf = createHmac('sha256', token).update('hrdb-csrf-v1').digest('base64url');
  const res = await fetch(`${state.baseUrl}/auth/session`, { headers: { cookie: `__Host-hrdb_session=${token}` } });
  if (res.status !== 200) throw new Error(`/auth/session answered ${res.status}`);
  const body = await res.json();
  if (body.user.email !== email || body.csrfToken !== csrf) throw new Error('the session does not match');
  return { token, csrf, id: body.user.id, teamId: body.user.teamId };
}

// Reserved accounts (kept out of the workload pools so the focused tests are repeatable):
//   t6.m14  rate-limit test (its import allowance is used only by rate-limit-import.js)
//   t6.m13  auth test (logout / logout-all revoke its spare sessions)
const RESERVED = { 'seedtest.t6.m14@svce.ac.in': 'ratelimit', 'seedtest.t6.m13@svce.ac.in': 'auth' };
const out = [];
let n = 0;
for (const u of roster) {
  const s = await mintOne(u.email);
  out.push({ email: u.email, role: u.role, team: u.team, id: s.id, teamId: s.teamId, reserved: RESERVED[u.email] ?? null, token: s.token, csrf: s.csrf, spare: false });
  n += 1;
}
// Spare sessions for the auth user: logout and logout-all end these, never the pool's sessions.
const authUser = roster.find((u) => RESERVED[u.email] === 'auth');
for (let i = 0; i < 6; i += 1) {
  const s = await mintOne(authUser.email);
  out.push({ email: authUser.email, role: authUser.role, team: authUser.team, id: s.id, teamId: s.teamId, reserved: 'auth', token: s.token, csrf: s.csrf, spare: true });
  n += 1;
}
await login.end();

writeFileSync(state.sessionsFile, JSON.stringify({ marker: state.marker, mintedAt: new Date().toISOString(), baseUrl: state.baseUrl, origin: state.origin, sessions: out }), { mode: 0o600 });
try { chmodSync(state.sessionsFile, 0o600); } catch { /* Windows: the folder is the user's own */ }
const count = (role) => out.filter((s) => s.role === role && !s.spare).length;
console.log(`MINT|OK|${n} sessions (${count('admin')} admins, ${count('ed')} EDs, ${count('member')} members, 6 spare for the auth test); tokens written outside the repository`);

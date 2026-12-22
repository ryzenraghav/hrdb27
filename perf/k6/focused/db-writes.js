// FOCUSED: database write paths under concurrency. WRITE-HEAVY: LOCAL or approved rehearsal only.
//   hot          8 VUs (the team's ED and an Admin) edit the SAME 3 contacts: optimistic locking must
//                answer 200 or 409 version_conflict, never a 500, a lost update or a deadlock
//   edits        members update their own contacts (status, follow-up, notes): 8/s
//   creates      members add contacts: 2/s
//   reassign     EDs move single contacts between their members: 1/s
//   transfers    EDs preview and commit 5-contact transfers: every 5 s (locks rows in id order)
//   lifecycle    an Admin deletes and restores contacts of members kept out of the other scenarios
//   pitch        an Admin creates, edits and deletes an HR pitch section
//   export       EDs export their team (each export writes an audit row): every 10 s
// Afterwards, run `local-env.ps1 db-stats` for deadlocks, lock waits and the slowest statements.
import { check } from 'k6';
import { Counter, Rate } from 'k6/metrics';
import { loadTarget, verifyTarget, PROFILE } from '../lib/config.js';
import { request } from '../lib/http.js';
import { STATUSES, NOTES, istDate, phoneFor, companyName } from '../lib/synthetic.js';
import { routeThresholds, SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';
import exec from 'k6/execution';

const ctx = loadTarget('db-writes', { allowed: ['local', 'rehearsal'] });
const D = PROFILE === 'full' ? '10m' : '2m';
const dbBusy = new Counter('db_busy_503');
const serverErrors = new Counter('server_errors_5xx');
const conflicts = new Rate('version_conflict_rate');
const arrival = (rate, execName, timeUnit) => ({ executor: 'constant-arrival-rate', rate, timeUnit: timeUnit || '1s', duration: D, preAllocatedVUs: 5, maxVUs: 40, exec: execName });

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  setupTimeout: '3m',
  scenarios: {
    hot: { executor: 'constant-vus', vus: 8, duration: D, exec: 'hot' },
    edits: arrival(8, 'edits'),
    creates: arrival(2, 'creates'),
    reassign: arrival(1, 'reassign'),
    transfers: arrival(1, 'transfers', '5s'),
    lifecycle: arrival(1, 'lifecycle', '2s'),
    pitch: arrival(1, 'pitch', '5s'),
    export: arrival(1, 'exportTeam', '10s'),
  },
  thresholds: Object.assign(routeThresholds({
    'PATCH /api/contacts/:id': 'p(95)<1000',
    'POST /api/contacts': 'p(95)<1000',
    'POST /api/contacts/transfers': 'p(95)<2000',
  }), {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    'http_req_duration{kind:write}': ['p(95)<1000', 'p(99)<3000'],
    db_busy_503: ['count<1'],
    server_errors_5xx: ['count<1'],
    version_conflict_rate: ['rate<1'],
    'http_req_duration{name:POST /api/contacts/:id/delete}': ['p(95)<1000'],
    'http_req_duration{name:POST /api/contacts/:id/restore}': ['p(95)<1000'],
    'http_req_duration{name:POST /api/hr-pitch}': ['max>=0'],
    'http_req_duration{name:DELETE /api/hr-pitch/:id}': ['max>=0'],
  }),
};

const LIFECYCLE_MEMBERS = 6; // the last 6 workload members belong to the delete/restore scenario only
const any = (list) => list[Math.floor(Math.random() * list.length)];

export function setup() {
  verifyTarget(ctx);
  const ids = {};
  const listOwn = (m) => {
    const r = request(ctx, m, 'GET', '/api/contacts?pageSize=100', { name: 'setup: list contacts', kind: 'setup', capture: true });
    return r.json && r.json.items ? r.json.items.map((c) => c.id) : [];
  };
  for (const m of ctx.sessions.members) ids[m.id] = listOwn(m);
  const hotOwner = ctx.sessions.members[0];
  return { runBlock: Math.floor(Math.random() * 1000), ids, hot: ids[hotOwner.id].slice(0, 3), hotTeam: hotOwner.teamId };
}

function track(res) {
  if (res.status === 503) dbBusy.add(1);
  if (res.status >= 500) serverErrors.add(1);
}

function edit(s, id, expectExtra) {
  const c = request(ctx, s, 'GET', `/api/contacts/${id}`, { name: 'GET /api/contacts/:id', capture: true, expect: [200].concat(expectExtra || []) });
  track(c.res);
  if (!c.json || !c.json.version) return null;
  const r = request(ctx, s, 'PATCH', `/api/contacts/${id}`, {
    name: 'PATCH /api/contacts/:id', expect: [200, 409].concat(expectExtra || []),
    body: { version: c.json.version, status: any(STATUSES), followUpDate: istDate(Math.floor(Math.random() * 20)), notes: any(NOTES) },
  });
  track(r.res);
  return r.res;
}

const workloadMembers = () => ctx.sessions.members.slice(0, ctx.sessions.members.length - LIFECYCLE_MEMBERS);
const lifecycleMembers = () => ctx.sessions.members.slice(ctx.sessions.members.length - LIFECYCLE_MEMBERS);

export function hot(data) {
  const editors = [ctx.sessions.eds.find((e) => e.teamId === data.hotTeam), ctx.sessions.admins[0]];
  const res = edit(editors[exec.vu.idInTest % 2], any(data.hot));
  if (res) {
    conflicts.add(res.status === 409);
    check(res, { 'hot contact: saved or version_conflict, never an error': (x) => x.status === 200 || x.status === 409 });
  }
}

export function edits(data) {
  const m = any(workloadMembers());
  const pool = data.ids[m.id];
  if (!pool.length) return;
  // A contact may have been moved to another member by the reassign/transfer scenarios: 404 then.
  const res = edit(m, any(pool), [404]);
  if (res) check(res, { 'member edit: saved, conflict or moved away': (x) => [200, 404, 409].includes(x.status) });
}

export function creates(data) {
  const m = any(workloadMembers());
  const n = data.runBlock * 1000000 + ((exec.vu.idInTest * 10000 + exec.scenario.iterationInTest) % 1000000);
  const r = request(ctx, m, 'POST', '/api/contacts', {
    name: 'POST /api/contacts', expect: [201, 409],
    body: { hrName: `Synthetic Write HR ${n}`, company: companyName(n), phone: phoneFor(7, n), email: `w${n}@corp.example.org`, status: any(STATUSES), followUpDate: istDate(7), notes: any(NOTES) },
  });
  track(r.res);
  check(r.res, { 'create: 201 (or 409 duplicate phone)': (x) => x.status === 201 || x.status === 409 });
}

function teamOf(ed) { return workloadMembers().filter((m) => m.teamId === ed.teamId); }

export function reassign(data) {
  const ed = any(ctx.sessions.eds);
  const team = teamOf(ed);
  if (team.length < 2) return;
  const from = any(team);
  const to = any(team.filter((m) => m.id !== from.id));
  const id = any(data.ids[from.id] || []);
  if (!id) return;
  const r = request(ctx, ed, 'POST', `/api/contacts/${id}/reassign`, { name: 'POST /api/contacts/:id/reassign', expect: [200, 404, 409, 422], body: { ownerId: to.id }, capture: true });
  track(r.res);
  check(r.res, { 'reassign: 200 (or the contact changed meanwhile)': (x) => [200, 404, 409, 422].includes(x.status) });
}

export function transfers() {
  const ed = any(ctx.sessions.eds);
  const list = request(ctx, ed, 'GET', `/api/contacts?teamId=${ed.teamId}&pageSize=50&sort=updatedAt&order=asc`, { name: 'GET /api/contacts', capture: true });
  if (!list.json || !list.json.items || list.json.items.length < 5) return;
  const picked = list.json.items.slice(0, 5);
  const owners = teamOf(ed).filter((m) => !picked.some((c) => c.ownerId === m.id));
  if (!owners.length) return;
  const to = any(owners);
  const body = { kind: 'selected', contactIds: picked.map((c) => c.id), toOwnerId: to.id };
  const p = request(ctx, ed, 'POST', '/api/contacts/transfers/preview', { name: 'POST /api/contacts/transfers/preview', kind: 'read', capture: true, body });
  track(p.res);
  if (p.res.status !== 200 || !p.json) return;
  const c = request(ctx, ed, 'POST', '/api/contacts/transfers', { name: 'POST /api/contacts/transfers', expect: [200, 409], body: Object.assign({}, body, { token: p.json.token }) });
  track(c.res);
  check(c.res, { 'transfer: committed or refused as stale (409)': (x) => x.status === 200 || x.status === 409 });
}

export function lifecycle(data) {
  const a = ctx.sessions.admins[1];
  const owner = any(lifecycleMembers());
  const id = any(data.ids[owner.id] || []);
  if (!id) return;
  const c = request(ctx, a, 'GET', `/api/contacts/${id}`, { name: 'GET /api/contacts/:id', capture: true, expect: [200, 404] });
  track(c.res);
  if (c.res.status !== 200 || !c.json) {
    // Deleted by an earlier iteration that did not get to restore it: restore it now.
    const r = request(ctx, a, 'POST', `/api/contacts/${id}/restore`, { name: 'POST /api/contacts/:id/restore', expect: [200, 404, 409], body: {} });
    track(r.res);
    return;
  }
  if (c.json.status === 'Blacklisted') return;
  const d = request(ctx, a, 'POST', `/api/contacts/${id}/delete`, { name: 'POST /api/contacts/:id/delete', expect: [200, 409], body: { version: c.json.version, reason: 'Synthetic: load test delete and restore' } });
  track(d.res);
  check(d.res, { 'delete: 200': (x) => x.status === 200 || x.status === 409 });
  if (d.res.status !== 200) return;
  const r = request(ctx, a, 'POST', `/api/contacts/${id}/restore`, { name: 'POST /api/contacts/:id/restore', body: {} });
  track(r.res);
  check(r.res, { 'restore: 200': (x) => x.status === 200 });
}

export function pitch() {
  const a = ctx.sessions.admins[0];
  const c = request(ctx, a, 'POST', '/api/hr-pitch', { name: 'POST /api/hr-pitch', expect: [201], capture: true, body: { sectionTitle: 'Synthetic load-test section', body: 'Synthetic body. '.repeat(20), displayOrder: 99 } });
  track(c.res);
  if (!c.json) return;
  const p = request(ctx, a, 'PATCH', `/api/hr-pitch/${c.json.id}`, { name: 'PATCH /api/hr-pitch/:id', body: { body: 'Synthetic body, edited. '.repeat(20) } });
  track(p.res);
  const d = request(ctx, a, 'DELETE', `/api/hr-pitch/${c.json.id}`, { name: 'DELETE /api/hr-pitch/:id', expect: [204] });
  track(d.res);
  check(d.res, { 'pitch create/edit/delete: 204 at the end': (x) => x.status === 204 });
}

export function exportTeam() {
  const ed = any(ctx.sessions.eds);
  const r = request(ctx, ed, 'POST', '/api/contacts/export', { name: 'POST /api/contacts/export', body: { scope: 'team' } });
  track(r.res);
  check(r.res, { 'export: 200': (x) => x.status === 200 });
}

export const handleSummary = summaryHandler('db-writes', (data) => ({
  'version conflicts on the hot contacts': data.metrics.version_conflict_rate ? `${(100 * data.metrics.version_conflict_rate.values.rate).toFixed(1)}% of edits` : 'n/a',
  '503 database_busy (lock timeouts)': data.metrics.db_busy_503 ? data.metrics.db_busy_503.values.count : 0,
  'server errors (5xx)': data.metrics.server_errors_5xx ? data.metrics.server_errors_5xx.values.count : 0,
  'next step': 'run local-env db-stats for deadlocks, lock waits and the slowest statements',
}));

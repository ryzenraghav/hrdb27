// Realistic HRDB journeys, modelled on what the frontend calls (frontend/src/api/*.ts, pages/*):
//   member: open the app (session, dashboard, follow-ups, team), browse and search own contacts,
//           open one with its history, sometimes update status/follow-up/notes, rarely add a contact.
//   ED:     team dashboard, team members, team contacts with filters, uploads, a contact and its
//           history; sometimes reassign, preview (rarely commit) a transfer, export the team.
//   Admin:  dashboard, all contacts (paging), audit log, users, teams, deleted contacts, uploads,
//           HR pitch; rarely edit a pitch section.
// Writes happen only when ctx.writes is true (always false for the read-only production smoke).
import { group, sleep, check } from 'k6';
import { Counter } from 'k6/metrics';
import exec from 'k6/execution';
import { request, errorCode } from './http.js';

// A member's contact can be reassigned or transferred by an ED between the member opening it and
// saving it; the database then refuses the edit (403 forbidden). Counted, not treated as a failure.
export const editLostRace = new Counter('edit_lost_to_reassignment');
import { STATUSES, NOTES, istDate, phoneFor, companyName } from './synthetic.js';

const rand = (a, b) => a + Math.random() * (b - a);
const chance = (p) => Math.random() < p;
const any = (list) => list[Math.floor(Math.random() * list.length)];
export const think = (ctx) => sleep(rand(ctx.think[0], ctx.think[1]));

const SEARCH_TERMS = ['Synthetic', 'Systems', 'Labs', 'HR 1', 'example', '900', 'Analytics'];
const ok = (r, what) => check(r.res, { [what]: (x) => x.status >= 200 && x.status < 300 });

function openApp(ctx, s) {
  ok(request(ctx, s, 'GET', '/auth/session', { name: 'GET /auth/session', kind: 'auth' }), 'session ok');
  ok(request(ctx, s, 'GET', '/api/dashboard', { name: 'GET /api/dashboard' }), 'dashboard ok');
}

function editContact(ctx, s, id) {
  const c = request(ctx, s, 'GET', `/api/contacts/${id}`, { name: 'GET /api/contacts/:id', capture: true });
  if (!c.json || !c.json.version) return;
  const r = request(ctx, s, 'PATCH', `/api/contacts/${id}`, {
    name: 'PATCH /api/contacts/:id', expect: [200, 403, 409], capture: true,
    body: { version: c.json.version, status: any(STATUSES), followUpDate: chance(0.8) ? istDate(Math.floor(rand(-3, 21))) : null, notes: any(NOTES) },
  });
  const lost = r.res.status === 403 && errorCode(r) === 'forbidden';
  if (lost) editLostRace.add(1);
  else if (r.res.status === 403) console.warn(`member edit refused: ${errorCode(r)}`);
  check(r.res, { 'edit saved, version conflict, or contact moved away': (x) => x.status === 200 || x.status === 409 || lost });
}

export function memberJourney(ctx, s) {
  let ids = [];
  group('member: open the app', () => {
    openApp(ctx, s);
    ok(request(ctx, s, 'GET', '/api/contacts?sort=followUpDate&order=asc&pageSize=20', { name: 'GET /api/contacts (follow-ups)' }), 'follow-ups ok');
    ok(request(ctx, s, 'GET', '/api/teams', { name: 'GET /api/teams' }), 'team ok');
  });
  think(ctx);
  group('member: browse contacts', () => {
    const list = request(ctx, s, 'GET', '/api/contacts?pageSize=50', { name: 'GET /api/contacts', capture: true });
    ok(list, 'contacts ok');
    if (list.json && list.json.items) ids = list.json.items.map((c) => c.id);
    if (chance(0.5)) ok(request(ctx, s, 'GET', `/api/contacts?q=${encodeURIComponent(any(SEARCH_TERMS))}&pageSize=50`, { name: 'GET /api/contacts (search)' }), 'search ok');
    if (chance(0.4)) ok(request(ctx, s, 'GET', `/api/contacts?status=${encodeURIComponent(any(STATUSES))}&pageSize=50`, { name: 'GET /api/contacts (filter)' }), 'filter ok');
    if (chance(0.3)) ok(request(ctx, s, 'GET', '/api/contacts?followUp=overdue&pageSize=50', { name: 'GET /api/contacts (filter)' }), 'overdue ok');
  });
  think(ctx);
  if (ids.length > 0) {
    const id = any(ids);
    group('member: open a contact', () => {
      ok(request(ctx, s, 'GET', `/api/contacts/${id}`, { name: 'GET /api/contacts/:id' }), 'contact ok');
      ok(request(ctx, s, 'GET', `/api/contacts/${id}/history`, { name: 'GET /api/contacts/:id/history' }), 'history ok');
    });
    think(ctx);
    if (ctx.writes && chance(0.4)) {
      group('member: update a contact', () => editContact(ctx, s, id));
      think(ctx);
    }
  }
  if (ctx.writes && chance(0.05)) {
    group('member: add a contact', () => {
      const n = (ctx.runBlock * 1000000) + ((exec.vu.idInTest * 1000 + exec.vu.iterationInScenario) % 1000000);
      const phone = phoneFor(7, n);
      const r = request(ctx, s, 'POST', '/api/contacts', {
        name: 'POST /api/contacts', expect: [201, 409],
        body: { hrName: `Synthetic New HR ${n}`, company: companyName(n), phone, email: `new${n}@corp.example.org`, status: 'Not contacted', notes: any(NOTES) },
      });
      check(r.res, { 'contact created (or duplicate phone)': (x) => x.status === 201 || x.status === 409 });
    });
    think(ctx);
  }
  if (chance(0.2)) ok(request(ctx, s, 'GET', '/api/hr-pitch', { name: 'GET /api/hr-pitch' }), 'pitch ok');
}

export function edJourney(ctx, s) {
  let contacts = [];
  let memberIds = [];
  group('ED: open the app', () => {
    openApp(ctx, s);
    ok(request(ctx, s, 'GET', '/api/teams', { name: 'GET /api/teams' }), 'team ok');
    const users = request(ctx, s, 'GET', `/api/users?teamId=${s.teamId}&pageSize=50`, { name: 'GET /api/users', capture: true });
    ok(users, 'users ok');
    if (users.json && users.json.items) memberIds = users.json.items.filter((u) => u.role === 'member' && u.isActive !== false).map((u) => u.id);
  });
  think(ctx);
  group('ED: team contacts', () => {
    const list = request(ctx, s, 'GET', `/api/contacts?teamId=${s.teamId}&pageSize=50`, { name: 'GET /api/contacts', capture: true });
    ok(list, 'team contacts ok');
    if (list.json && list.json.items) contacts = list.json.items;
    if (chance(0.6)) ok(request(ctx, s, 'GET', `/api/contacts?teamId=${s.teamId}&followUp=${any(['overdue', 'today', 'next7'])}&pageSize=50`, { name: 'GET /api/contacts (filter)' }), 'follow-up filter ok');
    if (chance(0.4) && memberIds.length) ok(request(ctx, s, 'GET', `/api/contacts?ownerId=${any(memberIds)}&pageSize=50`, { name: 'GET /api/contacts (filter)' }), 'owner filter ok');
    if (chance(0.3)) ok(request(ctx, s, 'GET', `/api/contacts?teamId=${s.teamId}&pageSize=50&page=2`, { name: 'GET /api/contacts' }), 'page 2 ok');
  });
  think(ctx);
  if (contacts.length > 0) {
    const c = any(contacts);
    group('ED: open a contact', () => {
      ok(request(ctx, s, 'GET', `/api/contacts/${c.id}`, { name: 'GET /api/contacts/:id' }), 'contact ok');
      ok(request(ctx, s, 'GET', `/api/contacts/${c.id}/history`, { name: 'GET /api/contacts/:id/history' }), 'history ok');
    });
    think(ctx);
  }
  if (chance(0.3)) ok(request(ctx, s, 'GET', '/api/uploads?pageSize=20', { name: 'GET /api/uploads' }), 'uploads ok');
  if (!ctx.writes || contacts.length < 3 || memberIds.length < 2) return;

  if (chance(0.15)) {
    group('ED: reassign a contact', () => {
      const c = any(contacts);
      const to = any(memberIds.filter((m) => m !== c.ownerId));
      const r = request(ctx, s, 'POST', `/api/contacts/${c.id}/reassign`, { name: 'POST /api/contacts/:id/reassign', body: { ownerId: to }, expect: [200, 404, 409] });
      check(r.res, { 'reassigned (or contact changed meanwhile)': (x) => [200, 404, 409].includes(x.status) });
    });
    think(ctx);
  }
  if (chance(0.10)) {
    group('ED: transfer contacts', () => {
      const picked = contacts.slice(0, 3).map((c) => c.id);
      const to = any(memberIds);
      const p = request(ctx, s, 'POST', '/api/contacts/transfers/preview', { name: 'POST /api/contacts/transfers/preview', kind: 'read', capture: true, body: { kind: 'selected', contactIds: picked, toOwnerId: to }, expect: [200, 404, 422] });
      check(p.res, { 'transfer preview answered': (x) => [200, 404, 422].includes(x.status) });
      if (p.res.status === 200 && p.json && chance(0.3)) {
        const body = { kind: 'selected', contactIds: picked, toOwnerId: to, token: p.json.token };
        if (p.json.reasonRequired) body.reason = 'Synthetic: workload rebalancing';
        const cmt = request(ctx, s, 'POST', '/api/contacts/transfers', { name: 'POST /api/contacts/transfers', body, expect: [200, 409] });
        check(cmt.res, { 'transfer committed (or stale)': (x) => x.status === 200 || x.status === 409 });
      }
    });
    think(ctx);
  }
  if (chance(0.05)) {
    group('ED: export team', () => ok(request(ctx, s, 'POST', '/api/contacts/export', { name: 'POST /api/contacts/export', body: { scope: 'team' } }), 'export ok'));
    think(ctx);
  }
}

export function adminJourney(ctx, s) {
  group('Admin: open the app', () => {
    openApp(ctx, s);
    ok(request(ctx, s, 'GET', '/api/teams', { name: 'GET /api/teams' }), 'teams ok');
  });
  think(ctx);
  group('Admin: all contacts', () => {
    ok(request(ctx, s, 'GET', '/api/contacts?pageSize=50', { name: 'GET /api/contacts' }), 'all contacts ok');
    ok(request(ctx, s, 'GET', `/api/contacts?pageSize=50&page=${1 + Math.floor(rand(1, 60))}`, { name: 'GET /api/contacts' }), 'deep page ok');
    if (chance(0.5)) ok(request(ctx, s, 'GET', `/api/contacts?q=${encodeURIComponent(any(SEARCH_TERMS))}&pageSize=50`, { name: 'GET /api/contacts (search)' }), 'search ok');
    if (chance(0.4)) ok(request(ctx, s, 'GET', `/api/contacts?sort=${any(['company', 'hrName', 'followUpDate', 'status'])}&order=asc&pageSize=50`, { name: 'GET /api/contacts (filter)' }), 'sorted ok');
  });
  think(ctx);
  group('Admin: oversight', () => {
    ok(request(ctx, s, 'GET', '/api/audit-log?pageSize=50', { name: 'GET /api/audit-log' }), 'audit ok');
    ok(request(ctx, s, 'GET', '/api/users?pageSize=50', { name: 'GET /api/users' }), 'users ok');
    if (chance(0.5)) ok(request(ctx, s, 'GET', '/api/contacts/deleted?pageSize=50', { name: 'GET /api/contacts/deleted' }), 'deleted ok');
    if (chance(0.5)) ok(request(ctx, s, 'GET', '/api/uploads?pageSize=20', { name: 'GET /api/uploads' }), 'uploads ok');
  });
  think(ctx);
  const pitch = request(ctx, s, 'GET', '/api/hr-pitch', { name: 'GET /api/hr-pitch', capture: ctx.writes });
  ok(pitch, 'pitch ok');
  if (ctx.writes && chance(0.05) && pitch.json && pitch.json.items && pitch.json.items.length) {
    const sec = any(pitch.json.items);
    ok(request(ctx, s, 'PATCH', `/api/hr-pitch/${sec.id}`, { name: 'PATCH /api/hr-pitch/:id', body: { displayOrder: sec.displayOrder } }), 'pitch edit ok');
  }
  think(ctx);
}

/**
 * One request picked by the production traffic mix (used by the stress test, where the arrival
 * rate, not think time, sets the load). Weights: members' reads dominate, then ED and Admin pages.
 */
export function mixedRequest(ctx, data) {
  const r = Math.random() * 100;
  const m = any(ctx.sessions.members);
  if (r < 18) return request(ctx, m, 'GET', '/api/dashboard', { name: 'GET /api/dashboard' });
  if (r < 40) return request(ctx, m, 'GET', '/api/contacts?pageSize=50', { name: 'GET /api/contacts' });
  if (r < 46) return request(ctx, m, 'GET', `/api/contacts?q=${encodeURIComponent(any(SEARCH_TERMS))}&pageSize=50`, { name: 'GET /api/contacts (search)' });
  if (r < 58) {
    const pool = data.contactIds[m.id];
    if (pool && pool.length) return request(ctx, m, 'GET', `/api/contacts/${any(pool)}`, { name: 'GET /api/contacts/:id' });
    return request(ctx, m, 'GET', '/api/contacts?pageSize=20', { name: 'GET /api/contacts' });
  }
  if (r < 64) {
    const pool = data.contactIds[m.id];
    if (pool && pool.length) return request(ctx, m, 'GET', `/api/contacts/${any(pool)}/history`, { name: 'GET /api/contacts/:id/history' });
    return request(ctx, m, 'GET', '/api/hr-pitch', { name: 'GET /api/hr-pitch' });
  }
  if (r < 74) return request(ctx, m, 'GET', '/auth/session', { name: 'GET /auth/session', kind: 'auth' });
  if (r < 78) return request(ctx, m, 'GET', '/api/hr-pitch', { name: 'GET /api/hr-pitch' });
  const ed = any(ctx.sessions.eds);
  if (r < 84) return request(ctx, ed, 'GET', `/api/contacts?teamId=${ed.teamId}&pageSize=50`, { name: 'GET /api/contacts' });
  if (r < 87) return request(ctx, ed, 'GET', '/api/dashboard', { name: 'GET /api/dashboard' });
  const a = any(ctx.sessions.admins);
  if (r < 90) return request(ctx, a, 'GET', '/api/dashboard', { name: 'GET /api/dashboard' });
  if (r < 93) return request(ctx, a, 'GET', `/api/contacts?pageSize=50&page=${1 + Math.floor(rand(1, 60))}`, { name: 'GET /api/contacts' });
  if (r < 95) return request(ctx, a, 'GET', '/api/audit-log?pageSize=50', { name: 'GET /api/audit-log' });
  if (!ctx.writes || r < 97) return request(ctx, null, 'GET', '/health/ready', { name: 'GET /health/ready', kind: 'health' });
  // 3%: a member's status update (the most common write).
  const pool = data.contactIds[m.id];
  if (pool && pool.length) {
    const id = any(pool);
    const c = request(ctx, m, 'GET', `/api/contacts/${id}`, { name: 'GET /api/contacts/:id', capture: true });
    if (c.json && c.json.version) {
      return request(ctx, m, 'PATCH', `/api/contacts/${id}`, { name: 'PATCH /api/contacts/:id', expect: [200, 409], body: { version: c.json.version, status: any(STATUSES) } });
    }
  }
  return request(ctx, m, 'GET', '/api/dashboard', { name: 'GET /api/dashboard' });
}

/** setup(): each workload member's own contact ids (for detail and history requests without listing first). */
export function collectContactIds(ctx, perMember = 40) {
  const out = {};
  for (const m of ctx.sessions.members) {
    const r = request(ctx, m, 'GET', `/api/contacts?pageSize=${perMember}`, { name: 'setup: list contacts', kind: 'setup', capture: true });
    out[m.id] = r.json && r.json.items ? r.json.items.map((c) => c.id) : [];
  }
  return out;
}

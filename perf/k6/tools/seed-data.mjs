// HRDB k6 suite: load a realistic SYNTHETIC data set into the LOCAL THROWAWAY backend, through the
// real API (CSV import, edits, deletions, pitch), using the sessions minted by mint-sessions.mjs.
//   ~3,400 contacts (25-55 per member), statuses and follow-up dates spread like a placement season,
//   ~3% soft-deleted by EDs, a few Blacklisted by an Admin, 6 HR pitch sections, 84 upload records.
// Refuses anything but this run's local backend (state marker, 127.0.0.1, never port 3000).
// Usage (from local-env.sh): PERF_STATE=<state.json> node seed-data.mjs
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { prng, contactRow, phoneFor, toCsv, weightedStatus, istDate, NOTES, pick } from '../lib/synthetic.js';

const fail = (msg) => { console.error(`SEED|REFUSED|${msg}`); process.exit(2); };
const state = JSON.parse(readFileSync(process.env.PERF_STATE ?? fail('PERF_STATE is not set'), 'utf8'));
if (state.marker !== 'hrdb-perf-local-v1') fail('not the perf suite state file');
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(state.baseUrl) || state.appPort === 3000) fail('the backend must be this run\'s local one');
const { sessions } = JSON.parse(readFileSync(state.sessionsFile, 'utf8'));
const people = sessions.filter((s) => !s.spare);
const members = people.filter((s) => s.role === 'member');
const eds = people.filter((s) => s.role === 'ed');
const admins = people.filter((s) => s.role === 'admin');

let calls = 0;
async function api(s, method, path, body) {
  calls += 1;
  const headers = { cookie: `__Host-hrdb_session=${s.token}` };
  if (method !== 'GET') { headers.origin = state.origin; headers['x-csrf-token'] = s.csrf; }
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(state.baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* empty */ }
  if (res.status >= 400) throw new Error(`${method} ${path.split('?')[0].replace(/[0-9a-f-]{36}/g, ':id')} -> ${res.status} ${json?.error?.code ?? ''}`);
  return json;
}
async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < items.length) { const item = items[i++]; await fn(item); } }));
}
async function listAll(s, query) {
  const out = [];
  for (let page = 1; ; page += 1) {
    const r = await api(s, 'GET', `/api/contacts?pageSize=100&page=${page}${query}`);
    out.push(...r.items);
    if (page >= r.page.totalPages) return out;
  }
}

const started = Date.now();
// 1. Imports: each member uploads their own list (2 of their 30 import allowances); the rate-limit
//    member's list is uploaded by an Admin so that member's allowance stays untouched.
let imported = 0;
const jobs = members.map((m, idx) => ({ m, idx }));
await pool(jobs, 6, async ({ m, idx }) => {
  const rnd = prng(1000 + idx);
  const n = 25 + Math.floor(rnd() * 31);
  const rows = Array.from({ length: n }, (_, j) => contactRow(rnd, idx * 1000 + j, phoneFor(9, 100000000 + idx * 1000 + j)));
  const file = { csv: toCsv(rows), fileName: `synthetic-${idx}.csv` };
  const actor = m.reserved === 'ratelimit' ? admins[0] : m;
  const extra = m.reserved === 'ratelimit' ? { forMemberId: m.id } : {};
  const preview = await api(actor, 'POST', '/api/contacts/import/preview', { ...file, ...extra });
  const done = await api(actor, 'POST', '/api/contacts/import', { ...file, ...extra, token: preview.token, importKey: randomUUID() });
  imported += done.rowsAdded;
});
console.log(`SEED|imports|${imported} contacts for ${members.length} members`);

// 2. Members work their lists: about 65% have a status, follow-up date and a note.
let edited = 0;
await pool(members, 8, async (m) => {
  const rnd = prng(5000 + members.indexOf(m));
  const mine = await listAll(m, '');
  for (const c of mine) {
    if (rnd() > 0.65) continue;
    const r = rnd();
    const followUpDate = r < 0.2 ? null : istDate(Math.floor(rnd() * 45) - 15);
    await api(m, 'PATCH', `/api/contacts/${c.id}`, { version: c.version, status: weightedStatus(rnd), followUpDate, notes: pick(rnd, NOTES) });
    edited += 1;
  }
});
console.log(`SEED|edits|${edited} contacts updated by their owners`);

// 3. EDs remove about 3% of their team's contacts (soft deletion, with a reason).
let deleted = 0;
await pool(eds, 6, async (ed) => {
  const rnd = prng(7000 + eds.indexOf(ed));
  const team = await listAll(ed, `&teamId=${ed.teamId}`);
  for (const c of team) {
    if (rnd() > 0.03) continue;
    await api(ed, 'POST', `/api/contacts/${c.id}/delete`, { version: c.version, reason: 'Synthetic: duplicate lead from another drive' });
    deleted += 1;
  }
});
console.log(`SEED|deletions|${deleted} contacts soft-deleted by EDs`);

// 4. An Admin blacklists a few contacts (admin-only status) and writes the HR pitch.
const all = await listAll(admins[0], '&status=Called%20declined');
for (const c of all.slice(0, 12)) {
  await api(admins[0], 'PATCH', `/api/contacts/${c.id}`, { version: c.version, status: 'Blacklisted' });
}
const para = 'Synthetic pitch text: introduce the placement cell, the batch strength, the departments and the '
  + 'interview logistics, then confirm the preferred dates and the number of rounds. ';
const sections = ['Opening', 'About the institution', 'Batch and departments', 'Logistics', 'Past recruiters', 'Closing'];
for (let i = 0; i < sections.length; i += 1) {
  await api(admins[1], 'POST', '/api/hr-pitch', { sectionTitle: `Synthetic: ${sections[i]}`, body: para.repeat(4), displayOrder: i + 1 });
}
const total = (await api(admins[0], 'GET', '/api/contacts?pageSize=1')).page.total;
console.log(`SEED|done|${total} active contacts, ${Math.min(all.length, 12)} blacklisted, ${sections.length} pitch sections, ${calls} API calls in ${Math.round((Date.now() - started) / 1000)} s`);

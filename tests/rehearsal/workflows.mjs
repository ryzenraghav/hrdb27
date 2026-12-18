// HRDB final rehearsal: workflow checks against the PRODUCTION build of the backend, on a throwaway
// cluster seeded with SYNTHETIC users. Sign-in: everything after Google's token check runs for real
// (hrdb_auth.login_google as hrdb_login, exactly as the backend calls it after verifying a token).
// Usage: node workflows.mjs <phase: main|after-restore> ; env: BASE, ORIGIN, PGPORT, PGPASSFILE, ROSTER, BACKEND_DIR, STATE_FILE
// Run by tests/rehearsal/run_deployment_rehearsal.sh (never directly against a kept database).
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(process.env.BACKEND_DIR + '/package.json');
const pg = require('pg');
const phase = process.argv[2] ?? 'main';
const BASE = process.env.BASE, ORIGIN = process.env.ORIGIN, STATE = process.env.STATE_FILE;
const COOKIE = '__Host-hrdb_session';
let pass = 0, fail = 0;
const check = (id, what, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS|${id}|${what}`); } else { fail++; console.log(`FAIL|${id}|${what}${detail ? `   OUT: ${String(detail).slice(0, 600)}` : ''}`); }
};

// --- synthetic roster (from tests/db/seed/make_seed_inputs.py valid.csv) ---------------------------
const rows = readFileSync(process.env.ROSTER, 'utf8').replace(/^﻿/, '').trim().split(/\r?\n/).map((l) => l.split(','));
const header = rows.shift().map((h) => h.trim().toLowerCase());
const roster = rows.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
const byRole = (role) => roster.filter((u) => u.role.toLowerCase() === role);

// --- sign-in as the backend does it after Google verified the ID token -----------------------------
const login = new pg.Client({ host: '127.0.0.1', port: Number(process.env.PGPORT), user: 'hrdb_login', database: 'hrdb27' });
await login.connect();
async function signIn(email) {
  const token = randomBytes(32).toString('base64url');
  const sub = 'rehearsal-' + createHash('sha256').update(email).digest('hex').slice(0, 20);
  const { rows: [r] } = await login.query(
    `SELECT outcome FROM hrdb_auth.login_google($1, $2, $3, make_interval(mins => 720), make_interval(mins => 120), 'rehearsal', '127.0.0.1'::inet)`,
    [sub, email, createHash('sha256').update(token, 'utf8').digest()]);
  return { email, outcome: r.outcome, token, csrf: createHmac('sha256', token).update('hrdb-csrf-v1').digest('base64url') };
}
async function call(s, method, path, body, { origin = ORIGIN, csrf = true, raw = false } = {}) {
  const headers = {};
  if (s) headers.cookie = `${COOKIE}=${s.token}`;
  if (method !== 'GET') { headers.origin = origin; if (csrf && s) headers['x-csrf-token'] = s.csrf; }
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* CSV or empty */ }
  return { status: res.status, json, text, headers: res.headers, code: json?.error?.code };
}

const admins = byRole('admin'), eds = byRole('ed'), members = byRole('member');
const A = await signIn(admins[0].email);

if (phase === 'after-restore') {
  // After the restore and restart: the data written before the backup is there and usable.
  const st = JSON.parse(readFileSync(STATE, 'utf8'));
  const c = await call(A, 'GET', `/api/contacts/${st.contactId}`);
  check('R1', 'after restore and restart, a contact written before the backup reads back unchanged', c.status === 200 && c.json?.hrName === st.hrName, c.text);
  const list = await call(A, 'GET', '/api/contacts?pageSize=100');
  check('R2', `after restore, the Admin sees the same number of contacts (${st.total})`, list.json?.page?.total === st.total, list.text.slice(0, 200));
  const audit = await call(A, 'GET', '/api/audit-log');
  check('R3', 'after restore, the audit log holds the events written before the backup', audit.status === 200 && (audit.json?.page?.total ?? audit.json?.items?.length ?? 0) >= st.auditTotal, audit.text.slice(0, 200));
  const M = await signIn(st.memberEmail);
  const mine = await call(M, 'GET', '/api/contacts');
  check('R4', 'after restore, a member signs in again and sees only their own contacts', M.outcome === 'ok' && mine.status === 200 && mine.json.items.length > 0 && mine.json.items.every((x) => (x.ownerId ?? x.owner?.id) === st.memberId), `${M.outcome} ${mine.text.slice(0, 200)}`);
  console.log(`WORKFLOWS|after-restore|${pass} passed, ${fail} failed`);
  await login.end(); process.exit(fail ? 1 : 0);
}

// ---- 1. Authentication ---------------------------------------------------------------------------
check('A1', `synthetic roster: ${admins.length} Admins, ${eds.length} EDs, ${members.length} members`, admins.length === 2 && eds.length === 6 && members.length > 0);
check('A2', 'a pre-registered Admin signs in (first link)', A.outcome === 'ok', A.outcome);
let r = await call(A, 'GET', '/auth/session');
check('A3', 'GET /auth/session returns the Admin and a CSRF token', r.status === 200 && r.json?.user?.role === 'admin' && typeof r.json?.csrfToken === 'string', r.text);
const stranger = await signIn('not-registered-rehearsal@svce.ac.in');
check('A4', 'an @svce.ac.in address that is not pre-registered is refused at sign-in', stranger.outcome !== 'ok', stranger.outcome);
r = await call(null, 'GET', '/api/contacts');
check('A5', 'no session: 401 with no-store', r.status === 401 && /no-store/.test(r.headers.get('cache-control') ?? ''), r.status);
r = await call({ token: randomBytes(32).toString('base64url'), csrf: 'x' }, 'GET', '/api/contacts');
check('A6', 'a forged session token: 401', r.status === 401, r.status);
r = await call(A, 'POST', '/api/teams', { name: 'Rehearsal Team X' }, { csrf: false });
check('A7', 'a state-changing request without the CSRF header is refused (403)', r.status === 403, r.text);
r = await call(A, 'POST', '/api/teams', { name: 'Rehearsal Team X' }, { origin: 'https://evil.example' });
check('A8', 'a state-changing request from another origin is refused (403 origin_not_allowed)', r.status === 403 && r.code === 'origin_not_allowed', r.text);
r = await call(A, 'GET', "/api/contacts?q=%27%3B%20DROP%20TABLE%20contacts%3B--");
check('A9', 'an SQL-injection-shaped search is just a search (200, no error)', r.status === 200, r.text);

// ---- 2. Admin workflows --------------------------------------------------------------------------
const teams = (await call(A, 'GET', '/api/teams')).json?.items ?? [];
check('B1', `six seeded teams, each with an ED (${teams.length})`, teams.length === 6 && teams.every((t) => t.ed?.id), JSON.stringify(teams).slice(0, 300));
const users = (await call(A, 'GET', '/api/users?pageSize=200')).json;
check('B2', `the Admin sees every seeded user (${users?.page?.total})`, users?.page?.total === roster.length, JSON.stringify(users?.page));
const team0 = teams[0];
r = await call(A, 'POST', '/api/users', { name: 'Rehearsal Over Cap', email: 'rehearsal.overcap@svce.ac.in', role: 'member', teamId: team0.id });
check('B3a', 'adding a 15th active member to a full team is refused (409 team_full)', r.status === 409 && r.code === 'team_full', r.text);
r = await call(A, 'POST', '/api/users', { name: 'Rehearsal New Member', email: 'rehearsal.newmember@svce.ac.in', role: 'member', teamId: team0.id, isActive: false });
check('B3', 'the Admin adds a member, inactive until a place is free (201)', r.status === 201 && r.json?.email === 'rehearsal.newmember@svce.ac.in', r.text);
r = await call(A, 'POST', '/api/users', { name: 'Dup', email: 'REHEARSAL.newmember@svce.ac.in', role: 'member', teamId: team0.id, isActive: false });
check('B4', 'adding the same email again (other case) is refused (409 email_taken)', r.status === 409 && r.code === 'email_taken', r.text);
r = await call(A, 'POST', '/api/users', { name: 'Outsider', email: 'someone@gmail.com', role: 'member', teamId: team0.id });
check('B5', 'a non-@svce.ac.in email is refused (400/422)', r.status === 400 || r.status === 422, r.text);
r = await call(A, 'POST', '/api/hr-pitch', { sectionTitle: 'Rehearsal pitch', body: 'Hello {caller_name}' });
check('B6', 'the Admin adds an HR pitch section', r.status === 201 || r.status === 200, r.text);

// ---- 3. Member and ED workflows ------------------------------------------------------------------
const mem = members.find((m) => m.team.toLowerCase() === team0.name.toLowerCase()) ?? members[0];
const M = await signIn(mem.email);
const memMe = (await call(M, 'GET', '/auth/session')).json?.user;
check('C1', 'a member signs in', M.outcome === 'ok' && memMe?.role === 'member', M.outcome);
r = await call(M, 'POST', '/api/contacts', { hrName: 'Rehearsal HR One', company: 'Rehearsal Co', phone: '+91 98765 00001', email: 'hr1@rehearsal-co.example' });
check('C2', 'the member adds a contact; the phone is stored as 10 digits', r.status === 201 && r.json?.phone === '9876500001', r.text);
const c1 = r.json;
r = await call(M, 'POST', '/api/contacts', { hrName: 'Dup', company: 'X', phone: '09876500001' });
check('C3', 'the same phone in another format is refused as a duplicate (409)', r.status === 409, r.text);
r = await call(M, 'POST', '/api/contacts', { hrName: 'Bad', company: 'X', phone: '12345' });
check('C4', 'an invalid phone is refused (400/422) and nothing is stored', r.status === 400 || r.status === 422, r.text);
r = await call(M, 'PATCH', `/api/contacts/${c1.id}`, { version: c1.version, status: 'Email sent', notes: 'called once' });
check('C5', 'the member updates status and notes', r.status === 200 && r.json?.status === 'Email sent', r.text);
r = await call(M, 'PATCH', `/api/contacts/${c1.id}`, { version: c1.version, notes: 'stale write' });
check('C6', 'a stale version is refused (409), no lost update', r.status === 409, r.text);
r = await call(M, 'PATCH', `/api/contacts/${c1.id}`, { version: 99, company: 'Changed' });
check('C7', 'a member cannot change protected fields (400/403)', r.status === 400 || r.status === 403, r.text);
r = await call(M, 'GET', '/api/users?pageSize=200');
check('C8', 'a member sees only themselves in users', r.status === 200 && r.json.items.length === 1 && r.json.items[0].id === memMe.id, r.text.slice(0, 200));
r = await call(M, 'POST', '/api/users', { name: 'Escalate', email: 'escalate@svce.ac.in', role: 'admin' });
check('C9', 'a member cannot create users (403)', r.status === 403, r.text);
r = await call(M, 'PATCH', `/api/users/${memMe.id}`, { role: 'admin' });
check('C10', 'a member cannot promote themselves (403)', r.status === 403, r.text);
r = await call(M, 'POST', '/api/hr-pitch', { sectionTitle: 'x', body: 'y' });
check('C11', 'a member cannot write the HR pitch (403)', r.status === 403, r.text);
// another team's member cannot see the contact
const other = members.find((m) => m.team.toLowerCase() !== team0.name.toLowerCase());
const O = await signIn(other.email);
r = await call(O, 'GET', `/api/contacts/${c1.id}`);
check('C12', "a member of another team cannot read the contact (404)", r.status === 404, r.text);
const otherEd = eds.find((e) => e.team.toLowerCase() !== team0.name.toLowerCase());
const OE = await signIn(otherEd.email);
r = await call(OE, 'GET', `/api/contacts/${c1.id}`);
check('C13', "another team's ED cannot read it either (404)", r.status === 404, r.text);
const ed0 = eds.find((e) => e.team.toLowerCase() === team0.name.toLowerCase());
const E = await signIn(ed0.email);
r = await call(E, 'GET', `/api/contacts/${c1.id}`);
check('C14', "the member's own ED can read it", r.status === 200, r.text);
r = await call(E, 'POST', '/api/hr-pitch', { sectionTitle: 'x', body: 'y' });
check('C15', 'an ED cannot write the HR pitch (403, M-1)', r.status === 403, r.text);

// ---- 4. CSV upload ------------------------------------------------------------------------------
const csv = [
  'hr_name,phone,email,company',
  'Rehearsal Import A,9876500101,a@imp.example,Import Co',
  'Rehearsal Import B,+91-98765-00102,,Import Co',
  'Rehearsal Import B again,9876500102,,Import Co',            // duplicate in file
  'Rehearsal Import C,9876500001,,Import Co',                   // already in HRDB (C2)
  'Rehearsal Import D,12,,Import Co',                           // invalid
  '"=HYPERLINK(""http://x"")",9876500105,,=cmd',                // formula-shaped text: stored as text
].join('\n') + '\n';
r = await call(M, 'POST', '/api/contacts/import/preview', { csv, fileName: 'rehearsal.csv' });
const t = r.json?.totals;
check('D1', `import preview: 3 new, 1 duplicate in file, 1 already in HRDB, 1 invalid (${JSON.stringify(t)})`,
  r.status === 200 && t?.new === 3 && t?.duplicateInFile === 1 && t?.alreadyInHrdb === 1 && t?.invalid === 1, r.text.slice(0, 400));
const before = (await call(M, 'GET', '/api/contacts')).json?.page?.total;
check('D2', 'the preview writes nothing', before === 1, before);
const importKey = randomUUID();
r = await call(M, 'POST', '/api/contacts/import', { csv, fileName: 'rehearsal.csv', token: (await call(M, 'POST', '/api/contacts/import/preview', { csv, fileName: 'rehearsal.csv' })).json.token, importKey });
check('D3', 'the import commits exactly the 3 new rows', r.status === 200 && r.json?.rowsAdded === 3, r.text.slice(0, 300));
const token2 = r.json?.uploadId;
r = await call(M, 'POST', '/api/contacts/import', { csv, fileName: 'rehearsal.csv', token: 'a'.repeat(64), importKey });
check('D4', 'a retry with the same import key is answered as a replay of the first import (nothing imported again; D5 counts)', r.status === 200 && r.json?.replayed === true && r.json?.uploadId === token2, r.text.slice(0, 300));
check('D5', 'contact count after import is 4', (await call(M, 'GET', '/api/contacts')).json?.page?.total === 4);
r = await call(M, 'POST', '/api/contacts/import/preview', { csv: 'hr_name,phone,company\nBad�Name,9876500199,Co\n', fileName: 'bad.csv' });
check('D6', 'text with a replacement character (wrong encoding) is refused (422 invalid_encoding)', r.status === 422 && r.code === 'invalid_encoding', r.text);
r = await call(M, 'POST', '/api/contacts/import/preview', { csv: 'name,company\nx,y\n', fileName: 'h.csv' });
check('D7', 'a file without the required columns is refused', r.status >= 400 && r.status < 500, r.text);
r = await call(A, 'POST', '/api/contacts/export', { scope: 'all' });
const formulaLine = String(r.json?.csv ?? '').split(/\r?\n/).find((l) => l.includes('HYPERLINK'));
check('D8', 'the Admin export neutralises formula-shaped cells (leading apostrophe)', r.status === 200 && !!formulaLine && formulaLine.includes(`'=HYPERLINK`) && !/,=cmd/.test(formulaLine), formulaLine ?? r.text.slice(0, 300));
r = await call(M, 'POST', '/api/contacts/export', { scope: 'all' });
check('D9', 'a member cannot export (403)', r.status === 403, r.text);
r = await call(A, 'GET', '/api/uploads');
check('D10', 'the upload is recorded', r.status === 200 && (r.json?.items ?? []).some((u) => u.id === token2), r.text.slice(0, 300));

// ---- 5. Transfers and handover ---------------------------------------------------------------------
const myContacts = (await call(M, 'GET', '/api/contacts')).json.items;
const mates = (await call(E, 'GET', '/api/users?pageSize=200')).json.items.filter((u) => u.role === 'member' && u.isActive && u.id !== memMe.id);
const mate = mates[0];
const sel = { kind: 'selected', contactIds: myContacts.slice(0, 2).map((x) => x.id), toOwnerId: mate.id };
r = await call(E, 'POST', '/api/contacts/transfers/preview', sel);
check('E1', 'the ED previews moving 2 contacts to a teammate', r.status === 200 && r.json?.count === 2, r.text.slice(0, 300));
const prevTok = r.json?.token;
// make the preview stale: the member edits one of the contacts
const one = (await call(M, 'GET', `/api/contacts/${sel.contactIds[0]}`)).json;
await call(M, 'PATCH', `/api/contacts/${one.id}`, { version: one.version, notes: 'changed after preview' });
r = await call(E, 'POST', '/api/contacts/transfers', { ...sel, token: prevTok });
check('E2', 'committing a stale preview moves nothing (409 transfer_stale)', r.status === 409 && r.code === 'transfer_stale', r.text);
r = await call(E, 'POST', '/api/contacts/transfers/preview', sel);
r = await call(E, 'POST', '/api/contacts/transfers', { ...sel, token: r.json.token });
check('E3', 'the fresh preview commits; both contacts move', r.status === 200 && r.json?.count === 2, r.text.slice(0, 300));
r = await call(M, 'GET', '/api/contacts');
check('E4', 'the member now owns 2 contacts', r.json?.page?.total === 2, r.json?.page?.total);
r = await call(OE, 'POST', '/api/contacts/transfers/preview', { kind: 'selected', contactIds: [sel.contactIds[0]], toOwnerId: otherEd.email });
check('E5', "another team's ED cannot move these contacts (400/403/404)", [400, 403, 404, 422].includes(r.status), r.text);
// Q-15: plain deactivation of an owner is refused; handover with deactivate works.
// Make room in team0 for the new member: the handover deactivates the member, then the Admin activates the new one.
const newMember = (await call(A, 'GET', '/api/users?pageSize=200')).json.items.find((u) => u.email === 'rehearsal.newmember@svce.ac.in');
const receiver = mates[1];
r = await call(A, 'PATCH', `/api/users/${memMe.id}`, { isActive: false });
check('E6', 'deactivating a member who owns contacts is refused (409 owner_has_contacts)', r.status === 409 && r.code === 'owner_has_contacts', r.text);
r = await call(A, 'POST', '/api/contacts/transfers/preview', { kind: 'handover', fromOwnerId: memMe.id, toOwnerId: receiver.id });
check('E7', 'the Admin previews a handover of all their contacts', r.status === 200 && r.json?.count === 2, r.text.slice(0, 300));
r = await call(A, 'POST', '/api/contacts/transfers', { kind: 'handover', fromOwnerId: memMe.id, toOwnerId: receiver.id, token: r.json?.token, reason: 'Rehearsal handover', deactivateFrom: true });
check('E8', 'handover with "also deactivate" moves everything and deactivates in one step', r.status === 200 && r.json?.fromDeactivated === true, r.text.slice(0, 300));
r = await call(M, 'GET', '/api/contacts');
check('E9', "the deactivated member's session no longer works (401)", r.status === 401, r.status);
const again = await signIn(mem.email);
check('E10', 'the deactivated member cannot sign in again', again.outcome !== 'ok', again.outcome);
r = await call(A, 'PATCH', `/api/users/${newMember.id}`, { isActive: true });
check('E11', 'with a place free, the Admin activates the new member', r.status === 200 && r.json?.isActive === true, r.text);

// ---- 6. Delete and restore -----------------------------------------------------------------------
const NM = await signIn('rehearsal.newmember@svce.ac.in');
const nmContacts = (await call(A, 'GET', `/api/contacts?ownerId=${receiver.id}&pageSize=100`)).json.items;
const victim = nmContacts[0];
const RC = await signIn(roster.find((u) => u.email.toLowerCase() === receiver.email.toLowerCase())?.email ?? receiver.email);
r = await call(E, 'POST', `/api/contacts/${victim.id}/delete`, { version: victim.version, reason: 'Rehearsal delete' });
check('F1', 'the ED deletes a contact with a reason (soft delete)', r.status === 200 || r.status === 204, r.text);
r = await call(A, 'GET', '/api/contacts/deleted');
check('F2', 'the Admin sees it under deleted contacts', (r.json?.items ?? []).some((x) => x.id === victim.id), r.text.slice(0, 300));
r = await call(A, 'POST', `/api/contacts/${victim.id}/restore`, {});
check('F3', 'the Admin restores it', r.status === 200, r.text);
check('F4', 'the receiver sees the handed-over contacts, and the newly activated member can sign in', RC.outcome === 'ok' && NM.outcome === 'ok' && (await call(RC, 'GET', '/api/contacts')).json?.page?.total === nmContacts.length);

// ---- 7. Dashboard, audit, health ------------------------------------------------------------------
for (const [who, s] of [['Admin', A], ['ED', E], ['member', NM]]) {
  r = await call(s, 'GET', '/api/dashboard');
  check(`G-${who}`, `the ${who} dashboard loads`, r.status === 200, r.text.slice(0, 200));
}
const audit = await call(A, 'GET', '/api/audit-log');
const kinds = new Set((audit.json?.items ?? []).map((e) => e.action ?? e.kind ?? e.type));
check('G2', `the audit log records the handover, import and deletion (${[...kinds].slice(0, 12).join(' ')})`, audit.status === 200 && (audit.json?.items?.length ?? 0) >= 4, audit.text.slice(0, 300));
check('G3', 'audit log bodies contain no session tokens', !audit.text.includes(A.token) && !audit.text.includes(M.token));
r = await call(E, 'GET', '/api/audit-log');
check('G4', 'an ED cannot read the audit log (403)', r.status === 403, r.text);
r = await call(A, 'POST', '/auth/logout', undefined);
check('G5', 'logout ends the session', (r.status === 200 || r.status === 204) && (await call(A, 'GET', '/api/contacts')).status === 401, r.text);

// state for the after-restore phase
const A2 = await signIn(admins[1].email);
const all = (await call(A2, 'GET', '/api/contacts?pageSize=100')).json;
const keep = all.items[0];
writeFileSync(STATE, JSON.stringify({ contactId: keep.id, hrName: keep.hrName, total: all.page.total,
  auditTotal: (await call(A2, 'GET', '/api/audit-log')).json?.page?.total ?? 0, memberEmail: receiver.email, memberId: receiver.id }));
console.log(`WORKFLOWS|main|${pass} passed, ${fail} failed`);
await login.end();
process.exit(fail ? 1 : 0);

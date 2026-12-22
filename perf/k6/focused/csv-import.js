// FOCUSED: CSV upload (import) performance. WRITES: LOCAL or approved rehearsal only.
// Synthetic files (lib/synthetic.js importFile: ~92% new rows, ~5% invalid, ~3% repeated in the file)
//   sizes     previews of 100, 1,000 and 5,000 rows (5,000 is the maximum) by three EDs for members
//             of their teams; each preview runs the real inserts under RLS and triggers, then rolls back
//   commit    a 1,000-row import committed, replayed with the same importKey (returns the first
//             result, imports nothing), and the same key with a different file (409 import_key_conflict)
//   parallel  four members import 200-row files at the same moment (concurrent import transactions)
// Each user stays well inside the 30-per-10-minutes import allowance.
import { check } from 'k6';
import { Trend } from 'k6/metrics';
import { loadTarget, verifyTarget, PROFILE } from '../lib/config.js';
import { request, errorCode } from '../lib/http.js';
import { importFile } from '../lib/synthetic.js';
import { SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';

const ctx = loadTarget('csv-import', { allowed: ['local', 'rehearsal'] });
const REPEAT = PROFILE === 'full' ? 4 : 2;
const rowsPerSec = new Trend('import_preview_rows_per_second');
const PREVIEW = 'POST /api/contacts/import/preview';
const COMMIT = 'POST /api/contacts/import';

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  setupTimeout: '2m',
  scenarios: {
    sizes: { executor: 'per-vu-iterations', vus: 1, iterations: 1, exec: 'sizes', maxDuration: '15m' },
    commit: { executor: 'per-vu-iterations', vus: 1, iterations: 1, exec: 'commit', maxDuration: '5m' },
    parallel: { executor: 'per-vu-iterations', vus: 4, iterations: 1, exec: 'parallel', maxDuration: '5m' },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    [`http_req_duration{name:${PREVIEW},rows:100}`]: ['p(95)<1500'],
    [`http_req_duration{name:${PREVIEW},rows:1000}`]: ['p(95)<5000'],
    [`http_req_duration{name:${PREVIEW},rows:2500}`]: ['p(95)<8000'],
    [`http_req_duration{name:${PREVIEW},rows:5000}`]: ['p(95)<15000'],
    [`http_req_failed{name:${PREVIEW},rows:5000}`]: ['rate<0.01'],
    [`http_req_duration{name:${COMMIT},rows:1000}`]: ['p(95)<8000'],
    [`http_req_duration{name:${COMMIT},case:replay}`]: ['p(95)<1000'],
    [`http_req_duration{name:${COMMIT},case:parallel}`]: ['p(95)<5000'],
    import_preview_rows_per_second: ['avg>0'],
  },
};

export function setup() {
  verifyTarget(ctx);
  return { block: Math.floor(Math.random() * 90) };
}

const teamMember = (ed, k) => ctx.sessions.members.filter((m) => m.teamId === ed.teamId)[k];
// Phone blocks (prefix 8): one run block of 10,000,000 numbers, 20,000 per file.
const base = (data, fileNo) => data.block * 10000000 + fileNo * 20000;

export function sizes(data) {
  const plan = [[100, ctx.sessions.eds[0]], [1000, ctx.sessions.eds[1]], [2500, ctx.sessions.eds[4]], [5000, ctx.sessions.eds[2]]];
  let fileNo = 0;
  for (const [rows, ed] of plan) {
    for (let i = 0; i < REPEAT; i += 1) {
      fileNo += 1;
      const forMember = teamMember(ed, i);
      const body = { csv: importFile(100 + fileNo, rows, 8, base(data, fileNo)), fileName: `synthetic-${rows}.csv`, forMemberId: forMember.id };
      const r = request(ctx, ed, 'POST', '/api/contacts/import/preview', { name: PREVIEW, body, capture: true, timeout: '120s', tags: { rows: String(rows) } });
      if (r.res.status !== 200) console.warn(`preview of ${rows} rows answered ${r.res.status} ${r.json && r.json.error ? r.json.error.code : ''} after ${Math.round(r.res.timings.duration)} ms`);
      check(r, {
        [`preview ${rows} rows: 200 with every row classified`]: (x) => x.res.status === 200 && x.json && x.json.totals.rows === rows,
        [`preview ${rows} rows: invalid rows reported without values`]: (x) => x.res.status === 200 && x.json !== null && Array.isArray(x.json.rows) && x.json.rows.filter((o) => o.status === 'invalid').every((o) => o.errors.length > 0),
      });
      if (r.res.status === 200) rowsPerSec.add(rows / (r.res.timings.duration / 1000), { rows: String(rows) });
    }
  }
}

export function commit(data) {
  const ed = ctx.sessions.eds[3];
  const forMember = teamMember(ed, 0);
  const fileA = { csv: importFile(900, 1000, 8, base(data, 400)), fileName: 'synthetic-commit.csv', forMemberId: forMember.id };
  const pa = request(ctx, ed, 'POST', '/api/contacts/import/preview', { name: PREVIEW, body: fileA, capture: true, timeout: '120s', tags: { rows: '1000', case: 'commit' } });
  if (!check(pa, { 'commit: preview 200': (x) => x.res.status === 200 })) return;
  const key = uuid();
  const c1 = request(ctx, ed, 'POST', '/api/contacts/import', { name: COMMIT, body: Object.assign({}, fileA, { token: pa.json.token, importKey: key }), capture: true, timeout: '120s', tags: { rows: '1000' } });
  check(c1, { 'commit: 200 and the new rows were added': (x) => x.res.status === 200 && x.json && x.json.replayed === false && x.json.rowsAdded === pa.json.totals.new });
  const c2 = request(ctx, ed, 'POST', '/api/contacts/import', { name: COMMIT, body: Object.assign({}, fileA, { token: pa.json.token, importKey: key }), capture: true, tags: { case: 'replay' } });
  check(c2, { 'replay with the same key: 200 replayed, nothing imported again': (x) => x.res.status === 200 && x.json && x.json.replayed === true });
  const fileB = { csv: importFile(901, 50, 8, base(data, 450)), fileName: 'synthetic-other.csv', forMemberId: forMember.id };
  const pb = request(ctx, ed, 'POST', '/api/contacts/import/preview', { name: PREVIEW, body: fileB, capture: true, tags: { rows: '50' } });
  const c3 = request(ctx, ed, 'POST', '/api/contacts/import', { name: COMMIT, expect: [409], body: Object.assign({}, fileB, { token: pb.json ? pb.json.token : '0'.repeat(64), importKey: key }), capture: true, tags: { case: 'key-conflict' } });
  check(c3, { 'same key, different file: 409 import_key_conflict': (x) => x.res.status === 409 && errorCode(x) === 'import_key_conflict' });
}

export function parallel(data) {
  // Four members (not used by the other two scenarios) import their own files at the same moment.
  const me = ctx.sessions.members[20 + (__VU % 4) * 5];
  const file = { csv: importFile(700 + __VU, 200, 8, base(data, 300 + __VU)), fileName: 'synthetic-parallel.csv' };
  const p = request(ctx, me, 'POST', '/api/contacts/import/preview', { name: PREVIEW, body: file, capture: true, tags: { rows: '200', case: 'parallel' } });
  if (!check(p, { 'parallel: preview 200': (x) => x.res.status === 200 })) return;
  const c = request(ctx, me, 'POST', '/api/contacts/import', { name: COMMIT, body: Object.assign({}, file, { token: p.json.token, importKey: uuid() }), capture: true, tags: { case: 'parallel' } });
  check(c, { 'parallel: commit 200': (x) => x.res.status === 200 && x.json && x.json.rowsAdded === p.json.totals.new });
}

function uuid() {
  const h = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 36; i += 1) {
    if (i === 8 || i === 13 || i === 18 || i === 23) s += '-';
    else if (i === 14) s += '4';
    else if (i === 19) s += h[8 + Math.floor(Math.random() * 4)];
    else s += h[Math.floor(Math.random() * 16)];
  }
  return s;
}

export const handleSummary = summaryHandler('csv-import', (data) => {
  const out = {};
  for (const rows of ['100', '1000', '2500', '5000']) {
    const m = data.metrics[`http_req_duration{name:${PREVIEW},rows:${rows}}`];
    const f = data.metrics[`http_req_failed{name:${PREVIEW},rows:${rows}}`];
    if (m && m.values.count) out[`preview ${rows} rows`] = `p95 ${Math.round(m.values['p(95)'])} ms (${m.values.count} runs${f && f.values.rate > 0 ? `, ${Math.round(100 * f.values.rate)}% FAILED` : ''})`;
  }
  const c = data.metrics[`http_req_duration{name:${COMMIT},rows:1000}`];
  if (c && c.values.count) out['commit 1000 rows'] = `${Math.round(c.values.max)} ms`;
  const t = data.metrics.import_preview_rows_per_second;
  if (t) out['preview throughput'] = `${Math.round(t.values.avg)} rows/s on average`;
  return out;
});

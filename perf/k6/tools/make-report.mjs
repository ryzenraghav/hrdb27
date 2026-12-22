// Combine the newest JSON summary of each scenario in perf/k6/results into one Markdown overview
// (results/SUMMARY-<target>.md). Aggregates only; scan-results.mjs is run on the output too.
//   node perf/k6/tools/make-report.mjs [resultsDir] [target]
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] || 'perf/k6/results';
const target = process.argv[3] || 'local';
const ORDER = ['smoke', 'load', 'peak', 'stress', 'spike', 'soak', 'auth', 'rate-limit-import', 'csv-import', 'db-writes', 'prod-smoke'];
const latest = {};
for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
  let s; try { s = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
  if (s.suite !== 'hrdb-k6' || s.target !== target) continue;
  if (!latest[s.scenario] || latest[s.scenario].generatedAt < s.generatedAt) latest[s.scenario] = s;
}
const val = (s, m, k) => (s.metrics[m] ? s.metrics[m].values[k] : undefined);
const n = (x, d = 0) => (typeof x === 'number' ? x.toFixed(d) : '-');
const lines = [`# HRDB k6 results overview (${target})`, '', `Built ${new Date().toISOString()} from the newest run of each scenario in \`${dir}\`.`, '',
  '| Scenario | Profile | Thresholds | Requests | Req/s | Failed % | Checks % | p95 ms | p99 ms | Max ms | Failed thresholds |',
  '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|'];
for (const name of ORDER) {
  const s = latest[name];
  if (!s) { lines.push(`| ${name} | - | not run | | | | | | | | |`); continue; }
  const failed = s.thresholds.filter((t) => !t.ok).map((t) => `\`${t.metric} ${t.threshold}\``).join('<br>');
  lines.push(`| ${name} | ${s.profile} | ${s.thresholdsPassed ? 'PASS' : '**FAIL**'} | ${n(val(s, 'http_reqs', 'count'))} | ${n(val(s, 'http_reqs', 'rate'), 1)} | ${n(100 * (val(s, 'http_req_failed', 'rate') || 0), 2)} | ${n(100 * (val(s, 'checks', 'rate') || 0), 1)} | ${n(val(s, 'http_req_duration', 'p(95)'))} | ${n(val(s, 'http_req_duration', 'p(99)'))} | ${n(val(s, 'http_req_duration', 'max'))} | ${failed} |`);
}
lines.push('');
for (const name of ORDER) {
  const s = latest[name];
  if (!s || !Object.keys(s.extra || {}).length) continue;
  lines.push(`**${name}**`, '');
  for (const [k, v] of Object.entries(s.extra)) lines.push(`- ${k}: ${typeof v === 'object' ? '`' + JSON.stringify(v) + '`' : v}`);
  lines.push('');
}
const out = join(dir, `SUMMARY-${target}.md`);
writeFileSync(out, lines.join('\n'));
console.log(`REPORT|${out}`);

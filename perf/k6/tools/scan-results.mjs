// Scan k6 result files for anything that must never be in a report: session tokens (43-character
// base64url), CSRF tokens, cookies, e-mail addresses, 10-digit phone numbers, UUIDs (record ids),
// passwords or connection strings. Prints file, line and the KIND of hit (never the value) and exits
// 1 on any hit. Run by run.ps1 after every test; also: node perf/k6/tools/scan-results.mjs [dir]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] || 'perf/k6/results';
const RULES = [
  ['session or CSRF token', /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/],
  ['cookie or CSRF header', /hrdb_session=|x-csrf-token\s*[:=]/i],
  ['e-mail address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ["phone number", /(?<![\d.])[6-9]\d{9}(?![\d.])/],
  ['record id (UUID)', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ['connection string or password', /postgres(ql)?:\/\/|password\s*[:=]/i],
];

let files = [];
try { files = readdirSync(dir).filter((f) => /\.(json|md|txt|csv)$/i.test(f)).map((f) => join(dir, f)).filter((p) => statSync(p).isFile()); } catch { console.log(`SCAN|no results folder (${dir})`); process.exit(0); }
let hits = 0;
for (const f of files) {
  const lines = readFileSync(f, 'utf8').split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const [kind, re] of RULES) {
      if (re.test(line)) { hits += 1; console.log(`SCAN|HIT|${f}:${i + 1}|${kind}`); }
    }
  });
}
console.log(`SCAN|${hits === 0 ? 'CLEAN' : 'FAILED'}|${files.length} files, ${hits} hits`);
process.exit(hits === 0 ? 0 : 1);

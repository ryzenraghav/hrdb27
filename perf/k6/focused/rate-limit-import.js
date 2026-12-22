// FOCUSED: the import rate limit (Q-27, Stage 7 F-09) - HRDB's only rate limit. LOCAL or approved
// rehearsal only. The reserved member (seedtest.t6.m14, never used by any other test) sends 32 small
// import previews back to back:
//   - at most 30 are accepted in the 10-minute window, then 429 rate_limited with Retry-After;
//   - a request right after the first 429 is refused too (no burst bypass);
//   - another member is not affected (the limit is per user);
//   - refusals are cheap (they are decided before the import runs).
// The counter lives in the database (public.take_rate_limit), so it is shared by every backend
// process. Running this again within 10 minutes gives fewer (or no) accepted previews: still a pass.
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import { loadTarget, verifyTarget } from '../lib/config.js';
import { request, errorCode } from '../lib/http.js';
import { importFile } from '../lib/synthetic.js';
import { SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';

const ctx = loadTarget('rate-limit-import', { allowed: ['local', 'rehearsal'] });
const allowed = new Counter('import_previews_allowed');
const limited = new Counter('import_previews_limited');
const limitedLatency = new Trend('import_limited_duration', true);

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: { burst: { executor: 'per-vu-iterations', vus: 1, iterations: 1, maxDuration: '3m' } },
  thresholds: {
    checks: ['rate>=1'],
    http_req_failed: ['rate<=0'],
    import_previews_allowed: ['count<=30'],
    import_previews_limited: ['count>=1'],
    import_limited_duration: ['p(95)<200'],
    'http_req_duration{name:POST /api/contacts/import/preview}': ['max>=0'],
  },
};

export function setup() {
  verifyTarget(ctx);
  if (!ctx.sessions.rateLimitUser) throw new Error('the reserved rate-limit user is missing from the sessions file');
  return { block: Math.floor(Math.random() * 1000) };
}

export default function (data) {
  const user = ctx.sessions.rateLimitUser;
  const file = { csv: importFile(42, 5, 6, data.block * 100000), fileName: 'rate-limit-probe.csv' };
  let firstLimitedAt = 0;
  let retryAfterOk = true;
  for (let i = 1; i <= 32; i += 1) {
    const r = request(ctx, user, 'POST', '/api/contacts/import/preview', { name: 'POST /api/contacts/import/preview', expect: [200, 429], body: file, capture: true, tags: { case: 'burst' } });
    if (r.res.status === 200) allowed.add(1);
    if (r.res.status === 429) {
      limited.add(1);
      limitedLatency.add(r.res.timings.duration);
      if (firstLimitedAt === 0) firstLimitedAt = i;
      retryAfterOk = retryAfterOk && Number(r.res.headers['Retry-After']) > 0 && errorCode(r) === 'rate_limited';
    }
  }
  check(null, {
    'a 429 arrives by the 31st preview': () => firstLimitedAt > 0 && firstLimitedAt <= 31,
    'every 429 carries Retry-After and code rate_limited': () => retryAfterOk,
  });
  const other = ctx.sessions.members[0];
  const o = request(ctx, other, 'POST', '/api/contacts/import/preview', { name: 'POST /api/contacts/import/preview', expect: [200], body: file, tags: { case: 'other-user' } });
  check(o.res, { 'another member is not limited (per-user limit)': (x) => x.status === 200 });
}

export const handleSummary = summaryHandler('rate-limit-import', (data) => ({
  'previews accepted before the limit': data.metrics.import_previews_allowed ? data.metrics.import_previews_allowed.values.count : 0,
  'previews refused with 429': data.metrics.import_previews_limited ? data.metrics.import_previews_limited.values.count : 0,
  'note': 'Exactly 30 accepted on a fresh window; fewer if the reserved user previewed in the last 10 minutes.',
}));

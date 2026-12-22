// SPIKE: a sudden rush (everyone opens HRDB within seconds, e.g. right after an announcement).
// 5 users, then 90 within 10 s, held, then back to 5 and a recovery period. Roles are spread over
// the VUs (about 2 Admins, 4 EDs, the rest members). Requests are tagged by phase; the recovery
// phase starts 60 s after the drop, so the threshold checks that the system is back to normal
// within a minute. LOCAL or approved rehearsal only.
//   full: 2 min baseline, 3 min spike, 3 min after.   short: 45 s, 1 min, 75 s.
import exec from 'k6/execution';
import { loadTarget, verifyTarget, PROFILE } from '../lib/config.js';
import { memberJourney, edJourney, adminJourney } from '../lib/workflows.js';
import { routeThresholds, SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';

const ctx = loadTarget('spike', { allowed: ['local', 'rehearsal'] });
const THINK = [1, 4];
const S = PROFILE === 'full' ? { base: 120, spike: 180, after: 180 } : { base: 45, spike: 60, after: 75 };
const SPIKE_VUS = 90;

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    spike: {
      executor: 'ramping-vus', startVUs: 5, gracefulRampDown: '20s', exec: 'spike',
      stages: [
        { duration: `${S.base}s`, target: 5 },
        { duration: '10s', target: SPIKE_VUS },
        { duration: `${S.spike}s`, target: SPIKE_VUS },
        { duration: '10s', target: 5 },
        { duration: `${S.after}s`, target: 5 },
      ],
    },
  },
  thresholds: Object.assign(routeThresholds(), {
    'http_req_failed{phase:spike}': ['rate<0.05'],
    'http_req_duration{phase:spike}': ['p(95)<3000'],
    'http_req_failed{phase:recovery}': ['rate<0.01'],
    'http_req_duration{phase:recovery}': ['p(95)<800'],
    'http_req_duration{phase:baseline}': ['p(95)<500'],
    'http_req_failed{phase:baseline}': ['rate<0.01'],
    checks: ['rate>0.95'],
  }),
};

export function setup() {
  verifyTarget(ctx);
  return { runBlock: Math.floor(Math.random() * 1000) };
}

function phase() {
  const t = (Date.now() - exec.scenario.startTime) / 1000;
  if (t < S.base) return 'baseline';
  if (t < S.base + 10 + S.spike + 10) return 'spike';
  if (t < S.base + 10 + S.spike + 10 + 60) return 'settling';
  return 'recovery';
}

export function spike(data) {
  exec.vu.metrics.tags.phase = phase();
  const c = Object.assign({}, ctx, { think: THINK, runBlock: data.runBlock });
  const id = exec.vu.idInTest;
  if (id % 45 === 0) adminJourney(c, ctx.sessions.admins[(id / 45) % ctx.sessions.admins.length]);
  else if (id % 15 === 0) edJourney(c, ctx.sessions.eds[(id / 15) % ctx.sessions.eds.length]);
  else memberJourney(c, ctx.sessions.members[id % ctx.sessions.members.length]);
}

export const handleSummary = summaryHandler('spike', (data) => {
  const out = {};
  for (const p of ['baseline', 'spike', 'recovery']) {
    const d = data.metrics[`http_req_duration{phase:${p}}`];
    const f = data.metrics[`http_req_failed{phase:${p}}`];
    if (d) out[p] = { p95ms: Math.round(d.values['p(95)'] || 0), failedPct: f ? +(100 * f.values.rate).toFixed(2) : null, requests: d.values.count };
  }
  return { 'by phase': out };
});

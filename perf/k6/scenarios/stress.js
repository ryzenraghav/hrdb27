// STRESS: find the breaking point. Requests arrive at a rising rate (no think time) using the
// production request mix (lib/workflows.js mixedRequest, ~3% writes), stepping from 10 to 150
// requests per second. The run aborts itself once more than 10% of requests fail or read p95
// exceeds 5 s for 30 s; the step it reached is the capacity estimate. LOCAL or approved rehearsal only.
//   full: 2 min per step (about 17 min).   short: 40 s per step (about 6 min).
import { loadTarget, verifyTarget, PROFILE } from '../lib/config.js';
import { mixedRequest, collectContactIds } from '../lib/workflows.js';
import { routeThresholds, SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';
import exec from 'k6/execution';
import { check } from 'k6';

const ctx = loadTarget('stress', { allowed: ['local', 'rehearsal'] });
const STEP = PROFILE === 'full' ? '2m' : '40s';
const RAMP = PROFILE === 'full' ? '30s' : '10s';
const RATES = [10, 25, 50, 75, 100, 125, 150];
const stages = [];
for (const r of RATES) stages.push({ duration: RAMP, target: r }, { duration: STEP, target: r });
stages.push({ duration: RAMP, target: 0 });

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    stress: { executor: 'ramping-arrival-rate', startRate: 5, timeUnit: '1s', preAllocatedVUs: 40, maxVUs: 400, stages, exec: 'stress' },
  },
  thresholds: Object.assign(routeThresholds(), {
    http_req_failed: [{ threshold: 'rate<0.10', abortOnFail: true, delayAbortEval: '30s' }],
    'http_req_duration{kind:read}': [{ threshold: 'p(95)<5000', abortOnFail: true, delayAbortEval: '30s' }, 'p(95)<1500'],
    'http_req_duration{kind:write}': ['p(95)<2000'],
    checks: ['rate>0.90'],
  }),
};

export function setup() {
  verifyTarget(ctx);
  return { runBlock: Math.floor(Math.random() * 1000), contactIds: collectContactIds(ctx) };
}

export function stress(data) {
  // Tag every request with the arrival-rate step it belongs to, so the report shows where it bent.
  const elapsed = (Date.now() - exec.scenario.startTime) / 1000;
  const per = (PROFILE === 'full' ? 150 : 50);
  const step = Math.min(RATES.length - 1, Math.floor(elapsed / per));
  exec.vu.metrics.tags.step = String(RATES[step]);
  const r = mixedRequest(Object.assign({}, ctx, { runBlock: data.runBlock }), data);
  if (r && r.res) check(r.res, { 'answered without a server error': (x) => x.status > 0 && x.status < 500 });
}

export const handleSummary = summaryHandler('stress', (data) => {
  const per = {};
  for (const r of RATES) {
    const d = data.metrics[`http_req_duration{step:${r}}`];
    const f = data.metrics[`http_req_failed{step:${r}}`];
    if (d && d.values.count) per[`${r}/s`] = { p95ms: Math.round(d.values['p(95)']), failedPct: f ? +(100 * f.values.rate).toFixed(2) : null, count: d.values.count };
  }
  const dropped = data.metrics.dropped_iterations ? data.metrics.dropped_iterations.values.count : 0;
  return { 'latency and errors by target rate': per, 'dropped iterations (the server could not keep up)': dropped };
});

// Per-step sub-metrics (for the note above).
for (const r of RATES) {
  options.thresholds[`http_req_duration{step:${r}}`] = ['max>=0'];
  options.thresholds[`http_req_failed{step:${r}}`] = ['rate>=0'];
}

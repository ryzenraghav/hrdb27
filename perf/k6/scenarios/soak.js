// SOAK: a long, steady, realistic day (30 people: 25 members, 4 EDs, 1 Admin, everyday writes).
// Looks for slow degradation: memory growth, connection or lock leaks, table and index bloat from
// session refreshes, audit rows and history rows. Latency in the first and the last 15 minutes are
// compared (drift). Watch the VM (or local) resources while it runs (README, "Monitoring").
// LOCAL or approved rehearsal only.
//   full: 2 min ramp, 2 h steady (SOAK_HOURS to change).   short: 1 min ramp, 8 min steady.
import exec from 'k6/execution';
import { loadTarget, verifyTarget, sessionFor, PROFILE } from '../lib/config.js';
import { memberJourney, edJourney, adminJourney } from '../lib/workflows.js';
import { workingDayThresholds, SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';

const ctx = loadTarget('soak', { allowed: ['local', 'rehearsal'] });
const THINK = [3, 8];
const HOLD_S = PROFILE === 'full' ? Math.round(3600 * Number(__ENV.SOAK_HOURS || 2)) : 480;
const UP_S = PROFILE === 'full' ? 120 : 60;
const WINDOW_S = PROFILE === 'full' ? 900 : 120; // early/late comparison windows
const ramp = (n) => ({ executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s', stages: [{ duration: `${UP_S}s`, target: n }, { duration: `${HOLD_S}s`, target: n }, { duration: '30s', target: 0 }] });

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    members: Object.assign(ramp(25), { exec: 'members' }),
    eds: Object.assign(ramp(4), { exec: 'eds' }),
    admins: Object.assign(ramp(1), { exec: 'admins' }),
  },
  thresholds: Object.assign(
    workingDayThresholds({ readP95: 500, readP99: 1500, writeP95: 800, writeP99: 2000, dashboardP95: 800, listP95: 600, minRate: 1.5 }),
    {
      http_req_failed: ['rate<0.005'],
      checks: ['rate>0.995'],
      'http_req_duration{phase:early}': ['p(95)<500'],
      'http_req_duration{phase:late}': ['p(95)<500'],
    },
  ),
};

export function setup() {
  verifyTarget(ctx);
  return { runBlock: Math.floor(Math.random() * 1000) };
}

function tagPhase() {
  const t = (Date.now() - exec.scenario.startTime) / 1000;
  if (t >= UP_S && t < UP_S + WINDOW_S) exec.vu.metrics.tags.phase = 'early';
  else if (t >= UP_S + HOLD_S - WINDOW_S && t < UP_S + HOLD_S) exec.vu.metrics.tags.phase = 'late';
  else exec.vu.metrics.tags.phase = 'other';
}
const withData = (data) => Object.assign({}, ctx, { think: THINK, runBlock: data.runBlock });
export function members(data) { tagPhase(); memberJourney(withData(data), sessionFor(ctx.sessions.members)); }
export function eds(data) { tagPhase(); edJourney(withData(data), sessionFor(ctx.sessions.eds)); }
export function admins(data) { tagPhase(); adminJourney(withData(data), sessionFor(ctx.sessions.admins)); }

export const handleSummary = summaryHandler('soak', (data) => {
  const e = data.metrics['http_req_duration{phase:early}'];
  const l = data.metrics['http_req_duration{phase:late}'];
  if (!e || !l || !e.values.count || !l.values.count) return { drift: 'not enough data in the early or late window' };
  const ratio = l.values['p(95)'] / e.values['p(95)'];
  return {
    'p95 early window (ms)': Math.round(e.values['p(95)']),
    'p95 late window (ms)': Math.round(l.values['p(95)']),
    'drift (late / early p95)': `${ratio.toFixed(2)} (${ratio <= 1.2 ? 'OK, at most 1.2' : 'DEGRADED, above 1.2'})`,
  };
});

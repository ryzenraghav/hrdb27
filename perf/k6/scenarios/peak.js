// EXPECTED PEAK: everyone at once, e.g. the hour after a placement briefing when all 84 members,
// 6 EDs and both Admins work their lists (the workload pools exclude the 2 reserved test accounts:
// 82 members, 6 EDs, 2 Admins = 90 VUs), with shorter think time (2-5 s). LOCAL or approved rehearsal.
//   full: 5 min ramp, 20 min steady, 1 min ramp-down.   short: 1 min, 3 min, 15 s.
import { loadTarget, verifyTarget, sessionFor, PROFILE } from '../lib/config.js';
import { memberJourney, edJourney, adminJourney } from '../lib/workflows.js';
import { workingDayThresholds, SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';

const ctx = loadTarget('peak', { allowed: ['local', 'rehearsal'] });
const THINK = [2, 5];
const T = PROFILE === 'full' ? { up: '5m', hold: '20m', down: '1m' } : { up: '1m', hold: '3m', down: '15s' };
const ramp = (n) => ({ executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s', stages: [{ duration: T.up, target: n }, { duration: T.hold, target: n }, { duration: T.down, target: 0 }] });

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    members: Object.assign(ramp(ctx.sessions.members.length), { exec: 'members' }),
    eds: Object.assign(ramp(ctx.sessions.eds.length), { exec: 'eds' }),
    admins: Object.assign(ramp(ctx.sessions.admins.length), { exec: 'admins' }),
  },
  thresholds: workingDayThresholds({ readP95: 800, readP99: 2000, writeP95: 1000, writeP99: 2500, dashboardP95: 1000, listP95: 900, minRate: 10 }),
};

export function setup() {
  verifyTarget(ctx);
  return { runBlock: Math.floor(Math.random() * 1000) };
}
const withData = (data) => Object.assign({}, ctx, { think: THINK, runBlock: data.runBlock });
export function members(data) { memberJourney(withData(data), sessionFor(ctx.sessions.members)); }
export function eds(data) { edJourney(withData(data), sessionFor(ctx.sessions.eds)); }
export function admins(data) { adminJourney(withData(data), sessionFor(ctx.sessions.admins)); }

export const handleSummary = summaryHandler('peak', (d) => ({
  'member edits refused because an ED had just moved the contact (expected race)': d.metrics.edit_lost_to_reassignment ? d.metrics.edit_lost_to_reassignment.values.count : 0,
}));

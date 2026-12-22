// NORMAL LOAD: an ordinary working day. About 20 people active at once (16 members, 3 EDs,
// 1 Admin) with realistic think time (3-8 s between steps), including everyday writes (status
// updates, the odd new contact, reassignments, transfers, exports). LOCAL or approved rehearsal only.
//   full: 3 min ramp, 15 min steady, 1 min ramp-down.   short: 30 s, 2.5 min, 15 s.
import { loadTarget, verifyTarget, sessionFor, PROFILE } from '../lib/config.js';
import { memberJourney, edJourney, adminJourney } from '../lib/workflows.js';
import { workingDayThresholds, SUMMARY_TREND_STATS } from '../lib/thresholds.js';
import { summaryHandler } from '../lib/summary.js';

const ctx = loadTarget('load', { allowed: ['local', 'rehearsal'] });
const THINK = [3, 8];
const T = PROFILE === 'full' ? { up: '3m', hold: '15m', down: '1m' } : { up: '30s', hold: '150s', down: '15s' };
const ramp = (n) => ({ executor: 'ramping-vus', startVUs: 0, gracefulRampDown: '30s', stages: [{ duration: T.up, target: n }, { duration: T.hold, target: n }, { duration: T.down, target: 0 }] });

export const options = {
  summaryTrendStats: SUMMARY_TREND_STATS,
  scenarios: {
    members: Object.assign(ramp(16), { exec: 'members' }),
    eds: Object.assign(ramp(3), { exec: 'eds' }),
    admins: Object.assign(ramp(1), { exec: 'admins' }),
  },
  thresholds: workingDayThresholds({ readP95: 500, readP99: 1500, writeP95: 800, writeP99: 2000, dashboardP95: 800, listP95: 600, minRate: 1.5 }),
};

export function setup() {
  verifyTarget(ctx);
  return { runBlock: Math.floor(Math.random() * 1000) };
}
const withData = (data) => Object.assign({}, ctx, { think: THINK, runBlock: data.runBlock });
export function members(data) { memberJourney(withData(data), sessionFor(ctx.sessions.members)); }
export function eds(data) { edJourney(withData(data), sessionFor(ctx.sessions.eds)); }
export function admins(data) { adminJourney(withData(data), sessionFor(ctx.sessions.admins)); }

export const handleSummary = summaryHandler('load', (d) => ({
  'member edits refused because an ED had just moved the contact (expected race)': d.metrics.edit_lost_to_reassignment ? d.metrics.edit_lost_to_reassignment.values.count : 0,
}));

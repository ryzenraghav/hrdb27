// Thresholds and shared options. Latency targets are for a small pilot (92 people) on a 2-vCPU VM;
// see perf/k6/README.md, "Thresholds", for the reasoning. Every route below gets a sub-metric (k6
// computes per-route statistics only for metrics named in thresholds); routes without a target use
// 'max>=0', which always passes and only makes the numbers appear in the report.

export const ROUTES = [
  'GET /auth/session', 'GET /api/dashboard', 'GET /api/contacts', 'GET /api/contacts (follow-ups)',
  'GET /api/contacts (search)', 'GET /api/contacts (filter)', 'GET /api/contacts/:id', 'GET /api/contacts/:id/history',
  'GET /api/teams', 'GET /api/users', 'GET /api/uploads', 'GET /api/audit-log', 'GET /api/contacts/deleted',
  'GET /api/hr-pitch', 'GET /health/ready', 'GET /health',
  'PATCH /api/contacts/:id', 'POST /api/contacts', 'POST /api/contacts/:id/reassign',
  'POST /api/contacts/transfers/preview', 'POST /api/contacts/transfers', 'POST /api/contacts/export', 'PATCH /api/hr-pitch/:id',
];

export const SUMMARY_TREND_STATS = ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)', 'count'];

/** Per-route sub-metrics, with a latency target where one is set. */
export function routeThresholds(targets = {}) {
  const t = {};
  for (const r of ROUTES) t[`http_req_duration{name:${r}}`] = targets[r] ? [targets[r]] : ['max>=0'];
  return t;
}

/** Normal and peak working day. */
export function workingDayThresholds({ readP95, readP99, writeP95, writeP99, dashboardP95, listP95, minRate }) {
  return Object.assign(routeThresholds({
    'GET /api/dashboard': `p(95)<${dashboardP95}`,
    'GET /api/contacts': `p(95)<${listP95}`,
    'GET /auth/session': 'p(95)<300',
  }), {
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    'http_req_duration{kind:read}': [`p(95)<${readP95}`, `p(99)<${readP99}`],
    'http_req_duration{kind:write}': [`p(95)<${writeP95}`, `p(99)<${writeP99}`],
    'http_req_duration{kind:auth}': ['p(95)<300'],
    'http_req_failed{kind:read}': ['rate<0.01'],
    'http_req_failed{kind:write}': ['rate<0.01'],
    http_reqs: [`rate>${minRate}`],
  });
}

// End-of-test output: a machine-readable JSON summary and a human-readable Markdown page per run,
// plus a short console summary. Only AGGREGATES are written: metric statistics, threshold results
// and check counts. setup() data (contact ids), sessions, request URLs and response bodies are never
// included. tools/scan-results.mjs checks the written files for anything that looks like a token,
// e-mail address or phone number.
import { PROFILE, TARGET } from './config.js';

const fmt = (v) => (typeof v !== 'number' ? String(v) : (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2)));

function flattenChecks(group, path, out) {
  for (const c of group.checks || []) out.push({ group: path || '(root)', name: c.name, passes: c.passes, fails: c.fails });
  for (const g of group.groups || []) flattenChecks(g, g.name, out);
  return out;
}

function clean(data, scenario, extra) {
  const thresholds = [];
  const metrics = {};
  for (const [name, m] of Object.entries(data.metrics)) {
    metrics[name] = { type: m.type, contains: m.contains, values: m.values };
    for (const [expr, r] of Object.entries(m.thresholds || {})) thresholds.push({ metric: name, threshold: expr, ok: r.ok });
  }
  const failed = thresholds.filter((t) => !t.ok);
  return {
    suite: 'hrdb-k6',
    scenario,
    target: TARGET,
    profile: PROFILE,
    generatedAt: new Date().toISOString(),
    testRunDurationMs: data.state ? data.state.testRunDurationMs : null,
    thresholdsPassed: failed.length === 0,
    thresholds,
    checks: data.root_group ? flattenChecks(data.root_group, '', []) : [],
    metrics,
    extra: extra || {},
  };
}

const v = (s, metric, stat) => (s.metrics[metric] ? s.metrics[metric].values[stat] : undefined);

function markdown(s) {
  const lines = [];
  lines.push(`# HRDB k6: ${s.scenario} (${s.target}, profile ${s.profile})`, '');
  lines.push(`Generated ${s.generatedAt}. Duration ${Math.round((s.testRunDurationMs || 0) / 1000)} s. Thresholds: **${s.thresholdsPassed ? 'PASSED' : 'FAILED'}**.`, '');
  lines.push('| Overall | Value |', '|---|---|');
  lines.push(`| Requests | ${fmt(v(s, 'http_reqs', 'count') || 0)} (${fmt(v(s, 'http_reqs', 'rate') || 0)}/s) |`);
  lines.push(`| Failed requests | ${fmt(100 * (v(s, 'http_req_failed', 'rate') || 0))}% |`);
  lines.push(`| Checks passed | ${fmt(100 * (v(s, 'checks', 'rate') || 0))}% |`);
  lines.push(`| Latency avg / p95 / p99 / max (ms) | ${fmt(v(s, 'http_req_duration', 'avg') || 0)} / ${fmt(v(s, 'http_req_duration', 'p(95)') || 0)} / ${fmt(v(s, 'http_req_duration', 'p(99)') || 0)} / ${fmt(v(s, 'http_req_duration', 'max') || 0)} |`);
  lines.push(`| Peak VUs | ${fmt(v(s, 'vus_max', 'max') || v(s, 'vus_max', 'value') || 0)} |`);
  if (s.metrics.dropped_iterations) lines.push(`| Dropped iterations | ${fmt(v(s, 'dropped_iterations', 'count'))} |`);
  lines.push('');
  lines.push('## Thresholds', '', '| Metric | Threshold | Result |', '|---|---|---|');
  for (const t of s.thresholds.filter((x) => x.threshold !== 'max>=0')) lines.push(`| \`${t.metric}\` | \`${t.threshold}\` | ${t.ok ? 'pass' : '**FAIL**'} |`);
  lines.push('');
  const routes = Object.keys(s.metrics).filter((n) => n.startsWith('http_req_duration{name:') && (s.metrics[n].values.count || 0) > 0);
  if (routes.length) {
    lines.push('## Latency by route (ms)', '', '| Route | Count | avg | p90 | p95 | p99 | max |', '|---|---:|---:|---:|---:|---:|---:|');
    for (const n of routes.sort()) {
      const x = s.metrics[n].values;
      lines.push(`| ${n.slice('http_req_duration{name:'.length, -1)} | ${x.count} | ${fmt(x.avg)} | ${fmt(x['p(90)'])} | ${fmt(x['p(95)'])} | ${fmt(x['p(99)'])} | ${fmt(x.max)} |`);
    }
    lines.push('');
  }
  const failing = s.checks.filter((c) => c.fails > 0);
  lines.push('## Checks', '', `${s.checks.length} checks, ${failing.length} with failures.`, '');
  if (failing.length) {
    lines.push('| Group | Check | Passes | Fails |', '|---|---|---:|---:|');
    for (const c of failing) lines.push(`| ${c.group} | ${c.name} | ${c.passes} | ${c.fails} |`);
    lines.push('');
  }
  if (Object.keys(s.extra).length) {
    lines.push('## Notes', '');
    for (const [k, val] of Object.entries(s.extra)) lines.push(`- **${k}**: ${typeof val === 'object' ? JSON.stringify(val) : val}`);
    lines.push('');
  }
  return lines.join('\n');
}

function console_(s) {
  const out = [`\nHRDB k6 ${s.scenario} (${s.target}/${s.profile}): thresholds ${s.thresholdsPassed ? 'PASSED' : 'FAILED'}`];
  out.push(`  requests ${fmt(v(s, 'http_reqs', 'count') || 0)} at ${fmt(v(s, 'http_reqs', 'rate') || 0)}/s; failed ${fmt(100 * (v(s, 'http_req_failed', 'rate') || 0))}%; checks ${fmt(100 * (v(s, 'checks', 'rate') || 0))}%`);
  out.push(`  latency avg ${fmt(v(s, 'http_req_duration', 'avg') || 0)} ms, p95 ${fmt(v(s, 'http_req_duration', 'p(95)') || 0)} ms, p99 ${fmt(v(s, 'http_req_duration', 'p(99)') || 0)} ms, max ${fmt(v(s, 'http_req_duration', 'max') || 0)} ms`);
  for (const t of s.thresholds.filter((x) => !x.ok)) out.push(`  FAILED threshold ${t.metric} ${t.threshold}`);
  for (const [k, val] of Object.entries(s.extra)) out.push(`  ${k}: ${typeof val === 'object' ? JSON.stringify(val) : val}`);
  return out.join('\n') + '\n';
}

/** export const handleSummary = summaryHandler('load', (data) => ({ ...extra notes })); */
export function summaryHandler(scenario, extraFn) {
  return function handleSummary(data) {
    const s = clean(data, scenario, extraFn ? extraFn(data) : {});
    const dir = (__ENV.RESULTS_DIR || 'perf/k6/results').replace(/\\/g, '/').replace(/\/$/, '');
    const stamp = s.generatedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const base = `${dir}/${scenario}-${s.target}-${s.profile}-${stamp}`;
    return {
      stdout: console_(s),
      [`${base}.json`]: JSON.stringify(s, null, 2),
      [`${base}.md`]: markdown(s),
    };
  };
}

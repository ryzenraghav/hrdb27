// One place where every request is built: session cookie, Origin and CSRF headers, metric tags and
// the statuses that count as success. Response bodies are discarded unless the caller needs one
// (ids or versions to continue a workflow); bodies are never logged or written to any report.
// Metrics are tagged with a route NAME (e.g. "GET /api/contacts/:id"), never the URL, so no id or
// search text reaches a summary.
import http from 'k6/http';

/**
 * request(ctx, session|null, method, path, {name, kind, expect, body, capture, csrf, origin, cookie, tags})
 *   kind: read | write | auth | health (used by thresholds)
 *   expect: statuses that are a success for this call (default [200])
 * Returns { res, json } (json only when capture is true and the body is JSON).
 */
export function request(ctx, s, method, path, opts = {}) {
  if (ctx.readOnly && method !== 'GET') throw new Error(`READ-ONLY: ${method} ${opts.name || ''} refused by the read-only target`);
  const headers = {};
  if (opts.cookie !== undefined) headers.cookie = opts.cookie;
  else if (s) headers.cookie = `${ctx.cookieName}=${s.token}`;
  if (method !== 'GET') {
    if (opts.origin !== null) headers.origin = opts.origin || ctx.origin;
    if (s && opts.csrf !== false) headers['x-csrf-token'] = s.csrf;
  }
  let body = null;
  if (opts.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.body); }
  const res = http.request(method, ctx.baseUrl + path, body, {
    headers,
    tags: Object.assign({ name: opts.name || `${method} ${path}`, kind: opts.kind || (method === 'GET' ? 'read' : 'write'), role: s ? s.role : 'anon' }, opts.tags || {}),
    responseCallback: http.expectedStatuses(...(opts.expect || [200])),
    responseType: opts.capture ? 'text' : 'none',
    timeout: opts.timeout || '60s',
  });
  let json = null;
  if (opts.capture && res.body) { try { json = JSON.parse(res.body); } catch (e) { json = null; } }
  return { res, json };
}

/** The error code of a JSON error reply (needs capture). */
export const errorCode = (r) => (r.json && r.json.error ? r.json.error.code : null);

// ─────────────────────────────────────────────────────────────
// HTTP CLIENT — the one place that talks to the HRDB backend.
//
// Contract (confirmed against backend/src/plugins/auth.ts and errors.ts):
//  - Same origin only. In development Vite proxies /api and /auth to the backend
//    (see vite.config.ts), so paths here are always relative, e.g. '/api/contacts'.
//  - The session lives in an HttpOnly cookie the browser sends by itself; this file never
//    sees it. Fetch uses credentials: 'same-origin'.
//  - POST / PUT / PATCH / DELETE need the X-CSRF-Token header. The token comes from the
//    sign-in and session responses (wired up in F2) and is kept in memory only: never in
//    localStorage, sessionStorage or a cookie written by the frontend.
//  - Every error response is { error: { code, message, details? } }. It becomes an ApiError.
//  - A 401 clears the CSRF token and tells whoever subscribed with onUnauthorized(). This
//    file never redirects: the auth layer decides what to do.
//
// This module has no imports on purpose, so it can be unit-tested with plain Node.
// ─────────────────────────────────────────────────────────────

export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/** Methods the backend treats as state-changing (Origin + CSRF checked). */
const UNSAFE_METHODS: ReadonlySet<HttpMethod> = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

export const CSRF_HEADER = 'X-CSRF-Token'

// ── Errors ──

/** One validation problem from a 400 validation_failed response. */
export interface ValidationIssue {
  path: string // JSON pointer into the request, e.g. '/hrName'
  message: string
}

/**
 * Every failed request becomes an ApiError.
 *  - status: HTTP status, or 0 when no response arrived (network down, proxy unreachable).
 *  - code: the backend's error code (e.g. 'validation_failed', 'csrf_failed'), or one of the
 *    client's own: 'network_error', 'http_error' (non-JSON error), 'invalid_response'.
 *  - details: the backend's details, untouched.
 *  - fieldErrors: for validation_failed, the first message per field, keyed by the backend's
 *    field name ('hrName', 'followUpDate', ...). Same property name the mock ApiError uses.
 */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown
  readonly fieldErrors: Record<string, string> | undefined

  constructor(message: string, status: number, code: string, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
    this.fieldErrors = code === 'validation_failed' ? toFieldErrors(details) : undefined
  }
}

export function isApiError(e: unknown): e is ApiError {
  return e instanceof ApiError
}

function isValidationIssue(v: unknown): v is ValidationIssue {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  return typeof o.path === 'string' && typeof o.message === 'string'
}

/** [{ path: '/hrName', message }] → { hrName: message }. Whole-request issues (path '') are left out. */
function toFieldErrors(details: unknown): Record<string, string> | undefined {
  if (!Array.isArray(details)) return undefined
  const out: Record<string, string> = {}
  for (const issue of details) {
    if (!isValidationIssue(issue)) continue
    const key = issue.path.replace(/^\//, '').replaceAll('/', '.')
    if (key !== '' && !(key in out)) out[key] = issue.message
  }
  return Object.keys(out).length > 0 ? out : undefined
}

interface ErrorEnvelope {
  error: { code: string; message: string; details?: unknown }
}

function isErrorEnvelope(v: unknown): v is ErrorEnvelope {
  if (typeof v !== 'object' || v === null) return false
  const e = (v as Record<string, unknown>).error
  if (typeof e !== 'object' || e === null) return false
  const o = e as Record<string, unknown>
  return typeof o.code === 'string' && typeof o.message === 'string'
}

function fallbackMessage(status: number): string {
  if (status === 401) return 'Please sign in again'
  if (status === 403) return 'You are not allowed to do that'
  if (status === 404) return 'Not found'
  if (status >= 500) return 'The server could not complete the request. Please try again.'
  return `Request failed (HTTP ${status})`
}

// ── CSRF token (memory only) ──

let csrfToken: string | null = null

/** Called by the auth layer with the csrfToken from sign-in or GET /auth/session. */
export function setCsrfToken(token: string | null): void {
  csrfToken = typeof token === 'string' && token.length > 0 ? token : null
}

export function getCsrfToken(): string | null {
  return csrfToken
}

export function clearCsrfToken(): void {
  csrfToken = null
}

// ── 401 notification ──

export type UnauthorizedListener = (error: ApiError) => void

const unauthorizedListeners = new Set<UnauthorizedListener>()

/** Subscribe to 401 responses. Returns an unsubscribe function. */
export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

function notifyUnauthorized(error: ApiError): void {
  for (const listener of [...unauthorizedListeners]) {
    try {
      listener(error)
    } catch {
      // A broken listener must not hide the original error from the caller.
    }
  }
}

// ── Requests ──

export type QueryValue = string | number | boolean | null | undefined
export type Query = Record<string, QueryValue | readonly QueryValue[]>

export interface RequestOptions {
  /** Query parameters. undefined / null / '' are skipped; arrays become 'a,b' (the backend's list format). */
  query?: Query
  /** JSON body. Leave undefined for no body (then no Content-Type is sent either). */
  body?: unknown
  signal?: AbortSignal
  /**
   * Set false for requests where a 401 is an expected answer (e.g. the start-up session check),
   * so listeners are not told. The CSRF token is still cleared.
   */
  notifyUnauthorized?: boolean
}

// Only used to parse and check paths; never contacted.
const PATH_BASE = 'http://hrdb.invalid'

function buildUrl(path: string, query: Query | undefined): string {
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new TypeError(`HTTP client paths must be relative to this site, e.g. '/api/contacts' (got '${path}')`)
  }
  const url = new URL(path, PATH_BASE)
  // Catches tricks such as '/\\other.site', which browsers read as '//other.site'.
  if (url.origin !== PATH_BASE) {
    throw new TypeError(`HTTP client paths must stay on this site (got '${path}')`)
  }
  for (const [key, raw] of Object.entries(query ?? {})) {
    const values = (Array.isArray(raw) ? raw : [raw]) as readonly QueryValue[]
    const kept = values.filter((v) => v !== undefined && v !== null && v !== '').map(String)
    if (kept.length > 0) url.searchParams.append(key, kept.join(','))
  }
  return `${url.pathname}${url.search}`
}

function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError'
}

/** Send one request. Resolves with the parsed JSON body, or undefined for an empty body / 204. */
export async function request<T = unknown>(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<T> {
  const url = buildUrl(path, options.query)

  const headers: Record<string, string> = { Accept: 'application/json' }
  let body: string | undefined
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  if (UNSAFE_METHODS.has(method) && csrfToken !== null) headers[CSRF_HEADER] = csrfToken

  let response: Response
  let text: string
  try {
    response = await globalThis.fetch(url, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: options.signal,
    })
    text = await response.text()
  } catch (e) {
    if (isAbortError(e)) throw e // callers that cancel (e.g. useAsync) expect the AbortError itself
    throw new ApiError('Could not reach the server. Check your connection and try again.', 0, 'network_error')
  }

  let parsed: unknown
  let isJson = true
  if (text.trim() !== '') {
    try {
      parsed = JSON.parse(text)
    } catch {
      isJson = false
    }
  }

  if (response.ok) {
    if (!isJson) throw new ApiError('Unexpected response from the server', response.status, 'invalid_response')
    return parsed as T
  }

  const error =
    isJson && isErrorEnvelope(parsed)
      ? new ApiError(parsed.error.message, response.status, parsed.error.code, parsed.error.details)
      : new ApiError(fallbackMessage(response.status), response.status, 'http_error')

  if (response.status === 401) {
    clearCsrfToken()
    if (options.notifyUnauthorized !== false) notifyUnauthorized(error)
  }
  throw error
}

type NoBody = Omit<RequestOptions, 'body'>

/** Shorthands. Type the result: http.get<Contact>('/api/contacts/…'). Use void for 204 routes. */
export const http = {
  get: <T = unknown>(path: string, options?: NoBody) => request<T>('GET', path, options),
  head: (path: string, options?: NoBody) => request<void>('HEAD', path, options),
  post: <T = unknown>(path: string, body?: unknown, options?: NoBody) => request<T>('POST', path, { ...options, body }),
  put: <T = unknown>(path: string, body?: unknown, options?: NoBody) => request<T>('PUT', path, { ...options, body }),
  patch: <T = unknown>(path: string, body?: unknown, options?: NoBody) => request<T>('PATCH', path, { ...options, body }),
  delete: <T = void>(path: string, options?: NoBody) => request<T>('DELETE', path, options),
}

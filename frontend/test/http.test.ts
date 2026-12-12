// Unit tests for src/api/http.ts, using Node's built-in test runner (no extra dependencies).
// Run from frontend/:  node --experimental-strip-types --test test/http.test.ts
// (The flag is needed on Node 22.6–22.17; from Node 22.18 TypeScript runs without it.)
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import {
  ApiError,
  CSRF_HEADER,
  clearCsrfToken,
  getCsrfToken,
  http,
  isApiError,
  onUnauthorized,
  request,
  setCsrfToken,
} from '../src/api/http.ts'

interface Call {
  url: string
  init: RequestInit
}

const realFetch = globalThis.fetch
let calls: Call[] = []

/** Replace fetch with one that records the call and answers with the given response. */
function respond(make: () => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return make()
  }) as typeof fetch
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
}

function sentHeaders(i = 0): Record<string, string> {
  return (calls[i]?.init.headers ?? {}) as Record<string, string>
}

async function rejection(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p
  } catch (e) {
    assert.ok(isApiError(e), `expected ApiError, got ${String(e)}`)
    return e
  }
  assert.fail('expected the request to fail')
}

beforeEach(() => {
  calls = []
  clearCsrfToken()
})

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('successful responses', () => {
  test('parses a JSON body and sends a relative, same-origin request', async () => {
    respond(() => json(200, { items: [{ id: 'c1' }], page: { page: 1, pageSize: 10, total: 1, totalPages: 1 } }))
    const data = await http.get<{ items: { id: string }[] }>('/api/contacts', {
      query: { q: 'arun kumar', status: ['Email sent', 'Call postponed'], ownerId: undefined, teamId: null, page: 2, internship: false, company: '' },
    })
    assert.deepEqual(data.items, [{ id: 'c1' }])
    assert.equal(calls.length, 1)
    const url = new URL(calls[0]!.url, 'http://x.invalid')
    assert.equal(calls[0]!.url.startsWith('/api/contacts?'), true)
    assert.equal(url.searchParams.get('q'), 'arun kumar')
    assert.equal(url.searchParams.get('status'), 'Email sent,Call postponed')
    assert.equal(url.searchParams.get('page'), '2')
    assert.equal(url.searchParams.get('internship'), 'false')
    for (const skipped of ['ownerId', 'teamId', 'company']) assert.equal(url.searchParams.has(skipped), false)
    assert.equal(calls[0]!.init.method, 'GET')
    assert.equal(sentHeaders().Accept, 'application/json')
    assert.equal(calls[0]!.init.cache, 'no-store')
  })

  test('HTTP 204 resolves with undefined', async () => {
    respond(() => new Response(null, { status: 204 }))
    assert.equal(await http.delete('/api/hr-pitch/abc'), undefined)
  })

  test('an empty 200 body resolves with undefined', async () => {
    respond(() => new Response('', { status: 200 }))
    assert.equal(await http.get('/health'), undefined)
  })

  test('a successful non-JSON body is an invalid_response error', async () => {
    respond(() => new Response('<html>index</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }))
    const err = await rejection(http.get('/api/contacts'))
    assert.equal(err.code, 'invalid_response')
    assert.equal(err.status, 200)
  })
})

describe('error responses', () => {
  test('the backend error envelope becomes an ApiError with code, message and details', async () => {
    respond(() => json(409, { error: { code: 'ed_locked', message: 'An assigned team ED cannot be deactivated' } }))
    const err = await rejection(http.patch('/api/users/u1', { isActive: false }))
    assert.ok(err instanceof Error)
    assert.equal(err.name, 'ApiError')
    assert.equal(err.status, 409)
    assert.equal(err.code, 'ed_locked')
    assert.equal(err.message, 'An assigned team ED cannot be deactivated')
    assert.equal(err.details, undefined)
    assert.equal(err.fieldErrors, undefined)
  })

  test('validation_failed details are kept and mapped to fieldErrors', async () => {
    const details = [
      { path: '/hrName', message: 'Too small' },
      { path: '/hrName', message: 'second message for the same field' },
      { path: '/owner/id', message: 'Invalid UUID' },
      { path: '', message: 'Provide at least one field' },
      { nonsense: true },
    ]
    respond(() => json(400, { error: { code: 'validation_failed', message: 'Request validation failed', details } }))
    const err = await rejection(http.post('/api/contacts', { hrName: '' }))
    assert.equal(err.status, 400)
    assert.equal(err.code, 'validation_failed')
    assert.deepEqual(err.details, details)
    assert.deepEqual(err.fieldErrors, { hrName: 'Too small', 'owner.id': 'Invalid UUID' })
  })

  test('a non-JSON error (e.g. an HTML proxy page) does not crash', async () => {
    respond(() => new Response('<html><body>Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))
    const err = await rejection(http.get('/api/dashboard'))
    assert.equal(err.status, 502)
    assert.equal(err.code, 'http_error')
    assert.match(err.message, /server/i)
  })

  test('JSON that is not the envelope is treated like a non-JSON error', async () => {
    respond(() => json(500, { message: 'something else' }))
    const err = await rejection(http.get('/api/dashboard'))
    assert.equal(err.status, 500)
    assert.equal(err.code, 'http_error')
  })

  test('an empty error body is handled', async () => {
    respond(() => new Response(null, { status: 404 }))
    const err = await rejection(http.get('/api/teams/x'))
    assert.equal(err.status, 404)
    assert.equal(err.code, 'http_error')
  })

  test('a network failure becomes status 0 / network_error', async () => {
    respond(() => {
      throw new TypeError('fetch failed')
    })
    const err = await rejection(http.get('/api/contacts'))
    assert.equal(err.status, 0)
    assert.equal(err.code, 'network_error')
  })

  test('an aborted request rethrows the AbortError itself', async () => {
    const controller = new AbortController()
    controller.abort()
    respond(() => {
      throw new DOMException('The operation was aborted.', 'AbortError')
    })
    await assert.rejects(http.get('/api/contacts', { signal: controller.signal }), (e: unknown) => {
      assert.equal((e as Error).name, 'AbortError')
      assert.equal(isApiError(e), false)
      return true
    })
    assert.equal(calls[0]!.init.signal, controller.signal)
  })
})

describe('CSRF token', () => {
  test('is kept in memory and can be set, read and cleared', () => {
    assert.equal(getCsrfToken(), null)
    setCsrfToken('tok-1')
    assert.equal(getCsrfToken(), 'tok-1')
    setCsrfToken('')
    assert.equal(getCsrfToken(), null)
    setCsrfToken('tok-2')
    clearCsrfToken()
    assert.equal(getCsrfToken(), null)
  })

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    test(`is sent on ${method}`, async () => {
      setCsrfToken('csrf-abc')
      respond(() => new Response(null, { status: 204 }))
      await request(method, '/api/hr-pitch/x')
      assert.equal(sentHeaders()[CSRF_HEADER], 'csrf-abc')
      assert.equal(CSRF_HEADER, 'X-CSRF-Token')
    })
  }

  for (const method of ['GET', 'HEAD'] as const) {
    test(`is never sent on ${method}`, async () => {
      setCsrfToken('csrf-abc')
      respond(() => new Response(null, { status: 200 }))
      await request(method, '/auth/session')
      assert.equal(CSRF_HEADER in sentHeaders(), false)
    })
  }

  test('an unsafe request without a token sends no CSRF header (sign-in case)', async () => {
    respond(() => json(200, { ok: true }))
    await http.post('/auth/google', { credential: 'id-token' })
    assert.equal(CSRF_HEADER in sentHeaders(), false)
  })

  test('the client never touches localStorage, sessionStorage or document.cookie', async () => {
    const trap = (name: string) =>
      new Proxy({}, { get: () => assert.fail(`${name} was accessed`), set: () => assert.fail(`${name} was written`) })
    const g = globalThis as Record<string, unknown>
    const saved = { localStorage: g.localStorage, sessionStorage: g.sessionStorage, document: g.document }
    g.localStorage = trap('localStorage')
    g.sessionStorage = trap('sessionStorage')
    g.document = trap('document')
    try {
      setCsrfToken('csrf-abc')
      respond(() => json(200, { ok: true }))
      await http.post('/api/contacts', { hrName: 'A' })
      await http.get('/api/contacts')
      assert.equal(getCsrfToken(), 'csrf-abc')
    } finally {
      Object.assign(g, saved)
    }
  })
})

describe('JSON bodies and credentials', () => {
  test('a JSON body is serialised with a JSON Content-Type', async () => {
    respond(() => json(201, { id: 'c1' }))
    await http.post('/api/contacts', { hrName: 'Arun', internship: true })
    assert.equal(calls[0]!.init.body, JSON.stringify({ hrName: 'Arun', internship: true }))
    assert.equal(sentHeaders()['Content-Type'], 'application/json')
  })

  test('no body means no Content-Type (Fastify rejects an empty JSON body)', async () => {
    setCsrfToken('csrf-abc')
    respond(() => new Response(null, { status: 204 }))
    await http.post('/auth/logout')
    assert.equal(calls[0]!.init.body, undefined)
    assert.equal('Content-Type' in sentHeaders(), false)
  })

  test("every request uses credentials: 'same-origin'", async () => {
    respond(() => new Response(null, { status: 204 }))
    await http.get('/auth/session')
    await http.post('/auth/logout')
    await http.patch('/api/contacts/c1', { status: 'Email sent' })
    await http.delete('/api/hr-pitch/p1')
    assert.equal(calls.length, 4)
    for (const c of calls) assert.equal(c.init.credentials, 'same-origin')
  })

  for (const bad of ['https://evil.example/api', '//evil.example/api', '/\\evil.example/api', 'api/contacts', '']) {
    test(`rejects the non-relative path '${bad}' without sending anything`, async () => {
      respond(() => json(200, {}))
      await assert.rejects(http.get(bad), TypeError)
      assert.equal(calls.length, 0)
    })
  }
})

describe('401 notification', () => {
  test('a 401 notifies listeners, clears the CSRF token and still rejects', async () => {
    const seen: ApiError[] = []
    const off = onUnauthorized((e) => seen.push(e))
    try {
      setCsrfToken('csrf-abc')
      respond(() => json(401, { error: { code: 'unauthenticated', message: 'Authentication required' } }))
      const err = await rejection(http.get('/api/contacts'))
      assert.equal(err.status, 401)
      assert.equal(err.code, 'unauthenticated')
      assert.equal(seen.length, 1)
      assert.equal(seen[0], err)
      assert.equal(getCsrfToken(), null)
    } finally {
      off()
    }
  })

  test('notifyUnauthorized: false skips listeners but still clears the token', async () => {
    let count = 0
    const off = onUnauthorized(() => count++)
    try {
      setCsrfToken('csrf-abc')
      respond(() => json(401, { error: { code: 'unauthenticated', message: 'Authentication required' } }))
      await rejection(http.get('/auth/session', { notifyUnauthorized: false }))
      assert.equal(count, 0)
      assert.equal(getCsrfToken(), null)
    } finally {
      off()
    }
  })

  test('unsubscribe stops notifications; other statuses never notify', async () => {
    let count = 0
    const off = onUnauthorized(() => count++)
    respond(() => json(403, { error: { code: 'csrf_failed', message: 'Missing or invalid CSRF token' } }))
    await rejection(http.post('/api/contacts', {}))
    assert.equal(count, 0)
    off()
    respond(() => json(401, { error: { code: 'unauthenticated', message: 'Authentication required' } }))
    await rejection(http.get('/api/contacts'))
    assert.equal(count, 0)
  })

  test('a throwing listener does not hide the error or stop other listeners', async () => {
    let reached = false
    const offA = onUnauthorized(() => {
      throw new Error('listener bug')
    })
    const offB = onUnauthorized(() => {
      reached = true
    })
    try {
      respond(() => new Response('Unauthorized', { status: 401 }))
      const err = await rejection(http.get('/api/contacts'))
      assert.equal(err.status, 401)
      assert.equal(err.code, 'http_error')
      assert.equal(reached, true)
    } finally {
      offA()
      offB()
    }
  })

  test('the client makes exactly one request on 401 (no retry, no redirect)', async () => {
    const off = onUnauthorized(() => {})
    try {
      respond(() => json(401, { error: { code: 'unauthenticated', message: 'Authentication required' } }))
      await rejection(http.get('/api/contacts'))
      assert.equal(calls.length, 1)
    } finally {
      off()
    }
  })
})

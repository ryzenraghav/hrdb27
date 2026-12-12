// Unit tests for the auth API calls (src/api/auth.ts) and the auth state machine
// (src/context/authState.ts), using Node's built-in test runner.
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { restoreSession, signInWithGoogle, signOut, type AuthUser } from '../src/api/auth.ts'
import { ApiError, CSRF_HEADER, clearCsrfToken, getCsrfToken, onUnauthorized, setCsrfToken } from '../src/api/http.ts'
import { authReducer, initialAuthState, SESSION_ENDED_NOTICE, type AuthState } from '../src/context/authState.ts'

interface Call {
  url: string
  init: RequestInit
}

const realFetch = globalThis.fetch
let calls: Call[] = []
let notified = 0
let unsubscribe: () => void = () => {}

function respond(make: () => Response | Promise<Response>): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return make()
  }) as typeof fetch
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function headers(i = 0): Record<string, string> {
  return (calls[i]?.init.headers ?? {}) as Record<string, string>
}

const USER: AuthUser = { id: '7d0c0a52-1111-4222-8333-444455556666', name: 'Arun Kumar', email: 'arun@svce.ac.in', role: 'ed', teamId: 'a1b2c3d4-0000-4000-8000-000000000001' }
const SESSION_BODY = { user: USER, session: { expiresAt: '2026-12-12T06:00:00.000Z' }, csrfToken: 'csrf-from-server' }
const unauthenticated = () => json(401, { error: { code: 'unauthenticated', message: 'Authentication required' } })

beforeEach(() => {
  calls = []
  notified = 0
  clearCsrfToken()
  unsubscribe = onUnauthorized(() => notified++)
})

afterEach(() => {
  unsubscribe()
  globalThis.fetch = realFetch
})

describe('restoreSession (GET /auth/session)', () => {
  test('a valid session returns the user and stores the CSRF token in memory', async () => {
    respond(() => json(200, SESSION_BODY))
    const result = await restoreSession()
    assert.deepEqual(result, { kind: 'authenticated', user: USER, expiresAt: SESSION_BODY.session.expiresAt })
    assert.equal(getCsrfToken(), 'csrf-from-server')
    assert.equal(calls[0]!.url, '/auth/session')
    assert.equal(calls[0]!.init.method, 'GET')
    assert.equal(calls[0]!.init.credentials, 'same-origin')
    assert.equal(CSRF_HEADER in headers(), false)
  })

  test('401 means signed out: token cleared and no global 401 notification', async () => {
    setCsrfToken('stale')
    respond(unauthenticated)
    assert.deepEqual(await restoreSession(), { kind: 'unauthenticated' })
    assert.equal(getCsrfToken(), null)
    assert.equal(notified, 0)
  })

  test('a server error is an error, not "signed out"', async () => {
    respond(() => json(503, { error: { code: 'service_unavailable', message: 'Database is not reachable' } }))
    const result = await restoreSession()
    assert.equal(result.kind, 'error')
    assert.equal(result.kind === 'error' && result.error.status, 503)
    assert.equal(notified, 0)
  })

  test('a network failure is an error, not "signed out"', async () => {
    respond(() => {
      throw new TypeError('fetch failed')
    })
    const result = await restoreSession()
    assert.equal(result.kind, 'error')
    assert.equal(result.kind === 'error' && result.error.code, 'network_error')
  })

  test('a malformed body is rejected and nothing is stored', async () => {
    for (const body of [
      { ...SESSION_BODY, csrfToken: '' },
      { ...SESSION_BODY, user: { ...USER, role: 'superuser' } },
      { ...SESSION_BODY, user: { ...USER, id: 42 } },
      { user: USER, csrfToken: 'x' },
      'not an object',
    ]) {
      clearCsrfToken()
      respond(() => json(200, body))
      const result = await restoreSession()
      assert.equal(result.kind, 'error')
      assert.equal(result.kind === 'error' && result.error.code, 'invalid_response')
      assert.equal(getCsrfToken(), null)
    }
  })

  test('a cancelled check rethrows the AbortError', async () => {
    const controller = new AbortController()
    controller.abort()
    respond(() => {
      throw new DOMException('aborted', 'AbortError')
    })
    await assert.rejects(restoreSession(controller.signal), { name: 'AbortError' })
  })
})

describe('signInWithGoogle (POST /auth/google)', () => {
  test('posts { credential } as JSON and stores the returned CSRF token', async () => {
    respond(() => json(200, SESSION_BODY))
    const result = await signInWithGoogle('google-id-token')
    assert.deepEqual(result, { user: USER, expiresAt: SESSION_BODY.session.expiresAt })
    assert.equal(calls[0]!.url, '/auth/google')
    assert.equal(calls[0]!.init.method, 'POST')
    assert.equal(calls[0]!.init.body, JSON.stringify({ credential: 'google-id-token' }))
    assert.equal(headers()['Content-Type'], 'application/json')
    assert.equal(CSRF_HEADER in headers(), false)
    assert.equal(getCsrfToken(), 'csrf-from-server')
  })

  test('a refusal keeps the backend code and message, clears the token and does not notify', async () => {
    for (const [status, code, message] of [
      [403, 'not_registered', 'This Google account is not registered in HRDB. Ask the administrator to add you.'],
      [403, 'account_inactive', 'This HRDB account is inactive.'],
      [403, 'domain_not_allowed', 'Sign in with your @svce.ac.in Google account.'],
      [401, 'invalid_google_token', 'The Google sign-in token is invalid or expired.'],
      [503, 'auth_not_configured', 'Google sign-in is not configured.'],
    ] as const) {
      setCsrfToken('stale')
      respond(() => json(status, { error: { code, message } }))
      await assert.rejects(signInWithGoogle('google-id-token'), (e: unknown) => {
        assert.ok(e instanceof ApiError)
        assert.equal(e.status, status)
        assert.equal(e.code, code)
        assert.equal(e.message, message)
        return true
      })
      assert.equal(getCsrfToken(), null)
    }
    assert.equal(notified, 0)
  })

  test('an empty credential is refused without calling the backend', async () => {
    respond(() => json(200, SESSION_BODY))
    await assert.rejects(signInWithGoogle(''), { code: 'missing_credential' })
    assert.equal(calls.length, 0)
  })

  test('the credential and tokens are never written to browser storage', async () => {
    const writes: string[] = []
    const storage = () => ({
      setItem: (k: string) => writes.push(k),
      getItem: () => null,
      removeItem: () => {},
    })
    const g = globalThis as Record<string, unknown>
    const saved = { localStorage: g.localStorage, sessionStorage: g.sessionStorage }
    g.localStorage = storage()
    g.sessionStorage = storage()
    try {
      respond(() => json(200, SESSION_BODY))
      await signInWithGoogle('google-id-token')
      respond(() => json(200, SESSION_BODY))
      await restoreSession()
      respond(() => new Response(null, { status: 204 }))
      await signOut()
      assert.deepEqual(writes, [])
    } finally {
      Object.assign(g, saved)
    }
  })
})

describe('signOut (POST /auth/logout)', () => {
  test('sends the CSRF token and no body or Content-Type, then clears the token', async () => {
    setCsrfToken('csrf-abc')
    respond(() => new Response(null, { status: 204 }))
    await signOut()
    assert.equal(calls[0]!.url, '/auth/logout')
    assert.equal(calls[0]!.init.method, 'POST')
    assert.equal(calls[0]!.init.body, undefined)
    assert.equal('Content-Type' in headers(), false)
    assert.equal(headers()[CSRF_HEADER], 'csrf-abc')
    assert.equal(getCsrfToken(), null)
  })

  test('401 (already signed out) counts as signed out', async () => {
    setCsrfToken('csrf-abc')
    respond(unauthenticated)
    await signOut()
    assert.equal(getCsrfToken(), null)
    assert.equal(notified, 0)
  })

  test('other failures throw and keep the token (the session may still be alive)', async () => {
    setCsrfToken('csrf-abc')
    respond(() => json(403, { error: { code: 'csrf_failed', message: 'Missing or invalid CSRF token' } }))
    await assert.rejects(signOut(), { code: 'csrf_failed' })
    assert.equal(getCsrfToken(), 'csrf-abc')
    respond(() => {
      throw new TypeError('fetch failed')
    })
    await assert.rejects(signOut(), { code: 'network_error' })
    assert.equal(getCsrfToken(), 'csrf-abc')
  })
})

describe('auth state machine', () => {
  const signedIn: AuthState = { status: 'authenticated', user: USER, expiresAt: 'x' }

  test('starts in "checking" (nothing protected renders yet)', () => {
    assert.deepEqual(initialAuthState, { status: 'checking' })
  })

  test('session check outcomes', () => {
    assert.deepEqual(authReducer(initialAuthState, { type: 'restored', user: USER, expiresAt: 'x' }), signedIn)
    assert.deepEqual(authReducer(initialAuthState, { type: 'noSession' }), { status: 'unauthenticated', notice: null })
    const error = new ApiError('Could not reach the server.', 0, 'network_error')
    assert.deepEqual(authReducer(initialAuthState, { type: 'checkFailed', error }), { status: 'error', error })
    assert.deepEqual(authReducer({ status: 'error', error }, { type: 'check' }), { status: 'checking' })
  })

  test('sign in and sign out', () => {
    const out: AuthState = { status: 'unauthenticated', notice: null }
    assert.deepEqual(authReducer(out, { type: 'signedIn', user: USER, expiresAt: 'x' }), signedIn)
    assert.deepEqual(authReducer(signedIn, { type: 'signedOut' }), out)
  })

  test('a 401 while signed in ends the session with a notice', () => {
    assert.deepEqual(authReducer(signedIn, { type: 'sessionExpired' }), { status: 'unauthenticated', notice: SESSION_ENDED_NOTICE })
  })

  test('a 401 while not signed in changes nothing (no loop)', () => {
    for (const state of [
      { status: 'checking' },
      { status: 'unauthenticated', notice: null },
      { status: 'error', error: new ApiError('x', 0, 'network_error') },
    ] as AuthState[]) {
      assert.equal(authReducer(state, { type: 'sessionExpired' }), state)
    }
  })
})

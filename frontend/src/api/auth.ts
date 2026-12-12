// ─────────────────────────────────────────────────────────────
// AUTH API — the three backend calls behind signing in and out.
// Contract (backend/src/modules/auth/auth.routes.ts):
//   GET  /auth/session          → 200 { user, session: { expiresAt }, csrfToken } | 401
//   POST /auth/google {credential} → 200 same body | 401 invalid_google_token | 403 (not_registered,
//                                  account_inactive, domain_not_allowed, ...) | 503
//   POST /auth/logout           → 204 always (needs X-CSRF-Token while the session is valid)
// The backend checks the Google token, verified email, domain, registration and account status.
// This file does not repeat those checks.
//
// Imports use explicit .ts extensions so these functions can be unit-tested with plain Node.
// ─────────────────────────────────────────────────────────────
import { ApiError, clearCsrfToken, http, setCsrfToken } from './http.ts'
import { ROLES, type Role } from '../lib/constants.ts'
import type { AuthUser } from '../lib/types'

export type { AuthUser }

export interface SignedIn {
  user: AuthUser
  expiresAt: string
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

function isRole(v: unknown): v is Role {
  return (ROLES as readonly unknown[]).includes(v)
}

/** Checks the session body before anything is trusted or stored. */
function parseSessionBody(body: unknown): SignedIn & { csrfToken: string } {
  const invalid = () => new ApiError('Unexpected sign-in response from the server', 200, 'invalid_response')
  if (!isRecord(body) || !isRecord(body.user) || !isRecord(body.session)) throw invalid()
  const { csrfToken } = body
  const { expiresAt } = body.session
  const { id, name, email, role, teamId } = body.user
  if (typeof csrfToken !== 'string' || csrfToken === '') throw invalid()
  if (typeof expiresAt !== 'string') throw invalid()
  if (typeof id !== 'string' || typeof email !== 'string') throw invalid()
  if (name !== null && typeof name !== 'string') throw invalid()
  if (teamId !== null && typeof teamId !== 'string') throw invalid()
  if (!isRole(role)) throw invalid()
  return { user: { id, name, email, role, teamId }, expiresAt, csrfToken }
}

export type RestoreResult =
  | ({ kind: 'authenticated' } & SignedIn)
  | { kind: 'unauthenticated' }
  | { kind: 'error'; error: ApiError }

/**
 * Start-up check. 401 is an expected answer here, so global 401 listeners are not told.
 * Only a 401 means "signed out": network and server errors come back as kind 'error'.
 * A cancelled check rethrows the AbortError.
 */
export async function restoreSession(signal?: AbortSignal): Promise<RestoreResult> {
  try {
    const body = parseSessionBody(await http.get<unknown>('/auth/session', { signal, notifyUnauthorized: false }))
    setCsrfToken(body.csrfToken)
    return { kind: 'authenticated', user: body.user, expiresAt: body.expiresAt }
  } catch (e) {
    if (!(e instanceof ApiError)) throw e
    if (e.status === 401) {
      clearCsrfToken()
      return { kind: 'unauthenticated' }
    }
    return { kind: 'error', error: e }
  }
}

/**
 * Exchange the Google ID token ("credential") for an HRDB session. The credential is sent once
 * and never kept. Throws ApiError with the backend's code and message on refusal.
 */
export async function signInWithGoogle(credential: string): Promise<SignedIn> {
  if (typeof credential !== 'string' || credential === '') {
    throw new ApiError('Google did not return a sign-in credential. Please try again.', 0, 'missing_credential')
  }
  try {
    // A refused sign-in can be a 401; that is not an expired session, so listeners are not told.
    const body = parseSessionBody(await http.post<unknown>('/auth/google', { credential }, { notifyUnauthorized: false }))
    setCsrfToken(body.csrfToken)
    return { user: body.user, expiresAt: body.expiresAt }
  } catch (e) {
    clearCsrfToken() // the backend ends any earlier session of this browser before refusing
    throw e
  }
}

/**
 * End this browser's session. No body is sent (and so no JSON Content-Type).
 * Resolves on 204, or on 401 (already signed out). Any other failure throws and leaves the
 * CSRF token in place, because the session may still be alive on the server.
 */
export async function signOut(): Promise<void> {
  try {
    await http.post<void>('/auth/logout', undefined, { notifyUnauthorized: false })
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      clearCsrfToken()
      return
    }
    throw e
  }
  clearCsrfToken()
}

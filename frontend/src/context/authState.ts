// The sign-in state machine, kept free of React so it can be unit-tested with plain Node.
//
//   checking ──restored──────────▶ authenticated ──signedOut──────▶ unauthenticated
//      │ └────noSession──────────▶ unauthenticated ──signedIn──▶ authenticated
//      └──────checkFailed────────▶ error ──check──▶ checking
//   authenticated ──sessionExpired (a 401 from any API call)──▶ unauthenticated (with a notice)
import type { ApiError } from '../api/http.ts'
import type { AuthUser } from '../api/auth.ts'

export type AuthState =
  | { status: 'checking' }
  | { status: 'authenticated'; user: AuthUser; expiresAt: string }
  | { status: 'unauthenticated'; notice: string | null }
  | { status: 'error'; error: ApiError }

export type AuthStatus = AuthState['status']

export type AuthEvent =
  | { type: 'check' }
  | { type: 'restored'; user: AuthUser; expiresAt: string }
  | { type: 'noSession' }
  | { type: 'checkFailed'; error: ApiError }
  | { type: 'signedIn'; user: AuthUser; expiresAt: string }
  | { type: 'signedOut' }
  | { type: 'sessionExpired' }

export const SESSION_ENDED_NOTICE = 'Your session has ended. Please sign in again.'

export const initialAuthState: AuthState = { status: 'checking' }

export function authReducer(state: AuthState, event: AuthEvent): AuthState {
  switch (event.type) {
    case 'check':
      return { status: 'checking' }
    case 'restored':
    case 'signedIn':
      return { status: 'authenticated', user: event.user, expiresAt: event.expiresAt }
    case 'noSession':
    case 'signedOut':
      return { status: 'unauthenticated', notice: null }
    case 'checkFailed':
      return { status: 'error', error: event.error }
    case 'sessionExpired':
      // Only a signed-in user can lose a session; anything else (e.g. a stray 401 while
      // signed out) changes nothing, so there is no loop.
      return state.status === 'authenticated' ? { status: 'unauthenticated', notice: SESSION_ENDED_NOTICE } : state
  }
}

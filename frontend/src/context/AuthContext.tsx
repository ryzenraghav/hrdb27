import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useState, type ReactNode } from 'react'
import { restoreSession, signInWithGoogle as apiSignIn, signOut as apiSignOut, type AuthUser } from '../api/auth'
import { ApiError, onUnauthorized } from '../api/http'
import { disableGoogleAutoSelect } from '../lib/googleIdentity'
import { authReducer, initialAuthState, type AuthStatus } from './authState'

// Holds "who is signed in" so every page can read it with useAuth().
// Identity comes only from the backend session (HttpOnly cookie); nothing is kept in browser storage.
interface AuthContextValue {
  status: AuthStatus
  /** The backend user while signed in. */
  user: AuthUser | null
  /** True while the start-up session check runs. */
  loading: boolean
  /** Why the start-up check failed (network / server), when status is 'error'. */
  error: ApiError | null
  /** A message for the sign-in page, e.g. after the session ended. */
  notice: string | null
  /** Exchange a Google credential for a session. Throws ApiError when the backend refuses. */
  signInWithGoogle: (credential: string | undefined) => Promise<void>
  /** End the session on the server. Throws ApiError if that fails (you stay signed in). */
  signOut: () => Promise<void>
  /** Run the session check again after an error. */
  retry: () => void
}

const AuthContext = createContext<AuthContextValue | null>(null)

// The pre-backend demo stored a pretend identity under this key. Nothing reads it any more;
// remove it from browsers that still have it. Identity comes only from the session cookie.
try {
  localStorage.removeItem('hrdb.mockUser')
} catch {
  // storage unavailable (e.g. blocked): nothing to clean up
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(authReducer, initialAuthState)
  const [attempt, setAttempt] = useState(0)

  // Start-up (and retry): ask the backend who we are. A 401 here is expected and is not
  // broadcast; only a 401 means signed out. The check is cancelled if the provider unmounts.
  useEffect(() => {
    const controller = new AbortController()
    restoreSession(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return
        if (result.kind === 'authenticated') dispatch({ type: 'restored', user: result.user, expiresAt: result.expiresAt })
        else if (result.kind === 'unauthenticated') dispatch({ type: 'noSession' })
        else dispatch({ type: 'checkFailed', error: result.error })
      })
      .catch(() => {
        // Only a cancelled check (or a bug) lands here. Never treat it as "signed out".
        if (!controller.signal.aborted) {
          dispatch({ type: 'checkFailed', error: new ApiError('Could not check your sign-in. Please try again.', 0, 'unexpected_error') })
        }
      })
    return () => controller.abort()
  }, [attempt])

  // Any later 401 from the API (expired, revoked or deactivated session) signs this browser out.
  // The HTTP client has already cleared the CSRF token. No retries, no redirects from here:
  // the router sends the user to /login once the state changes.
  useEffect(() => onUnauthorized(() => dispatch({ type: 'sessionExpired' })), [])

  const user = state.status === 'authenticated' ? state.user : null

  const signInWithGoogle = useCallback(async (credential: string | undefined) => {
    const result = await apiSignIn(credential ?? '')
    dispatch({ type: 'signedIn', user: result.user, expiresAt: result.expiresAt })
  }, [])

  const signOut = useCallback(async () => {
    await apiSignOut()
    disableGoogleAutoSelect()
    dispatch({ type: 'signedOut' })
  }, [])

  const retry = useCallback(() => {
    dispatch({ type: 'check' })
    setAttempt((n) => n + 1)
  }, [])

  const value = useMemo<AuthContextValue>(
    () => ({
      status: state.status,
      user,
      loading: state.status === 'checking',
      error: state.status === 'error' ? state.error : null,
      notice: state.status === 'unauthenticated' ? state.notice : null,
      signInWithGoogle,
      signOut,
      retry,
    }),
    [state, user, signInWithGoogle, signOut, retry],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}

/** The backend user, guaranteed to exist (use inside protected pages). */
export function useCurrentUser(): AuthUser {
  const { user } = useAuth()
  if (!user) throw new Error('Not signed in')
  return user
}

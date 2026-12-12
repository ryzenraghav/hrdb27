import { useCallback, useEffect, useRef, useState } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { Info, Loader2, Settings, ShieldAlert } from 'lucide-react'
import { Button } from '../components/ui/Button'
import { HOME } from '../components/nav'
import { useAuth } from '../context/AuthContext'
import { GOOGLE_CLIENT_ID } from '../lib/config'
import { releaseGoogleSignIn, renderGoogleSignInButton } from '../lib/googleIdentity'

/** Where to go after signing in: the page that sent us here, if it is a page of this app. */
function returnPath(state: unknown): string | null {
  const from = (state as { from?: unknown } | null)?.from
  if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('//') || from.startsWith('/login')) return null
  return from
}

/** Google's own "Continue with Google" button (drawn by Google Identity Services). */
function GoogleSignInButton({ clientId, onCredential }: { clientId: string; onCredential: (credential: string | undefined) => void }) {
  const container = useRef<HTMLDivElement>(null)
  const latest = useRef(onCredential)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    latest.current = onCredential
  }, [onCredential])

  useEffect(() => {
    const el = container.current
    if (!el) return
    let active = true
    const handler = (credential: string | undefined) => {
      if (active) latest.current(credential)
    }
    setReady(false)
    setLoadError(null)
    const width = Math.min(400, Math.max(200, Math.floor(el.clientWidth || 320)))
    renderGoogleSignInButton(el, clientId, handler, {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      text: 'continue_with',
      shape: 'rectangular',
      logo_alignment: 'left',
      width,
    })
      .then(() => active && setReady(true))
      .catch((e: unknown) => active && setLoadError(e instanceof Error ? e.message : 'Could not load Google Sign-In.'))
    return () => {
      active = false
      releaseGoogleSignIn(handler)
      el.replaceChildren()
    }
  }, [clientId, attempt])

  return (
    <div>
      <div ref={container} className="flex min-h-11 w-full justify-center" />
      {!ready && !loadError && (
        <p className="flex items-center justify-center gap-2 text-sm text-slate-500" role="status">
          <Loader2 className="size-4 animate-spin" /> Loading Google Sign-In…
        </p>
      )}
      {loadError && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="alert">
          <p>{loadError}</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
        </div>
      )}
    </div>
  )
}

export default function Login() {
  const { status, user, notice, signInWithGoogle } = useAuth()
  const location = useLocation()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleCredential = useCallback(
    async (credential: string | undefined) => {
      setBusy(true)
      setError(null)
      try {
        await signInWithGoogle(credential)
      } catch (e) {
        // The backend's message is written for the user (not registered, inactive, wrong domain, ...).
        setError(e instanceof Error ? e.message : 'Sign-in failed. Please try again.')
      } finally {
        setBusy(false)
      }
    },
    [signInWithGoogle],
  )

  if (status === 'authenticated' && user) return <Navigate to={returnPath(location.state) ?? HOME[user.role]} replace />

  return (
    <div className="grid min-h-dvh lg:grid-cols-2">
      {/* Left brand panel (desktop only) */}
      <div className="relative hidden overflow-hidden bg-brand-900 p-12 text-white lg:flex lg:flex-col lg:justify-between">
        <div className="flex items-center gap-2.5">
          <div className="grid size-9 place-items-center rounded-lg bg-white/15 font-bold">H</div>
          <span className="text-lg font-semibold">HRDB</span>
        </div>
        <div>
          <h1 className="max-w-md text-4xl font-semibold leading-tight tracking-tight">Every HR contact, one shared place.</h1>
          <p className="mt-4 max-w-md text-brand-200">
            Track who has been called, who said yes, and who to follow up with, without stepping on your teammates' contacts.
          </p>
        </div>
        <p className="text-sm text-brand-200">Mock Placements · HR outreach</p>
        <div className="pointer-events-none absolute -right-24 -bottom-24 size-96 rounded-full bg-brand-500/30 blur-3xl" />
      </div>

      {/* Sign-in panel */}
      <div className="flex items-center justify-center p-6">
        <div className="w-full max-w-sm">
          <div className="mb-8 lg:hidden">
            <div className="grid size-10 place-items-center rounded-xl bg-brand-600 font-bold text-white">H</div>
          </div>
          <h2 className="text-2xl font-semibold tracking-tight">Sign in to HRDB</h2>
          <p className="mt-2 text-sm text-slate-500">Use your SVCE Google account. Your ED or the Admin must have added it to HRDB.</p>

          {notice && !error && (
            <div className="mt-6 flex gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700" role="status">
              <Info className="size-5 shrink-0 text-slate-500" />
              <p>{notice}</p>
            </div>
          )}

          {error && (
            <div className="mt-6 flex gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm" role="alert">
              <ShieldAlert className="size-5 shrink-0 text-red-500" />
              <p className="font-medium text-red-800">{error}</p>
            </div>
          )}

          <div className="mt-8">
            {GOOGLE_CLIENT_ID === null ? (
              <div className="flex gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900" role="alert">
                <Settings className="size-5 shrink-0 text-amber-600" />
                <div>
                  <p className="font-medium">Google Sign-In is not configured</p>
                  <p className="mt-1">
                    This build has no Google client id. Set <code>VITE_GOOGLE_CLIENT_ID</code> in <code>frontend/.env.local</code> and restart
                    the dev server.
                  </p>
                </div>
              </div>
            ) : (
              <div className={busy ? 'pointer-events-none opacity-60' : undefined} aria-busy={busy}>
                <GoogleSignInButton clientId={GOOGLE_CLIENT_ID} onCredential={handleCredential} />
              </div>
            )}
            {busy && (
              <p className="mt-3 flex items-center justify-center gap-2 text-sm text-slate-500" role="status">
                <Loader2 className="size-4 animate-spin" /> Signing you in…
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

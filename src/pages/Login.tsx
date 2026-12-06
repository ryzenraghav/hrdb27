import { useState } from 'react'
import { Navigate } from 'react-router-dom'
import { ShieldAlert } from 'lucide-react'
import { mockAccounts, mockSignInUnknown } from '../api/auth'
import { Button } from '../components/ui/Button'
import { HOME } from '../components/nav'
import { useAuth } from '../context/AuthContext'
import { ROLE_LABEL } from '../lib/constants'
import { initials } from '../lib/format'

function GoogleIcon() {
  return (
    <svg className="size-5" viewBox="0 0 24 24" aria-hidden="true">
      <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1z" />
      <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z" />
      <path fill="#FBBC05" d="M5.84 14.1A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.1V7.06H2.18A11 11 0 0 0 1 12c0 1.78.43 3.46 1.18 4.94l3.66-2.84z" />
      <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1A11 11 0 0 0 2.18 7.06l3.66 2.84C6.71 7.31 9.14 5.38 12 5.38z" />
    </svg>
  )
}

export default function Login() {
  const { profile, signIn } = useAuth()
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  if (profile) return <Navigate to={HOME[profile.role]} replace />

  async function choose(id: string | null) {
    setBusy(id ?? 'unknown')
    setError(null)
    try {
      if (id) await signIn(id)
      else await mockSignInUnknown()
    } catch (e) {
      setError((e as Error).message)
      setPicking(false)
    } finally {
      setBusy(null)
    }
  }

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
          <p className="mt-2 text-sm text-slate-500">Use the Google account your team lead added for you.</p>

          {error && (
            <div className="mt-6 flex gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm" role="alert">
              <ShieldAlert className="size-5 shrink-0 text-red-500" />
              <div>
                <p className="font-medium text-red-800">{error}</p>
                <p className="mt-1 text-red-700">This Google account isn't on the HRDB list. Ask your ED or the Admin to add your email.</p>
              </div>
            </div>
          )}

          {!picking ? (
            <Button variant="secondary" className="mt-8 h-11 w-full" icon={<GoogleIcon />} onClick={() => setPicking(true)}>
              Continue with Google
            </Button>
          ) : (
            // DEMO ONLY: stands in for the Google popup until Raghav connects real auth.
            <div className="mt-8 rounded-xl border border-slate-200 bg-white shadow-sm">
              <p className="border-b border-slate-100 px-4 py-3 text-xs font-medium tracking-wide text-slate-500 uppercase">
                Demo mode · choose an account
              </p>
              <ul className="max-h-80 divide-y divide-slate-100 overflow-y-auto">
                {mockAccounts().map((u) => (
                  <li key={u.id}>
                    <button
                      onClick={() => choose(u.id)}
                      disabled={!!busy}
                      className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-slate-50 disabled:opacity-60"
                    >
                      <span className="grid size-8 place-items-center rounded-full bg-brand-100 text-xs font-semibold text-brand-700">
                        {initials(u.name)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{u.name}</span>
                        <span className="block truncate text-xs text-slate-500">{u.email}</span>
                      </span>
                      <span className="text-xs text-slate-500">{u.is_active ? ROLE_LABEL[u.role] : 'Inactive'}</span>
                    </button>
                  </li>
                ))}
                <li>
                  <button onClick={() => choose(null)} className="w-full px-4 py-2.5 text-left text-sm text-slate-500 hover:bg-slate-50">
                    stranger@gmail.com <span className="text-xs">(not on the list)</span>
                  </button>
                </li>
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

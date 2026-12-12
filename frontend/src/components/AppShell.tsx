import { useState } from 'react'
import { NavLink, Outlet } from 'react-router-dom'
import { LogOut, Menu, X } from 'lucide-react'
import { useAuth, useCurrentUser } from '../context/AuthContext'
import { useMyTeam } from '../hooks/useMyTeam'
import { useToast } from './ui/Toast'
import { ROLE_LABEL } from '../lib/constants'
import { displayName, initials } from '../lib/format'
import { NAV } from './nav'

function Logo() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="grid size-8 place-items-center rounded-lg bg-brand-600 text-sm font-bold text-white">H</div>
      <span className="text-lg font-semibold tracking-tight text-slate-900">HRDB</span>
    </div>
  )
}

function ProfileMenu() {
  const me = useCurrentUser()
  const team = useMyTeam()
  const name = displayName(me)
  const { signOut } = useAuth()
  const toast = useToast()
  const [signingOut, setSigningOut] = useState(false)

  // If the server could not end the session, say so and stay signed in (the session may still
  // be alive). On success the router returns to /login.
  async function handleSignOut() {
    setSigningOut(true)
    try {
      await signOut()
    } catch (e) {
      toast.error(e instanceof Error ? `Could not sign out: ${e.message}` : 'Could not sign out. Please try again.')
      setSigningOut(false)
    }
  }

  return (
    <div className="flex items-center gap-3 rounded-xl p-2">
      <div className="grid size-9 shrink-0 place-items-center rounded-full bg-brand-100 text-sm font-semibold text-brand-700">
        {initials(name)}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-slate-900">{name}</p>
        <p className="truncate text-xs text-slate-500">
          {ROLE_LABEL[me.role]}
          {team.data && ` · ${team.data.name}`}
        </p>
      </div>
      <button
        onClick={handleSignOut}
        disabled={signingOut}
        className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
        aria-label="Sign out"
        title="Sign out"
      >
        <LogOut className="size-4" />
      </button>
    </div>
  )
}

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const { role } = useCurrentUser()
  return (
    <nav className="space-y-1">
      {NAV[role].map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end
          onClick={onNavigate}
          className={({ isActive }) =>
            `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
              isActive ? 'bg-brand-50 text-brand-700' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
            }`
          }
        >
          <item.icon className="size-4.5" />
          {item.label}
        </NavLink>
      ))}
    </nav>
  )
}

// The frame around every signed-in page: sidebar on desktop, top bar + bottom bar on phones.
export function AppShell() {
  const { role } = useCurrentUser()
  const [open, setOpen] = useState(false)
  const bottomItems = NAV[role].slice(0, 4)

  return (
    <div className="min-h-dvh">
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 hidden w-64 flex-col border-r border-slate-200 bg-white lg:flex">
        <div className="px-5 py-5">
          <Logo />
        </div>
        <div className="flex-1 overflow-y-auto px-3">
          <NavLinks />
        </div>
        <div className="border-t border-slate-100 p-3">
          <ProfileMenu />
        </div>
      </aside>

      {/* Mobile top bar */}
      <header className="sticky top-0 z-30 flex items-center justify-between border-b border-slate-200 bg-white/90 px-4 py-3 backdrop-blur lg:hidden">
        <Logo />
        <button onClick={() => setOpen(true)} className="rounded-lg p-2 text-slate-600 hover:bg-slate-100" aria-label="Open menu">
          <Menu className="size-5" />
        </button>
      </header>

      {/* Mobile drawer */}
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-slate-900/40" onClick={() => setOpen(false)} />
          <div className="absolute inset-y-0 right-0 flex w-72 flex-col bg-white shadow-xl">
            <div className="flex items-center justify-between px-4 py-4">
              <Logo />
              <button onClick={() => setOpen(false)} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100" aria-label="Close menu">
                <X className="size-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-3">
              <NavLinks onNavigate={() => setOpen(false)} />
            </div>
            <div className="border-t border-slate-100 p-3">
              <ProfileMenu />
            </div>
          </div>
        </div>
      )}

      {/* Page content: <Outlet /> is where the current page appears */}
      <main className="pb-24 lg:pb-10 lg:pl-64">
        <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          <Outlet />
        </div>
      </main>

      {/* Mobile bottom nav */}
      <nav className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-slate-200 bg-white pb-[env(safe-area-inset-bottom)] lg:hidden">
        {bottomItems.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end
            className={({ isActive }) =>
              `flex flex-col items-center gap-1 py-2 text-[11px] font-medium ${isActive ? 'text-brand-700' : 'text-slate-500'}`
            }
          >
            <item.icon className="size-5" />
            <span className="max-w-full truncate px-1">{item.label}</span>
          </NavLink>
        ))}
      </nav>
    </div>
  )
}

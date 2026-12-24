import type { ReactNode } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { AppShell } from './components/AppShell'
import { HOME } from './components/nav'
import { ErrorState, Spinner } from './components/ui/States'
import { useAuth } from './context/AuthContext'
import type { Role } from './lib/constants'

import Login from './pages/Login'
import NotFound from './pages/NotFound'
import MemberDashboard from './pages/member/Dashboard'
import MyContacts from './pages/member/Contacts'
import ContactDetail from './pages/ContactDetail'
import UploadPage from './pages/Upload'
import HrPitch from './pages/HrPitch'
import EdDashboard from './pages/ed/Dashboard'
import TeamContacts from './pages/ed/TeamContacts'
import AdminDashboard from './pages/admin/Dashboard'
import AllContacts from './pages/admin/AllContacts'
import UsersPage from './pages/admin/Users'
import ImportMembersPage from './pages/admin/ImportMembers'
import TeamsPage from './pages/admin/Teams'
import PitchEditor from './pages/admin/PitchEditor'
import DeletedContacts from './pages/admin/DeletedContacts'
import AuditLog from './pages/admin/AuditLog'

/**
 * Nothing renders until the start-up session check has finished, so no protected page can flash
 * before we know who is signed in. If the check could not reach the backend (network or server
 * error) we say so and offer a retry; that is not treated as being signed out.
 */
function AuthGate({ children }: { children: ReactNode }) {
  const { status, error, retry } = useAuth()
  if (status === 'checking') {
    return (
      <div className="grid min-h-dvh place-items-center">
        <Spinner label="Checking your account…" />
      </div>
    )
  }
  if (status === 'error') {
    return (
      <div className="grid min-h-dvh place-items-center">
        <ErrorState message={error?.message ?? 'Could not check your sign-in.'} onRetry={retry} />
      </div>
    )
  }
  return children
}

/** Only lets signed-in users through. Otherwise sends them to /login (and back here afterwards). */
function RequireAuth({ children }: { children: ReactNode }) {
  const { status, user } = useAuth()
  const location = useLocation()
  if (status !== 'authenticated' || !user) {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />
  }
  return children
}

/**
 * Hides pages from the wrong role. This is ONLY for a nice user experience —
 * real security is enforced by the backend and the database rules.
 * The role comes from the backend session (GET /auth/session or POST /auth/google).
 */
function RequireRole({ roles, children }: { roles: Role[]; children: ReactNode }) {
  const { user } = useAuth()
  if (!user || !roles.includes(user.role)) return <NotFound />
  return children
}

function Home() {
  const { user } = useAuth()
  return <Navigate to={user ? HOME[user.role] : '/login'} replace />
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthGate>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route
            element={
              <RequireAuth>
                <AppShell />
              </RequireAuth>
            }
          >
            <Route path="/" element={<Home />} />

            {/* Everyone */}
            <Route path="/contacts" element={<MyContacts />} />
            <Route path="/contacts/:id" element={<ContactDetail />} />
            <Route path="/upload" element={<UploadPage />} />
            <Route path="/pitch" element={<HrPitch />} />

            {/* Member */}
            <Route path="/dashboard" element={<RequireRole roles={['member']}><MemberDashboard /></RequireRole>} />

            {/* ED */}
            <Route path="/ed" element={<RequireRole roles={['ed']}><EdDashboard /></RequireRole>} />
            <Route path="/ed/contacts" element={<RequireRole roles={['ed']}><TeamContacts /></RequireRole>} />

            {/* Admin */}
            <Route path="/admin" element={<RequireRole roles={['admin']}><AdminDashboard /></RequireRole>} />
            <Route path="/admin/contacts" element={<RequireRole roles={['admin']}><AllContacts /></RequireRole>} />
            <Route path="/admin/users" element={<RequireRole roles={['admin']}><UsersPage /></RequireRole>} />
            <Route path="/admin/users/import" element={<RequireRole roles={['admin']}><ImportMembersPage /></RequireRole>} />
            <Route path="/admin/teams" element={<RequireRole roles={['admin']}><TeamsPage /></RequireRole>} />
            <Route path="/admin/pitch" element={<RequireRole roles={['admin']}><PitchEditor /></RequireRole>} />
            <Route path="/admin/deleted" element={<RequireRole roles={['admin']}><DeletedContacts /></RequireRole>} />
            <Route path="/admin/audit" element={<RequireRole roles={['admin']}><AuditLog /></RequireRole>} />

            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </AuthGate>
    </BrowserRouter>
  )
}

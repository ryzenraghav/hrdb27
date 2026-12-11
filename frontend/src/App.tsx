import type { ReactNode } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { AppShell } from './components/AppShell'
import { HOME } from './components/nav'
import { Spinner } from './components/ui/States'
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
import TeamsPage from './pages/admin/Teams'
import Handover from './pages/admin/Handover'
import PitchEditor from './pages/admin/PitchEditor'

/** Only lets signed-in users through. Otherwise sends them to /login. */
function RequireAuth({ children }: { children: ReactNode }) {
  const { profile, loading } = useAuth()
  if (loading) return <Spinner label="Checking your account…" />
  if (!profile) return <Navigate to="/login" replace />
  return children
}

/**
 * Hides pages from the wrong role. This is ONLY for a nice user experience —
 * real security is enforced by Raghav's database rules.
 */
function RequireRole({ roles, children }: { roles: Role[]; children: ReactNode }) {
  const { profile } = useAuth()
  if (!profile || !roles.includes(profile.role)) return <NotFound />
  return children
}

function Home() {
  const { profile } = useAuth()
  return <Navigate to={profile ? HOME[profile.role] : '/login'} replace />
}

export default function App() {
  return (
    <BrowserRouter>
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
          <Route path="/admin/teams" element={<RequireRole roles={['admin']}><TeamsPage /></RequireRole>} />
          <Route path="/admin/handover" element={<RequireRole roles={['admin']}><Handover /></RequireRole>} />
          <Route path="/admin/pitch" element={<RequireRole roles={['admin']}><PitchEditor /></RequireRole>} />

          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </BrowserRouter>
  )
}

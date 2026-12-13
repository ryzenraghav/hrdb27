import {
  BookOpenText,
  Building2,
  ScrollText,
  Trash2,
  LayoutDashboard,
  ListChecks,
  PencilLine,
  Upload,
  Users,
  UsersRound,
  type LucideIcon,
} from 'lucide-react'
import type { Role } from '../lib/constants'

export interface NavItem {
  to: string
  label: string
  icon: LucideIcon
}

// Which links each role sees in the sidebar.
export const NAV: Record<Role, NavItem[]> = {
  member: [
    { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard },
    { to: '/contacts', label: 'My contacts', icon: ListChecks },
    { to: '/upload', label: 'Upload', icon: Upload },
    { to: '/pitch', label: 'HR Pitch', icon: BookOpenText },
  ],
  ed: [
    { to: '/ed', label: 'Team dashboard', icon: LayoutDashboard },
    { to: '/ed/contacts', label: 'Team contacts', icon: UsersRound },
    { to: '/contacts', label: 'My contacts', icon: ListChecks },
    { to: '/upload', label: 'Upload', icon: Upload },
    { to: '/pitch', label: 'HR Pitch', icon: BookOpenText },
  ],
  admin: [
    { to: '/admin', label: 'Overview', icon: LayoutDashboard },
    { to: '/admin/contacts', label: 'All contacts', icon: ListChecks },
    { to: '/admin/users', label: 'Users', icon: Users },
    { to: '/admin/teams', label: 'Teams', icon: Building2 },
    { to: '/admin/pitch', label: 'Edit HR Pitch', icon: PencilLine },
    { to: '/admin/deleted', label: 'Deleted contacts', icon: Trash2 },
    { to: '/admin/audit', label: 'Audit log', icon: ScrollText },
    { to: '/upload', label: 'Upload', icon: Upload },
    { to: '/pitch', label: 'HR Pitch', icon: BookOpenText },
  ],
}

export const HOME: Record<Role, string> = { member: '/dashboard', ed: '/ed', admin: '/admin' }

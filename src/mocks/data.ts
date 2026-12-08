// ─────────────────────────────────────────────────────────────
// FAKE DATA so the frontend works before the backend exists.
// Shapes match src/lib/types.ts (= Raghav's tables).
// ─────────────────────────────────────────────────────────────
import { INTERVIEW_MODES, STATUSES, type Status } from '../lib/constants'
import type { Contact, ContactHistory, HrPitchSection, Team, User } from '../lib/types'

export const users: User[] = [
  { id: 'u-admin', name: 'Priya Raman', email: 'admin@example.com', role: 'admin', team_id: null, is_active: true },

  { id: 'u-ed1', name: 'Arjun Mehta', email: 'arjun@example.com', role: 'ed', team_id: 't-1', is_active: true },
  { id: 'u-m1', name: 'Kavya S', email: 'kavya@example.com', role: 'member', team_id: 't-1', is_active: true },
  { id: 'u-m2', name: 'Rohit Kumar', email: 'rohit@example.com', role: 'member', team_id: 't-1', is_active: true },
  { id: 'u-m3', name: 'Sneha Iyer', email: 'sneha@example.com', role: 'member', team_id: 't-1', is_active: true },
  { id: 'u-m4', name: 'Vikram Rao', email: 'vikram@example.com', role: 'member', team_id: 't-1', is_active: true },

  { id: 'u-ed2', name: 'Divya Nair', email: 'divya@example.com', role: 'ed', team_id: 't-2', is_active: true },
  { id: 'u-m5', name: 'Karthik P', email: 'karthik@example.com', role: 'member', team_id: 't-2', is_active: true },
  { id: 'u-m6', name: 'Meera J', email: 'meera@example.com', role: 'member', team_id: 't-2', is_active: true },
  { id: 'u-m7', name: 'Sanjay V', email: 'sanjay@example.com', role: 'member', team_id: 't-2', is_active: true },
  { id: 'u-m8', name: 'Anitha R', email: 'anitha@example.com', role: 'member', team_id: 't-2', is_active: false },
]

export const teams: Team[] = [
  { id: 't-1', name: 'Team Alpha', ed_id: 'u-ed1' },
  { id: 't-2', name: 'Team Beta', ed_id: 'u-ed2' },
]

const companies = [
  'Zoho', 'Freshworks', 'TCS', 'Infosys', 'Wipro', 'Cognizant', 'HCLTech', 'Accenture', 'Chargebee',
  'Kissflow', 'Razorpay', 'Swiggy', 'PayPal', 'Tech Mahindra', 'L&T Infotech', 'Mphasis', 'Hexaware',
  'Sify', 'Ford Business Solutions', 'Caterpillar',
]
const firstNames = ['Anand', 'Lakshmi', 'Ravi', 'Deepa', 'Suresh', 'Nisha', 'Ganesh', 'Pooja', 'Hari', 'Revathi', 'Manoj', 'Shalini', 'Prakash', 'Uma', 'Ashok']
const lastNames = ['Krishnan', 'Subramanian', 'Reddy', 'Sharma', 'Pillai', 'Menon', 'Gupta', 'Natarajan', 'Bose', 'Das']

// A simple "random" generator that gives the SAME numbers every time,
// so the fake data doesn't change on every reload.
let seed = 42
function rand() {
  seed = (seed * 9301 + 49297) % 233280
  return seed / 233280
}
function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(rand() * arr.length)]
}

const memberIds = users.filter((u) => u.role !== 'admin').map((u) => u.id)
const now = Date.now()
const day = 86400000

export const contacts: Contact[] = []
export const contactHistory: ContactHistory[] = []

for (let i = 0; i < 64; i++) {
  const owner = memberIds[i % memberIds.length]
  const name = `${pick(firstNames)} ${pick(lastNames)}`
  const company = companies[i % companies.length]
  const createdAt = new Date(now - (30 - (i % 30)) * day - i * 3600000).toISOString()
  const status: Status = i === 4 ? 'Blacklisted' : i % 9 === 0 ? 'Not contacted' : pick(STATUSES.slice(0, i % 23 === 0 ? 10 : 9))
  const id = `c-${i + 1}`
  const phone = `9${String(800000000 + i * 1234567).slice(0, 9)}`

  contacts.push({
    id,
    owner_id: owner,
    hr_name: name,
    phone,
    email: rand() > 0.15 ? `${name.split(' ')[0].toLowerCase()}.${i}@${company.toLowerCase().replace(/[^a-z]/g, '')}.com` : null,
    company,
    interview_mode: pick(INTERVIEW_MODES),
    hr_count: 1 + Math.floor(rand() * 3),
    transport: rand() > 0.5 ? 'Provided' : 'Not provided',
    internship: rand() > 0.5 ? 'Yes' : 'No',
    address: rand() > 0.3 ? `${Math.floor(rand() * 200) + 1}, OMR, Chennai` : null,
    status,
    follow_up_date:
      status === 'Call postponed' ? new Date(now + (Math.floor(rand() * 5) - 2) * day).toISOString().slice(0, 10) : null,
    created_by: owner,
    created_at: createdAt,
    updated_at: new Date(new Date(createdAt).getTime() + day * 2).toISOString(),
  })

  if (status !== 'Not contacted') {
    contactHistory.push({
      id: `h-${i}-a`,
      contact_id: id,
      old_status: 'Not contacted',
      new_status: 'Email sent',
      note: 'Sent the invite email',
      changed_by: owner,
      changed_at: new Date(new Date(createdAt).getTime() + day).toISOString(),
    })
    if (status !== 'Email sent') {
      contactHistory.push({
        id: `h-${i}-b`,
        contact_id: id,
        old_status: 'Email sent',
        new_status: status,
        note: status === 'Call postponed' ? 'Asked to call back later' : null,
        changed_by: owner,
        changed_at: new Date(new Date(createdAt).getTime() + day * 2).toISOString(),
      })
    }
  }
}

export const hrPitch: HrPitchSection[] = [
  {
    id: 'p-1',
    title: 'Introduction',
    body: 'Good morning! My name is {caller_name}, and I am calling on behalf of the placement team at our college. Is this a good time to talk for two minutes?',
    display_order: 1,
    updated_at: new Date(now - 5 * day).toISOString(),
  },
  {
    id: 'p-2',
    title: 'About the event',
    body: 'We are organising Mock Placements, where HR professionals conduct practice interviews for our pre-final year students. It helps students prepare for real campus placements.',
    display_order: 2,
    updated_at: new Date(now - 5 * day).toISOString(),
  },
  {
    id: 'p-3',
    title: 'The ask',
    body: 'We would be honoured if you could join us as an interviewer. You can choose online or offline mode, and we will arrange transport if you come to campus.',
    display_order: 3,
    updated_at: new Date(now - 5 * day).toISOString(),
  },
  {
    id: 'p-4',
    title: 'Closing',
    body: 'Thank you so much for your time. I will send you an email with all the details. — {caller_name}',
    display_order: 4,
    updated_at: new Date(now - 5 * day).toISOString(),
  },
]

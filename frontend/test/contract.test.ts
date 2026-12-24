// Contract drift check: the enums, page limits and permission table the frontend mirrors must
// equal what the backend source declares. Reads backend/src as text (no backend code runs).
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import {
  CONTACT_SORTS,
  FOLLOW_UP_WINDOWS,
  INTERVIEW_MODES,
  PAGE_LIMITS,
  ROLES,
  SORT_ORDERS,
  STATUSES,
  TRANSPORTS,
} from '../src/lib/constants.ts'
import {
  ADMIN_ONLY_STATUSES,
  can,
  canChangeStatus,
  MEMBER_EDITABLE_CONTACT_FIELDS,
  STAFF_EDITABLE_CONTACT_FIELDS,
  statusChoices,
  type Action,
} from '../src/lib/permissions.ts'
import * as frontendPhone from '../src/lib/phone.ts'
import * as backendPhone from '../../backend/src/lib/phone.ts'

function backend(relative: string): string {
  return readFileSync(new URL(`../../backend/src/${relative}`, import.meta.url), 'utf8')
}

/** The quoted strings inside the first match of `pattern` (whose group 1 is the list body). */
function stringsIn(source: string, pattern: RegExp): string[] {
  const m = pattern.exec(source)
  assert.ok(m, `pattern not found in backend source: ${pattern}`)
  return [...m[1]!.matchAll(/'([^']*)'/g)].map((x) => x[1]!)
}

const contactsSchemas = backend('modules/contacts/contacts.schemas.ts')
// Line comments are dropped: they may contain quotes or semicolons that are not part of a list.
const policy = backend('authz/policy.ts').replace(/\/\/[^\n]*/g, '')

describe('contact enums', () => {
  test('statuses', () => {
    assert.deepEqual([...STATUSES], stringsIn(contactsSchemas, /CONTACT_STATUSES = \[([\s\S]*?)\] as const/))
  })
  test('interview modes', () => {
    assert.deepEqual([...INTERVIEW_MODES], stringsIn(contactsSchemas, /interviewMode: z\.enum\(\[([^\]]*)\]\)\.nullable\(\)/))
  })
  test('transport', () => {
    assert.deepEqual([...TRANSPORTS], stringsIn(contactsSchemas, /transport: z\.enum\(\[([^\]]*)\]\)\.nullable\(\)/))
  })
  test('internship is a boolean', () => {
    assert.match(contactsSchemas, /internship: z\.boolean\(\)/)
  })
  test('list sorts, sort orders and follow-up windows', () => {
    assert.deepEqual([...CONTACT_SORTS], stringsIn(contactsSchemas, /CONTACT_SORTS = \[([^\]]*)\] as const/))
    assert.deepEqual([...FOLLOW_UP_WINDOWS], stringsIn(contactsSchemas, /FOLLOW_UP_WINDOWS = \[([^\]]*)\] as const/))
    assert.deepEqual([...SORT_ORDERS], stringsIn(contactsSchemas, /order: z\.enum\(\[([^\]]*)\]\)/))
  })
})

describe('roles and page limits', () => {
  test('roles', () => {
    assert.deepEqual([...ROLES], stringsIn(backend('authz/labels.ts'), /const ROLE = z\.enum\(\[([^\]]*)\]\)/))
  })
  test('page limits', () => {
    const num = (src: string, re: RegExp) => Number(re.exec(src)?.[1])
    assert.equal(PAGE_LIMITS.contacts.max, num(contactsSchemas, /MAX_PAGE_SIZE = (\d+)/))
    assert.match(contactsSchemas, new RegExp(`pageParams\\(MAX_PAGE_SIZE, ${PAGE_LIMITS.contacts.default}\\)`))
    const usersSrc = backend('modules/users/users.service.ts')
    assert.equal(PAGE_LIMITS.users.max, num(usersSrc, /MAX_USER_PAGE_SIZE = (\d+)/))
    assert.match(usersSrc, new RegExp(`pageParams\\(MAX_USER_PAGE_SIZE, ${PAGE_LIMITS.users.default}\\)`))
    const uploadsSrc = backend('modules/uploads/uploads.service.ts')
    assert.equal(PAGE_LIMITS.uploads.max, num(uploadsSrc, /MAX_UPLOAD_PAGE_SIZE = (\d+)/))
    assert.match(uploadsSrc, new RegExp(`pageParams\\(MAX_UPLOAD_PAGE_SIZE, ${PAGE_LIMITS.uploads.default}\\)`))
  })
})

describe('permissions (authz/policy.ts)', () => {
  const ACTIONS = stringsIn(policy, /export type Action =([\s\S]*?);/) as Action[]

  test('the backend action list was read', () => {
    assert.equal(ACTIONS.length, 20)
  })

  for (const role of ROLES) {
    test(`${role}: allowed actions`, () => {
      const allowed = new Set(stringsIn(policy, new RegExp(`${role}: new Set<Action>\\(\\[([\\s\\S]*?)\\]\\)`)))
      for (const action of ACTIONS) assert.equal(can(role, action), allowed.has(action), `${role} / ${action}`)
    })
  }

  test('editable contact fields', () => {
    const member = stringsIn(policy, /MEMBER_EDITABLE_CONTACT_FIELDS = \[([\s\S]*?)\] as const/)
    const staffExtra = stringsIn(policy, /STAFF_EDITABLE_CONTACT_FIELDS = \[\s*\.\.\.MEMBER_EDITABLE_CONTACT_FIELDS,([\s\S]*?)\] as const/)
    assert.deepEqual([...MEMBER_EDITABLE_CONTACT_FIELDS], member)
    assert.deepEqual([...STAFF_EDITABLE_CONTACT_FIELDS], [...member, ...staffExtra])
  })
  test('Q-3: the admin-only statuses equal the backend list, and the UI offers them only to admins', () => {
    assert.deepEqual([...ADMIN_ONLY_STATUSES], stringsIn(policy, /ADMIN_ONLY_STATUSES = \[([^\]]*)\] as const/))
    for (const role of ['member', 'ed'] as const) {
      assert.equal(canChangeStatus(role, 'Email sent', 'Blacklisted'), false)
      assert.equal(canChangeStatus(role, 'Blacklisted', 'Email sent'), false)
      assert.equal(canChangeStatus(role, null, 'Blacklisted'), false)
      assert.equal(canChangeStatus(role, 'Email sent', 'Call postponed'), true)
      assert.deepEqual(statusChoices(role, 'Blacklisted', STATUSES), ['Blacklisted'])
      assert.ok(!statusChoices(role, 'Not contacted', STATUSES).includes('Blacklisted'))
      assert.equal(statusChoices(role, 'Not contacted', STATUSES).length, STATUSES.length - 1)
    }
    assert.deepEqual(statusChoices('admin', 'Blacklisted', STATUSES), [...STATUSES])
  })
})

describe('phone numbers (Q-7, D-1): the frontend copy behaves exactly like the backend', () => {
  const inputs = [
    '9876543210', '98765 43210', '+91 98765 43210', '+919876543210', '(+91) 98765 43210', '91 98765 43210',
    '098765 43210', '044 2345 6789', '+91 44 2345 6789', '9123456789', '', '   ', '98765 43210 ext 12',
    '98765/43210', '98765+43210', '+1 415 555 0100', '+98765 43210', '+91 098765 43210', '0091 98765 43210',
    '98765 4321', '987654321012', '19876543210', '0987654321', '910987654321', '9'.repeat(31), '\u0669\u0668\u0667',
  ]
  test('the same result for every input', () => {
    for (const input of inputs) {
      assert.deepEqual(frontendPhone.normalizeIndianPhone(input), backendPhone.normalizeIndianPhone(input), JSON.stringify(input))
    }
  })
  test('the same messages, pattern, limit and display format', () => {
    assert.deepEqual(frontendPhone.PHONE_MESSAGES, backendPhone.PHONE_MESSAGES)
    assert.equal(frontendPhone.CANONICAL_PHONE.source, backendPhone.CANONICAL_PHONE.source)
    assert.equal(frontendPhone.MAX_PHONE_INPUT, backendPhone.MAX_PHONE_INPUT)
    for (const n of ['9876543210', '4423456789', 'x']) assert.equal(frontendPhone.formatIndianPhone(n), backendPhone.formatIndianPhone(n))
  })
  test('the shared part of the two files is identical', () => {
    const shared = (text: string) => text.slice(text.indexOf('export type PhoneResult'), text.includes('// --- Frontend only') ? text.indexOf('// --- Frontend only') : undefined).trim()
    const fe = readFileSync(new URL('../src/lib/phone.ts', import.meta.url), 'utf8')
    assert.equal(shared(fe), shared(backend('lib/phone.ts')))
  })
  test('the canonical pattern is the one migration 0008 enforces', () => {
    const migration = readFileSync(new URL('../../db/migrations/20261213_0008_contact_integrity.sql', import.meta.url), 'utf8')
    assert.match(migration, /CHECK \(phone::text ~ '\^\[1-9\]\[0-9\]\{9\}\$'\)/)
    assert.equal(frontendPhone.CANONICAL_PHONE.source, '^[1-9][0-9]{9}$')
  })
  test('tel: links dial the full international number', () => {
    assert.equal(frontendPhone.telHref('9876543210'), 'tel:+919876543210')
  })
})

describe('routes the API modules call exist in the backend', () => {
  const routes = backend('modules/api.routes.ts')
  const registered = new Set([...routes.matchAll(/app\.(get|post|patch|delete)\('([^']+)'/g)].map((m) => `${m[1]!.toUpperCase()} /api${m[2]}`))
  const used = [
    'GET /api/contacts', 'GET /api/contacts/:id', 'GET /api/contacts/:id/history', 'POST /api/contacts',
    'PATCH /api/contacts/:id', 'POST /api/contacts/:id/reassign',
    'POST /api/contacts/:id/delete', 'POST /api/contacts/:id/restore', 'GET /api/contacts/deleted',
    'POST /api/contacts/transfers/preview', 'POST /api/contacts/transfers', 'POST /api/contacts/export',
    'GET /api/contacts/import/template', 'POST /api/contacts/import/preview', 'POST /api/contacts/import',
    'GET /api/audit-log',
    'GET /api/users/import/template', 'POST /api/users/import/preview', 'POST /api/users/import',
    'GET /api/users', 'GET /api/users/:id', 'POST /api/users', 'PATCH /api/users/:id', 'POST /api/admin-replacements',
    'GET /api/teams', 'GET /api/teams/:id', 'POST /api/teams', 'PATCH /api/teams/:id',
    'GET /api/hr-pitch', 'POST /api/hr-pitch', 'PATCH /api/hr-pitch/:id', 'DELETE /api/hr-pitch/:id',
    'GET /api/uploads', 'GET /api/uploads/:id', 'POST /api/uploads',
    'GET /api/dashboard',
  ]
  test('every route used is registered, and every registered data route is used', () => {
    assert.deepEqual([...registered].sort(), [...used].sort())
  })
})

describe('Stage 4 contract', () => {
  const importSrc = backend('modules/contacts/import.service.ts')
  test('the import template columns equal the backend IMPORT_COLUMNS', async () => {
    const { UPLOAD_COLUMNS } = await import('../src/lib/csv.ts')
    assert.deepEqual([...UPLOAD_COLUMNS], stringsIn(importSrc, /IMPORT_COLUMNS = \[([^\]]*)\] as const/))
  })
  test('the import limits equal the backend limits', async () => {
    const { MAX_IMPORT_CHARS, MAX_IMPORT_ROWS } = await import('../src/lib/csv.ts')
    const num = (re: RegExp) => Number(re.exec(importSrc)?.[1]?.replaceAll('_', ''))
    assert.equal(MAX_IMPORT_ROWS, num(/MAX_IMPORT_ROWS = ([\d_]+)/))
    assert.equal(MAX_IMPORT_CHARS, num(/MAX_IMPORT_CHARS = ([\d_]+)/))
  })
  test('only admins read the audit log, restore or hand over; members only import', () => {
    for (const a of ['audit.read', 'contact.restore', 'contact.handover'] as const) {
      assert.deepEqual(ROLES.filter((r) => can(r, a)), ['admin'])
    }
    for (const a of ['contact.delete', 'contact.transfer', 'contact.export'] as const) {
      assert.deepEqual(ROLES.filter((r) => can(r, a)), ['ed', 'admin'])
    }
    assert.deepEqual(ROLES.filter((r) => can(r, 'contact.import')), ['member', 'ed', 'admin'])
  })
})

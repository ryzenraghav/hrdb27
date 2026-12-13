// Unit tests for the typed API modules (src/api/{contacts,users,teams,dashboard,pitch,uploads}.ts):
// each function must call the backend route with the right method, path, query and body, attach
// the CSRF token only to unsafe methods, and return the backend body unchanged.
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import * as audit from '../src/api/audit.ts'
import * as contacts from '../src/api/contacts.ts'
import * as dashboard from '../src/api/dashboard.ts'
import { ApiError, CSRF_HEADER, clearCsrfToken, setCsrfToken } from '../src/api/http.ts'
import * as pitch from '../src/api/pitch.ts'
import * as teams from '../src/api/teams.ts'
import * as uploads from '../src/api/uploads.ts'
import * as users from '../src/api/users.ts'
import type { Contact, Paginated } from '../src/lib/types.ts'

interface Call {
  url: string
  method: string
  body: unknown
  headers: Record<string, string>
}

const realFetch = globalThis.fetch
let calls: Call[] = []
let reply: () => Response = () => new Response(null, { status: 204 })

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function last(): Call {
  const c = calls.at(-1)
  assert.ok(c, 'expected a request')
  return c
}

function query(c: Call): Record<string, string> {
  return Object.fromEntries(new URL(c.url, 'http://x.invalid').searchParams)
}

function pathOf(c: Call): string {
  return new URL(c.url, 'http://x.invalid').pathname
}

beforeEach(() => {
  calls = []
  reply = () => new Response(null, { status: 204 })
  setCsrfToken('csrf-test')
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body
    calls.push({ url: String(input), method: init?.method ?? 'GET', body, headers: (init?.headers ?? {}) as Record<string, string> })
    return reply()
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  clearCsrfToken()
})

const ID = '3f2b8c1e-5d4a-4c3b-9a8e-7f6d5c4b3a21'
const CONTACT: Contact = {
  id: ID,
  ownerId: 'a0000000-0000-4000-8000-000000000001',
  owner: { id: 'a0000000-0000-4000-8000-000000000001', name: 'Kavya S' },
  hrName: 'Anand Kumar',
  company: 'Zoho',
  phone: '+91 98765 43210',
  email: 'anand@zoho.com',
  interviewMode: 'Online',
  hrCount: 2,
  transport: 'Own',
  internship: true,
  address: null,
  status: 'Email sent',
  followUpDate: null,
  notes: null,
  createdBy: null,
  creator: { kind: 'restricted', id: null, label: 'Team lead or admin' },
  createdAt: '2026-12-01T04:30:00.000Z',
  updatedAt: '2026-12-02T04:30:00.000Z',
  version: 3,
}

describe('contacts', () => {
  test('listContacts sends the backend query names and returns the paginated body unchanged', async () => {
    const body: Paginated<Contact> = { items: [CONTACT], page: { page: 2, pageSize: 25, total: 26, totalPages: 2 } }
    reply = () => json(200, body)
    const result = await contacts.listContacts({
      q: 'zoho',
      status: ['Email sent', 'Call postponed'],
      interviewMode: 'none',
      internship: false,
      followUp: 'overdue',
      ownerId: CONTACT.ownerId!,
      sort: 'followUpDate',
      order: 'asc',
      page: 2,
      pageSize: 25,
      company: undefined,
    })
    assert.deepEqual(result, body)
    const c = last()
    assert.equal(c.method, 'GET')
    assert.equal(pathOf(c), '/api/contacts')
    assert.deepEqual(query(c), {
      q: 'zoho',
      status: 'Email sent,Call postponed',
      interviewMode: 'none',
      internship: 'false',
      followUp: 'overdue',
      ownerId: CONTACT.ownerId,
      sort: 'followUpDate',
      order: 'asc',
      page: '2',
      pageSize: '25',
    })
    assert.equal(CSRF_HEADER in c.headers, false)
  })

  test('listContacts with no arguments sends no query', async () => {
    reply = () => json(200, { items: [], page: { page: 1, pageSize: 50, total: 0, totalPages: 0 } })
    await contacts.listContacts()
    assert.equal(last().url, '/api/contacts')
  })

  test('getContact and getContactHistory', async () => {
    reply = () => json(200, CONTACT)
    assert.deepEqual(await contacts.getContact(ID), CONTACT)
    assert.equal(last().url, `/api/contacts/${ID}`)

    const history = { items: [{ id: ID, oldStatus: null, newStatus: 'Not contacted', note: null, changedAt: CONTACT.createdAt, changedBy: { kind: 'you', id: ID, label: 'You', role: 'member' } }] }
    reply = () => json(200, history)
    assert.deepEqual(await contacts.getContactHistory(ID), history)
    assert.equal(last().url, `/api/contacts/${ID}/history`)
  })

  test('createContact posts the camelCase body with the CSRF token', async () => {
    reply = () => json(201, CONTACT)
    const input = { hrName: 'Anand Kumar', company: 'Zoho', phone: '+91 98765 43210', interviewMode: 'Online' as const, transport: 'Own' as const, internship: true, ownerId: CONTACT.ownerId! }
    assert.deepEqual(await contacts.createContact(input), CONTACT)
    const c = last()
    assert.equal(c.method, 'POST')
    assert.equal(c.url, '/api/contacts')
    assert.deepEqual(c.body, input)
    assert.equal(c.headers[CSRF_HEADER], 'csrf-test')
    assert.equal(c.headers['Content-Type'], 'application/json')
  })

  test('updateContact sends the version it read and only the given fields; null clears a field', async () => {
    reply = () => json(200, CONTACT)
    await contacts.updateContact(ID, 4, { status: 'Call postponed', followUpDate: '2026-12-20', notes: null })
    const c = last()
    assert.equal(c.method, 'PATCH')
    assert.equal(c.url, `/api/contacts/${ID}`)
    assert.deepEqual(c.body, { version: 4, status: 'Call postponed', followUpDate: '2026-12-20', notes: null })
    assert.equal(c.headers[CSRF_HEADER], 'csrf-test')
  })

  test('a stale version is a 409 version_conflict that isVersionConflict recognises (D-3)', async () => {
    reply = () => json(409, { error: { code: 'version_conflict', message: 'This contact was changed by someone else after you opened it.' } })
    const err = await contacts.updateContact(ID, 1, { notes: 'x' }).catch((e: unknown) => e)
    assert.ok(err instanceof ApiError)
    assert.equal(contacts.isVersionConflict(err), true)
    reply = () => json(409, { error: { code: 'duplicate_contact', message: 'A contact with this phone number or email already exists' } })
    assert.equal(contacts.isVersionConflict(await contacts.updateContact(ID, 1, { phone: '9876543210' }).catch((e: unknown) => e)), false)
    assert.equal(contacts.isVersionConflict(new Error('version_conflict')), false)
  })

  test('reassignContact posts { ownerId } to the reassign action', async () => {
    reply = () => json(200, CONTACT)
    await contacts.reassignContact(ID, 'b0000000-0000-4000-8000-000000000002')
    const c = last()
    assert.equal(c.method, 'POST')
    assert.equal(c.url, `/api/contacts/${ID}/reassign`)
    assert.deepEqual(c.body, { ownerId: 'b0000000-0000-4000-8000-000000000002' })
    assert.equal(c.headers[CSRF_HEADER], 'csrf-test')
  })

  test('ids are encoded into the path', async () => {
    reply = () => json(404, { error: { code: 'not_found', message: 'Contact not found' } })
    await assert.rejects(contacts.getContact('../users/x?y'), ApiError)
    assert.equal(last().url, '/api/contacts/..%2Fusers%2Fx%3Fy')
  })

  test('backend errors reach the caller as ApiError with the backend code', async () => {
    reply = () => json(409, { error: { code: 'duplicate_contact', message: 'A contact with this phone number or email already exists' } })
    await assert.rejects(contacts.createContact({ hrName: 'A', company: 'B', phone: '98765' }), { code: 'duplicate_contact', status: 409 })
    reply = () => json(403, { error: { code: 'field_not_editable', message: 'Your role cannot change: phone' } })
    await assert.rejects(contacts.updateContact(ID, 1, { phone: '1' }), { code: 'field_not_editable', status: 403 })
  })

  test('newestContact keeps the reloaded copy only while it is newer and for the same contact (D-3)', () => {
    const reloaded = { ...CONTACT, version: 4 }
    assert.equal(contacts.newestContact(CONTACT, reloaded), reloaded)
    assert.equal(contacts.newestContact({ ...CONTACT, version: 5 }, reloaded).version, 5)
    assert.equal(contacts.newestContact({ ...CONTACT, id: 'other' }, reloaded)!.id, 'other')
    assert.equal(contacts.newestContact(null, reloaded), null)
    assert.equal(contacts.newestContact(CONTACT, null), CONTACT)
  })

  test('the contacts module offers exactly these functions (no permanent delete, undo-import or activity feed)', () => {
    assert.deepEqual(Object.keys(contacts).sort(), [
      'commitImport',
      'commitTransfer',
      'createContact',
      'deleteContact',
      'exportContacts',
      'getContact',
      'getContactHistory',
      'getImportTemplate',
      'isVersionConflict',
      'listContacts',
      'listDeletedContacts',
      'newImportKey',
      'newestContact',
      'previewImport',
      'previewTransfer',
      'reassignContact',
      'restoreContact',
      'updateContact',
    ])
  })
})

describe('users', () => {
  const USER = { id: ID, name: null, email: 'kavya@svce.ac.in', role: 'member', teamId: null, isActive: true, googleLinked: false, createdAt: CONTACT.createdAt }

  test('listUsers / getUser', async () => {
    const body = { items: [USER], page: { page: 1, pageSize: 200, total: 1, totalPages: 1 } }
    reply = () => json(200, body)
    assert.deepEqual(await users.listUsers({ q: 'kav', role: 'member', isActive: true, pageSize: 200 }), body)
    assert.equal(pathOf(last()), '/api/users')
    assert.deepEqual(query(last()), { q: 'kav', role: 'member', isActive: 'true', pageSize: '200' })
    reply = () => json(200, USER)
    assert.deepEqual(await users.getUser(ID), USER)
    assert.equal(last().url, `/api/users/${ID}`)
  })

  test('listAllUsers follows the pages until the last one, 200 at a time', async () => {
    const pages = [
      { items: [USER, { ...USER, id: 'u2' }], page: { page: 1, pageSize: 200, total: 3, totalPages: 2 } },
      { items: [{ ...USER, id: 'u3' }], page: { page: 2, pageSize: 200, total: 3, totalPages: 2 } },
    ]
    let n = 0
    reply = () => json(200, pages[n++])
    const all = await users.listAllUsers({ isActive: true })
    assert.deepEqual(all.map((u) => u.id), [ID, 'u2', 'u3'])
    assert.equal(calls.length, 2)
    assert.deepEqual(query(calls[0]!), { isActive: 'true', page: '1', pageSize: '200' })
    assert.deepEqual(query(calls[1]!), { isActive: 'true', page: '2', pageSize: '200' })
  })

  test('listAllUsers makes one request when there are no users', async () => {
    reply = () => json(200, { items: [], page: { page: 1, pageSize: 200, total: 0, totalPages: 0 } })
    assert.deepEqual(await users.listAllUsers(), [])
    assert.equal(calls.length, 1)
  })

  test('createUser / updateUser', async () => {
    reply = () => json(201, USER)
    await users.createUser({ name: null, email: 'kavya@svce.ac.in', role: 'member', teamId: ID })
    assert.equal(last().method, 'POST')
    assert.equal(last().url, '/api/users')
    assert.deepEqual(last().body, { name: null, email: 'kavya@svce.ac.in', role: 'member', teamId: ID })
    reply = () => json(200, USER)
    await users.updateUser(ID, { isActive: false })
    assert.equal(last().method, 'PATCH')
    assert.equal(last().url, `/api/users/${ID}`)
    assert.deepEqual(last().body, { isActive: false })
    assert.equal(last().headers[CSRF_HEADER], 'csrf-test')
  })
})

describe('teams', () => {
  const TEAM = { id: ID, name: 'Team A', ed: { kind: 'restricted', id: null, label: 'Team lead' }, activeMembers: null }

  test('listTeams / getTeam', async () => {
    reply = () => json(200, { items: [TEAM] })
    assert.deepEqual(await teams.listTeams(), { items: [TEAM] })
    assert.equal(last().url, '/api/teams')
    reply = () => json(200, TEAM)
    assert.deepEqual(await teams.getTeam(ID), TEAM)
    assert.equal(last().url, `/api/teams/${ID}`)
  })

  test('createTeam / updateTeam', async () => {
    reply = () => json(201, TEAM)
    await teams.createTeam({ name: 'Team A', edId: ID })
    assert.equal(last().method, 'POST')
    assert.deepEqual(last().body, { name: 'Team A', edId: ID })
    reply = () => json(200, TEAM)
    await teams.updateTeam(ID, { name: 'Team B' })
    assert.equal(last().method, 'PATCH')
    assert.equal(last().url, `/api/teams/${ID}`)
    assert.deepEqual(last().body, { name: 'Team B' })
  })
})

describe('dashboard', () => {
  test('getDashboard with and without a period', async () => {
    const body = { scope: 'own', asOf: '2026-12-12', period: { from: '2026-12-06', to: '2026-12-12' }, contacts: { total: 0 } }
    reply = () => json(200, body)
    assert.deepEqual(await dashboard.getDashboard(), body)
    assert.equal(last().url, '/api/dashboard')
    await dashboard.getDashboard({ from: '2026-11-01', to: '2026-11-30' })
    assert.deepEqual(query(last()), { from: '2026-11-01', to: '2026-11-30' })
    assert.equal(last().method, 'GET')
  })
})

describe('hr pitch', () => {
  const SECTION = { id: ID, sectionTitle: 'Opening', body: 'Hello, {caller_name} here', displayOrder: 1, updatedAt: CONTACT.createdAt }

  test('list, create, update and delete one section at a time', async () => {
    reply = () => json(200, { items: [SECTION] })
    assert.deepEqual(await pitch.listPitchSections(), { items: [SECTION] })
    assert.equal(last().url, '/api/hr-pitch')

    reply = () => json(201, SECTION)
    await pitch.createPitchSection({ sectionTitle: 'Opening', body: 'Hello', displayOrder: 1 })
    assert.equal(last().method, 'POST')
    assert.deepEqual(last().body, { sectionTitle: 'Opening', body: 'Hello', displayOrder: 1 })

    reply = () => json(200, SECTION)
    await pitch.updatePitchSection(ID, { displayOrder: 3 })
    assert.equal(last().method, 'PATCH')
    assert.equal(last().url, `/api/hr-pitch/${ID}`)
    assert.deepEqual(last().body, { displayOrder: 3 })

    reply = () => new Response(null, { status: 204 })
    assert.equal(await pitch.deletePitchSection(ID), undefined)
    assert.equal(last().method, 'DELETE')
    assert.equal(last().url, `/api/hr-pitch/${ID}`)
    assert.equal(last().body, undefined)
    assert.equal('Content-Type' in last().headers, false)
    assert.equal(last().headers[CSRF_HEADER], 'csrf-test')
  })

  test('there is no replace-all function', () => {
    assert.deepEqual(Object.keys(pitch).sort(), ['createPitchSection', 'deletePitchSection', 'listPitchSections', 'updatePitchSection'])
  })
})

describe('upload records', () => {
  const RECORD = {
    id: ID,
    fileName: 'contacts.csv',
    rowsTotal: 10,
    rowsAdded: 8,
    rowsSkipped: 2,
    createdAt: CONTACT.createdAt,
    uploadedBy: ID,
    uploader: { kind: 'you', id: ID, label: 'You', role: 'ed' },
    forMemberId: null,
    forMember: null,
  }

  test('list, get and create a record', async () => {
    reply = () => json(200, { items: [RECORD], page: { page: 1, pageSize: 50, total: 1, totalPages: 1 } })
    await uploads.listUploads({ forMemberId: ID, from: '2026-12-01', to: '2026-12-12' })
    assert.equal(pathOf(last()), '/api/uploads')
    assert.deepEqual(query(last()), { forMemberId: ID, from: '2026-12-01', to: '2026-12-12' })

    reply = () => json(200, RECORD)
    assert.deepEqual(await uploads.getUpload(ID), RECORD)
    assert.equal(last().url, `/api/uploads/${ID}`)

    reply = () => json(201, RECORD)
    const input = { fileName: 'contacts.csv', forMemberId: ID, rowsTotal: 10, rowsAdded: 8, rowsSkipped: 2 }
    assert.deepEqual(await uploads.createUploadRecord(input), RECORD)
    assert.equal(last().method, 'POST')
    assert.deepEqual(last().body, input)
    assert.equal(last().headers[CSRF_HEADER], 'csrf-test')
  })

  test('there is no import, preview or commit function', () => {
    assert.deepEqual(Object.keys(uploads).sort(), ['createUploadRecord', 'getUpload', 'listUploads'])
  })
})

describe('Stage 4: deletion, transfers, export, import, audit', () => {
  const TO = 'b0000000-0000-4000-8000-000000000002'
  const FROM = 'a0000000-0000-4000-8000-000000000001'

  test('deleteContact posts the version and reason, with CSRF', async () => {
    reply = () => json(200, { id: ID, deleted: true })
    assert.deepEqual(await contacts.deleteContact(ID, 3, 'Entered by mistake'), { id: ID, deleted: true })
    const c = last()
    assert.equal(c.method, 'POST')
    assert.equal(c.url, `/api/contacts/${ID}/delete`)
    assert.deepEqual(c.body, { version: 3, reason: 'Entered by mistake' })
    assert.equal(c.headers[CSRF_HEADER], 'csrf-test')
  })
  test('deleteContact passes the backend refusals through', async () => {
    reply = () => json(409, { error: { code: 'blacklisted_not_deletable', message: 'A Blacklisted contact cannot be deleted' } })
    await assert.rejects(contacts.deleteContact(ID, 3, 'Old'), { code: 'blacklisted_not_deletable', status: 409 })
  })
  test('restoreContact and listDeletedContacts', async () => {
    reply = () => json(200, CONTACT)
    assert.deepEqual(await contacts.restoreContact(ID), CONTACT)
    assert.equal(last().url, `/api/contacts/${ID}/restore`)
    assert.equal(last().method, 'POST')
    reply = () => json(200, { items: [], page: { page: 2, pageSize: 50, total: 0, totalPages: 0 } })
    await contacts.listDeletedContacts({ page: 2 })
    assert.equal(pathOf(last()), '/api/contacts/deleted')
    assert.deepEqual(query(last()), { page: '2' })
    assert.equal(last().method, 'GET')
  })
  test('previewTransfer sends the request unchanged', async () => {
    reply = () => json(200, { token: 't' })
    await contacts.previewTransfer({ kind: 'selected', contactIds: [ID], toOwnerId: TO })
    assert.equal(last().url, '/api/contacts/transfers/preview')
    assert.deepEqual(last().body, { kind: 'selected', contactIds: [ID], toOwnerId: TO })
  })
  test('commitTransfer adds the token, a reason only when given, and deactivateFrom only for a handover', async () => {
    reply = () => json(200, { transferId: ID, count: 1, toOwnerId: TO, fromDeactivated: false })
    await contacts.commitTransfer({ kind: 'selected', contactIds: [ID], toOwnerId: TO }, 'tok', { deactivateFrom: true })
    assert.deepEqual(last().body, { kind: 'selected', contactIds: [ID], toOwnerId: TO, token: 'tok' })
    await contacts.commitTransfer({ kind: 'handover', fromOwnerId: FROM, toOwnerId: TO }, 'tok', { reason: 'Graduated', deactivateFrom: true })
    assert.deepEqual(last().body, { kind: 'handover', fromOwnerId: FROM, toOwnerId: TO, token: 'tok', reason: 'Graduated', deactivateFrom: true })
    assert.equal(last().url, '/api/contacts/transfers')
  })
  test('exportContacts and getImportTemplate', async () => {
    reply = () => json(200, { fileName: 'x.csv', csv: '\uFEFFa\r\n', rowCount: 0 })
    await contacts.exportContacts({ scope: 'team', teamId: TO })
    assert.equal(last().url, '/api/contacts/export')
    assert.deepEqual(last().body, { scope: 'team', teamId: TO })
    await contacts.getImportTemplate()
    assert.equal(last().url, '/api/contacts/import/template')
    assert.equal(last().method, 'GET')
    assert.equal(last().headers[CSRF_HEADER], undefined)
  })
  test('previewImport and commitImport send the file, token and import key', async () => {
    reply = () => json(200, {})
    const file = { csv: 'hr_name,phone,company\r\n', fileName: 'a.csv', forMemberId: TO }
    await contacts.previewImport(file)
    assert.equal(last().url, '/api/contacts/import/preview')
    assert.deepEqual(last().body, file)
    const key = contacts.newImportKey()
    assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.notEqual(contacts.newImportKey(), key)
    await contacts.commitImport(file, 'tok', key)
    assert.equal(last().url, '/api/contacts/import')
    assert.deepEqual(last().body, { ...file, token: 'tok', importKey: key })
  })
  test('a member import leaves forMemberId out', async () => {
    reply = () => json(200, {})
    await contacts.previewImport({ csv: 'x', fileName: 'a.csv' })
    assert.deepEqual(last().body, { csv: 'x', fileName: 'a.csv' })
  })
  test('listAuditEvents sends the filters as the query', async () => {
    reply = () => json(200, { items: [], page: { page: 1, pageSize: 50, total: 0, totalPages: 0 } })
    await audit.listAuditEvents({ entityType: 'contact', action: 'contact.deleted', from: '2026-12-01', to: undefined })
    assert.equal(pathOf(last()), '/api/audit-log')
    assert.deepEqual(query(last()), { entityType: 'contact', action: 'contact.deleted', from: '2026-12-01' })
  })
})

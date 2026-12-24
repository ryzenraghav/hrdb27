// The admin member import: helpers, API calls, the file's journey from bytes to request, and the
// contract with the backend source (columns, limits, error codes, route guards).
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { ApiError, CSRF_HEADER, clearCsrfToken, setCsrfToken } from '../src/api/http.ts'
import { commitMemberImport, getMemberImportTemplate, previewMemberImport } from '../src/api/users.ts'
import { MAX_IMPORT_CHARS, MAX_IMPORT_ROWS } from '../src/lib/csv.ts'
import { decodeCsvBytes } from '../src/lib/csvEncoding.ts'
import { alreadyImported, commitFailure, confirmLabel, previewSummary, recheckedMessage, rowState, rowsToShow, TEAM_CAPACITY, teamOptionLabel } from '../src/lib/memberImport.ts'
import type { MemberImportPreview, MemberImportRow } from '../src/lib/types.ts'

const TEAM = '00000000-0000-4000-8000-000000000031'
const issue = (code: string) => ({ field: 'email' as const, code, message: code })
const row = (n: number, errors: string[] = [], warnings: string[] = []): MemberImportRow => ({
  row: n, name: `P${n}`, email: `2024cs000${n}@svce.ac.in`, errors: errors.map(issue), warnings: warnings.map(issue),
})
function preview(rows: MemberImportRow[], fileErrors: { code: string; message: string }[] = []): MemberImportPreview {
  const withErrors = rows.filter((r) => r.errors.length > 0).length
  return {
    team: { id: TEAM, name: 'Team 1', activeMembers: 0, capacity: 14 },
    columns: { mapped: [], ignored: [] },
    totals: { rows: rows.length, ready: rows.length - withErrors, withErrors, withWarnings: rows.filter((r) => r.warnings.length > 0).length },
    fileErrors, rows, canImport: withErrors === 0 && fileErrors.length === 0, token: 'a'.repeat(64),
  }
}

describe('what the page says', () => {
  test('team options show how full each team is', () => {
    assert.equal(teamOptionLabel({ name: 'Team 1', activeMembers: 0 }), 'Team 1: 0 of 14 members')
    assert.equal(teamOptionLabel({ name: 'Team 1', activeMembers: null }), 'Team 1')
  })
  test('a clean file, with and without rows to double-check', () => {
    assert.equal(previewSummary(preview([row(2), row(3)])), 'All 2 rows can be added to Team 1.')
    assert.equal(previewSummary(preview([row(2), row(3, [], ['w'])])), 'All 2 rows can be added to Team 1. 1 row to double-check.')
    assert.equal(confirmLabel(preview([row(2)])), 'Add 1 member to Team 1')
    assert.equal(confirmLabel(preview([row(2), row(3)])), 'Add 2 members to Team 1')
  })
  test('one bad row means nobody can be added', () => {
    assert.match(previewSummary(preview([row(2), row(3, ['e'])])), /^1 of 2 rows has errors\. Nobody can be added/)
    assert.match(previewSummary(preview([row(2, ['e']), row(3, ['e'])])), /^2 of 2 rows have errors/)
  })
  test('a file that is too long for the team cannot be imported', () => {
    assert.match(previewSummary(preview([row(2)], [{ code: 'team_full', message: 'full' }])), /cannot be imported/)
  })
  test('errors first, then warnings, then the file order; the input is not changed', () => {
    const rows = [row(2), row(3, [], ['w']), row(4, ['e'], ['w']), row(5), row(6, ['e'])]
    assert.deepEqual(rowsToShow(rows).map((r) => r.row), [4, 6, 3, 2, 5])
    assert.deepEqual(rows.map((r) => r.row), [2, 3, 4, 5, 6])
    assert.deepEqual(rows.map(rowState), ['ready', 'warning', 'error', 'ready', 'error'])
  })
})

describe('after a failed confirm', () => {
  test('refusals that a new preview explains', () => {
    for (const code of ['import_changed', 'import_has_errors', 'email_taken', 'team_full']) {
      assert.equal(commitFailure(new ApiError('x', 409, code)), 'recheck', code)
    }
  })
  test('no usable answer: the import may have happened', () => {
    assert.equal(commitFailure(new ApiError('x', 0, 'network_error')), 'unknown')
    assert.equal(commitFailure(new ApiError('x', 502, 'http_error')), 'unknown')
    assert.equal(commitFailure(new ApiError('x', 200, 'invalid_response')), 'unknown')
    assert.equal(commitFailure(new Error('x')), 'unknown')
  })
  test('plain refusals: signed out, not allowed, too many checks, database busy', () => {
    for (const [status, code] of [[401, 'unauthenticated'], [403, 'forbidden'], [429, 'rate_limited'], [503, 'database_busy']] as const) {
      assert.equal(commitFailure(new ApiError('x', status, code)), 'refused', code)
    }
  })
  test('it did happen when everyone in the file is already in HRDB', () => {
    assert.equal(alreadyImported(preview([row(2, ['already_in_hrdb']), row(3, ['already_in_hrdb'])])), true)
    assert.equal(alreadyImported(preview([row(2, ['already_in_hrdb']), row(3)])), false)
    assert.equal(alreadyImported(preview([])), false)
  })
  test('a refusal after a dropped connection never claims that nobody was added when everybody was', () => {
    // Found in the browser check: Chrome re-sent the confirm, and only the second answer (409) arrived.
    const done = preview([row(2, ['already_in_hrdb']), row(3, ['already_in_hrdb'])])
    for (const kind of ['recheck', 'unknown'] as const) assert.match(recheckedMessage(kind, 'nobody was added', done), /already gone through/)
  })
  test('otherwise: the refusal itself, a safe retry, or "check the Users page"', () => {
    const clean = preview([row(2)])
    assert.equal(recheckedMessage('recheck', 'refused', clean), 'refused')
    assert.equal(recheckedMessage('recheck', 'refused', null), 'refused')
    assert.match(recheckedMessage('unknown', 'x', clean), /nobody has been added so far/)
    assert.match(recheckedMessage('unknown', 'x', null), /not clear whether/)
  })
})

describe('API calls', () => {
  const realFetch = globalThis.fetch
  let calls: { url: string; method: string; body: unknown; headers: Record<string, string> }[] = []
  let reply: () => Response
  beforeEach(() => {
    calls = []
    reply = () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    setCsrfToken('csrf-test')
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, headers: (init?.headers ?? {}) as Record<string, string> })
      return reply()
    }) as typeof fetch
  })
  afterEach(() => {
    globalThis.fetch = realFetch
    clearCsrfToken()
  })

  test('template, preview and commit: route, body and CSRF; no role is ever sent', async () => {
    const file = { csv: 'name,email\nA,b', fileName: 'm.csv' }
    await getMemberImportTemplate()
    await previewMemberImport(TEAM, file)
    await commitMemberImport(TEAM, file, 'tok')
    assert.deepEqual(calls.map((c) => [c.method, new URL(c.url, 'http://x.invalid').pathname, c.body]), [
      ['GET', '/api/users/import/template', undefined],
      ['POST', '/api/users/import/preview', { teamId: TEAM, ...file }],
      ['POST', '/api/users/import', { teamId: TEAM, ...file, token: 'tok' }],
    ])
    assert.deepEqual(calls.map((c) => c.headers[CSRF_HEADER]), [undefined, 'csrf-test', 'csrf-test'])
  })
  test('a refusal arrives as an ApiError with the backend\'s code', async () => {
    reply = () => new Response(JSON.stringify({ error: { code: 'import_has_errors', message: 'No.' } }), { status: 409, headers: { 'Content-Type': 'application/json' } })
    await assert.rejects(commitMemberImport(TEAM, { csv: 'x', fileName: 'm.csv' }, 't'), (e) => commitFailure(e) === 'recheck' && (e as Error).message === 'No.')
  })
})

describe('encodings: the same file saved four ways gives the same text', () => {
  const text = 'name,email\r\nRené Müller,2024cs0001@svce.ac.in\r\n'
  const utf16 = (le: boolean) => Uint8Array.from([...(le ? [0xff, 0xfe] : [0xfe, 0xff]), ...[...text].flatMap((c) => (le ? [c.charCodeAt(0) & 0xff, c.charCodeAt(0) >> 8] : [c.charCodeAt(0) >> 8, c.charCodeAt(0) & 0xff]))])
  const cases: [string, Uint8Array, string][] = [
    ['UTF-8 with a byte-order mark', Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]), 'utf-8'],
    ['UTF-16 LE with a mark', utf16(true), 'utf-16le'],
    ['UTF-16 BE with a mark', utf16(false), 'utf-16be'],
    ['Windows-1252 (Excel)', Uint8Array.from([...text].map((c) => c.charCodeAt(0))), 'windows-1252'],
  ]
  for (const [name, bytes, encoding] of cases) {
    test(name, () => assert.deepEqual(decodeCsvBytes(bytes), { ok: true, text, encoding }))
  }
})

describe('contract with the backend source', () => {
  const backend = (p: string) => readFileSync(new URL(`../../backend/src/${p}`, import.meta.url), 'utf8')
  const service = backend('modules/users/memberImport.service.ts')
  const contactImport = backend('modules/contacts/import.service.ts')
  const page = readFileSync(new URL('../src/pages/admin/ImportMembers.tsx', import.meta.url), 'utf8')

  test('team size and file limits', () => {
    assert.equal(TEAM_CAPACITY, Number(/TEAM_CAPACITY = (\d+)/.exec(service)?.[1]))
    assert.equal(MAX_IMPORT_ROWS, Number(/MAX_IMPORT_ROWS = (\d+)/.exec(contactImport)?.[1]))
    assert.equal(MAX_IMPORT_CHARS, Number(/MAX_IMPORT_CHARS = ([\d_]+)/.exec(contactImport)?.[1]?.replaceAll('_', '')))
    assert.match(service, /maxRecords: MAX_IMPORT_ROWS/)
  })
  test('the codes the page reacts to exist in the backend', () => {
    for (const code of ['import_changed', 'import_has_errors', 'already_in_hrdb']) assert.ok(service.includes(`'${code}'`), code)
    for (const code of ['email_taken', 'team_full']) assert.ok(backend('db/pgErrors.ts').includes(`'${code}'`), code)
  })
  test('the page is an admin route, reads files through the shared decoder, and confirms before it saves', () => {
    const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')
    assert.match(app, /path="\/admin\/users\/import" element=\{<RequireRole roles=\{\['admin'\]\}>/)
    assert.match(page, /decodeCsvBytes\(await f\.arrayBuffer\(\)\)/)
    assert.match(page, /disabled=\{!preview\.canImport/)
    assert.match(page, /<ConfirmDialog/)
  })
})

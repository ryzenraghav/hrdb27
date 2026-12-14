/**
 * Stage 4 (migration 0009): the pure parts of the audit log, contact deletion, bulk transfers,
 * export and import. No database: the services' SQL behaviour, RLS and triggers are tested on
 * throwaway clusters (tests/db/stage4/) and end to end (test/e2e/authz.e2e.test.ts).
 */
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { Actor } from '../../src/authz/actor.js';
import { assertImportRecipient, can } from '../../src/authz/policy.js';
import { translateDbError } from '../../src/db/pgErrors.js';
import type { TxClient } from '../../src/db/transaction.js';
import { csvField, neutraliseFormula, parseCsv, UTF8_BOM, writeCsv } from '../../src/lib/csv.js';
import { AuditListQuery } from '../../src/modules/audit/audit.service.js';
import { ExportBody, exportContacts } from '../../src/modules/contacts/export.service.js';
import {
  findMisdecodedLine, ImportCommitBody, importTemplate, normaliseHeader, parseImportFile, RateLimiter,
} from '../../src/modules/contacts/import.service.js';
import { ContactDeleteBody, deleteContact } from '../../src/modules/contacts/lifecycle.service.js';
import { TransferCommitBody, TransferPreviewBody } from '../../src/modules/contacts/transfers.service.js';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TEAM = U(31);
const member: Actor = { userId: U(21), role: 'member', teamId: TEAM };
const ed: Actor = { userId: U(11), role: 'ed', teamId: TEAM };
const admin: Actor = { userId: U(1), role: 'admin', teamId: null };
const LIMITS = { maxRecords: 5, maxFields: 10, maxFieldLength: 20 };
const codeOf = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code);

describe('CSV reading (RFC 4180)', () => {
  it('reads quoted fields with commas, doubled quotes and line breaks; CRLF, LF and a BOM', () => {
    const { records, lines } = parseCsv(`${UTF8_BOM}a,b\r\n"x, y","say ""hi"""\n"two\nlines",z\n`, { ...LIMITS, maxFieldLength: 50 });
    expect(records).toEqual([['a', 'b'], ['x, y', 'say "hi"'], ['two\nlines', 'z']]);
    expect(lines).toEqual([1, 2, 3]);
  });

  it('skips blank lines and keeps the line numbers people see', () => {
    const { records, lines } = parseCsv('h\n\n1\n\n2', LIMITS);
    expect(records).toEqual([['h'], ['1'], ['2']]);
    expect(lines).toEqual([1, 3, 5]);
  });

  it.each([
    ['an unclosed quote', 'a\n"open', 'malformed_csv'],
    ['a quote inside an unquoted value', 'a\nab"c', 'malformed_csv'],
    ['text after a closing quote', 'a\n"x"y', 'malformed_csv'],
    ['more rows than allowed', 'h\n1\n2\n3\n4\n5\n6', 'too_many_rows'],
    ['more columns than allowed', `${'x,'.repeat(10)}x`, 'too_many_columns'],
    ['a value that is too long', `h\n${'x'.repeat(21)}`, 'field_too_long'],
  ])('refuses %s for the whole file', (_l, text, code) => {
    expect(() => parseCsv(text, LIMITS)).toThrow(expect.objectContaining({ code }));
  });
});

describe('CSV writing and formula neutralisation', () => {
  it.each(['=1+1', '+91 98', '-2', '@SUM(A1)', '\tx', '\rx', '=HYPERLINK("http://x")'])('neutralises %j', (v) => {
    expect(neutraliseFormula(v)).toBe(`'${v}`);
  });

  it('leaves ordinary values alone, and quotes only when needed', () => {
    expect(neutraliseFormula('Zoho')).toBe('Zoho');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('line\nbreak')).toBe('"line\nbreak"');
    expect(csvField(' padded')).toBe('" padded"');
    expect(csvField('plain')).toBe('plain');
  });

  it('writes a BOM, CRLF line ends, empty cells for null, and neutralised text (numbers are not touched)', () => {
    const csv = writeCsv(['A', 'B', 'C'], [['=cmd', null, -1], ['Chennai, TN', 'é', true]]);
    expect(csv).toBe(`${UTF8_BOM}A,B,C\r\n'=cmd,,-1\r\n"Chennai, TN",é,true\r\n`);
  });

  it('round-trips through the reader', () => {
    const rows = [['x, "y"', 'two\r\nlines', 'plain']];
    const { records } = parseCsv(writeCsv(['a', 'b', 'c'], rows), { ...LIMITS, maxFieldLength: 50 });
    expect(records.slice(1)).toEqual(rows);
  });
});

describe('import: headers, validation, duplicates', () => {
  const file = (header: string, ...rows: string[]) => [header, ...rows].join('\n');

  it('the template is the header row only (no invented example person)', () => {
    expect(importTemplate()).toBe(`${UTF8_BOM}hr_name,phone,email,company,interview_mode,hr_count,transport,internship,address\r\n`);
  });

  it('maps template names and aliases (Q-23); lists unknown columns as ignored', () => {
    expect(normaliseHeader('  Phone Number ')).toBe('phone_number');
    expect(normaliseHeader('E-mail')).toBe('e_mail');
    const f = parseImportFile(file('HR Name,Mobile,Mail,Company Name,Remarks', 'T:hr,98765 43210,X@Example.com,T:co,hello'));
    expect(f.mapped.map((m) => m.column)).toEqual(['hr_name', 'phone', 'email', 'company']);
    expect(f.ignored).toEqual(['Remarks']);
    expect(f.rows[0]).toMatchObject({ line: 2, status: 'new', contact: { phone: '9876543210', email: 'x@example.com', transport: 'None', hrCount: 1, internship: false } });
  });

  it.each([
    ['a missing required column', file('hr_name,phone', 'a,9876543210'), 'missing_columns'],
    ['two columns for one field', file('hr_name,phone,mobile,company', 'a,1,2,c'), 'duplicate_column'],
    ['a header with no rows', file('hr_name,phone,company'), 'no_rows'],
    ['an empty file', '', 'empty_file'],
    ['a malformed file', file('hr_name,phone,company', '"a,1,c'), 'malformed_csv'],
  ])('refuses %s for the whole file', (_l, text, code) => {
    expect(() => parseImportFile(text)).toThrow(expect.objectContaining({ code, statusCode: 422 }));
  });

  // QA-01 (Phase 2): mis-decoded text is refused for the whole file instead of being stored.
  it('keeps accented and non-Latin names exactly as written (René, Société, Zoë, Tamil, Hindi), with or without a BOM', () => {
    for (const prefix of ['', UTF8_BOM]) {
      const f = parseImportFile(prefix + file('hr_name,phone,company,address',
        'René Dupont,9876543210,Société Générale,Zoë Street',
        'செயற்கை நுண்ணறிவு,9876543211,தமிழ் நிறுவனம்,சென்னை',
        'राहुल शर्मा,9876543212,Crème Brûlée Pvt Ltd,Ñandú Road'));
      expect(f.rows.map((r) => r.status)).toEqual(['new', 'new', 'new']);
      expect(f.rows.map((r) => [r.contact!.hrName, r.contact!.company, r.contact!.address])).toEqual([
        ['René Dupont', 'Société Générale', 'Zoë Street'],
        ['செயற்கை நுண்ணறிவு', 'தமிழ் நிறுவனம்', 'சென்னை'],
        ['राहुल शर्मा', 'Crème Brûlée Pvt Ltd', 'Ñandú Road'],
      ]);
    }
  });

  it.each([
    ['a replacement character (a Windows-1252 file read as UTF-8)', 'Ren\uFFFD,9876543210,Soci\uFFFDt\uFFFD', 2],
    ['a C1 control character (Windows text read as ISO-8859-1)', 'ok,9876543210,c\nRen\u0092s,9876543211,c', 3],
  ])('refuses %s for the whole file, naming the line but not the value', (_l, rows, line) => {
    const text = file('hr_name,phone,company', rows);
    expect(findMisdecodedLine(text)).toBe(line);
    let caught: { code?: string; statusCode?: number; message?: string } = {};
    try { parseImportFile(text); } catch (e) { caught = e as typeof caught; }
    expect(caught).toMatchObject({ code: 'invalid_encoding', statusCode: 422 });
    expect(caught.message).toContain(`line ${line}`);
    expect(caught.message).toContain('CSV UTF-8');
    expect(caught.message).not.toContain('Ren');
  });

  it('a clean file has no mis-decoded line', () => {
    expect(findMisdecodedLine(file('hr_name,phone,company', 'René,9876543210,€ Corp — “quoted”'))).toBeNull();
  });

  it('row errors name the column and rule, never the value', () => {
    const f = parseImportFile(file(
      'hr_name,phone,email,company,interview_mode,hr_count,transport,internship',
      ',12345,not-an-email,T:co,phone call,0,bus,maybe',
    ));
    expect(f.rows[0]!.status).toBe('invalid');
    expect(f.rows[0]!.errors.map((e) => [e.field, e.code])).toEqual([
      ['hr_name', 'required'], ['phone', 'invalid_phone'], ['email', 'invalid_email'], ['interview_mode', 'invalid_choice'],
      ['transport', 'invalid_choice'], ['hr_count', 'invalid_number'], ['internship', 'invalid_choice'],
    ]);
    const text = JSON.stringify(f.rows[0]!.errors);
    for (const v of ['12345', 'not-an-email', 'phone call', 'bus', 'maybe']) expect(text).not.toContain(v);
  });

  it('accepts choices in any case, and yes/no words for internship', () => {
    const f = parseImportFile(file('hr_name,phone,company,interview_mode,transport,internship,hr_count', 'a,+91 98765 43210,c,OFFLINE,required,Y,3'));
    expect(f.rows[0]!.contact).toMatchObject({ interviewMode: 'Offline', transport: 'Required', internship: true, hrCount: 3 });
  });

  it('the first valid row with a phone or email wins (Q-24); invalid rows do not claim numbers', () => {
    const f = parseImportFile(file(
      'hr_name,phone,email,company',
      'bad,9876543210,,',               // line 2: invalid (no company): does not claim the number
      'a,9876543210,a@x.com,c',          // line 3: new
      'b,09876543210,,c',                // line 4: same phone as line 3
      'c,9876500000,A@X.COM,c',          // line 5: same email as line 3
      'd,9876500001,,c',                 // line 6: new
    ));
    expect(f.rows.map((r) => [r.line, r.status, r.duplicateOfRow])).toEqual([
      [2, 'invalid', null], [3, 'new', null], [4, 'duplicate_in_file', 3], [5, 'duplicate_in_file', 3], [6, 'new', null],
    ]);
  });
});

describe('import: rate limit (Q-27) and retry key', () => {
  it('allows `limit` attempts per key per window, then refuses until the window passes', () => {
    let now = 0;
    const rl = new RateLimiter(2, 1000, () => now);
    expect([rl.take('u'), rl.take('u'), rl.take('u'), rl.take('v')]).toEqual([true, true, false, true]);
    now = 1001;
    expect(rl.take('u')).toBe(true);
  });

  it('a commit needs a UUID import key and the 64-hex preview token', () => {
    const base = { csv: 'x', fileName: 'C:\\Users\\someone\\contacts.csv', forMemberId: U(21) };
    expect(ImportCommitBody.safeParse({ ...base, token: 'a'.repeat(64), importKey: U(99) }).success).toBe(true);
    expect(ImportCommitBody.safeParse({ ...base, token: 'a'.repeat(64) }).success).toBe(false);
    expect(ImportCommitBody.safeParse({ ...base, token: 'nope', importKey: U(99) }).success).toBe(false);
    // Only the file's own name is kept, never the uploader's local path.
    expect(ImportCommitBody.parse({ ...base, token: 'a'.repeat(64), importKey: U(99) }).fileName).toBe('contacts.csv');
  });
});

describe('permissions (R14, Q-5, Q-15)', () => {
  it.each([
    ['contact.delete', [false, true, true]],
    ['contact.restore', [false, false, true]],
    ['contact.transfer', [false, true, true]],
    ['contact.handover', [false, false, true]],
    ['contact.export', [false, true, true]],
    ['contact.import', [true, true, true]],
    ['audit.read', [false, false, true]],
  ] as const)('%s: member, ED, admin = %j', (action, expected) => {
    expect([member, ed, admin].map((a) => can(a, action))).toEqual(expected);
  });

  it('a member imports only for themselves', () => {
    const self = { id: member.userId, role: 'member' as const, teamId: TEAM, isActive: true };
    expect(() => assertImportRecipient(member, self)).not.toThrow();
    expect(() => assertImportRecipient(member, { ...self, id: U(22) })).toThrow(expect.objectContaining({ code: 'recipient_not_allowed' }));
    expect(() => assertImportRecipient(ed, { ...self, id: U(22) })).not.toThrow();
    expect(() => assertImportRecipient(ed, { ...self, id: U(22), teamId: U(32) })).toThrow(expect.objectContaining({ code: 'invalid_recipient' }));
  });
});

describe('request schemas', () => {
  it('delete needs the version and a 3-500 character reason (Q-50)', () => {
    expect(ContactDeleteBody.safeParse({ version: 1, reason: 'wrong company' }).success).toBe(true);
    expect(ContactDeleteBody.safeParse({ version: 1, reason: '  x ' }).success).toBe(false);
    expect(ContactDeleteBody.safeParse({ version: 1 }).success).toBe(false);
    expect(ContactDeleteBody.safeParse({ reason: 'wrong company' }).success).toBe(false);
    expect(ContactDeleteBody.safeParse({ version: 1, reason: 'x'.repeat(501) }).success).toBe(false);
    expect(ContactDeleteBody.safeParse({ version: 1, reason: 'ok reason', hard: true }).success).toBe(false);
  });

  it('transfers: selected ids are unique and bounded; a handover commit needs a reason (Q-13)', () => {
    expect(TransferPreviewBody.safeParse({ kind: 'selected', contactIds: [U(1)], toOwnerId: U(2) }).success).toBe(true);
    expect(TransferPreviewBody.safeParse({ kind: 'selected', contactIds: [U(1), U(1)], toOwnerId: U(2) }).success).toBe(false);
    expect(TransferPreviewBody.safeParse({ kind: 'selected', contactIds: [], toOwnerId: U(2) }).success).toBe(false);
    expect(TransferPreviewBody.safeParse({ kind: 'everything', toOwnerId: U(2) }).success).toBe(false);
    const handover = { kind: 'handover', fromOwnerId: U(3), toOwnerId: U(2), token: 'b'.repeat(64) };
    expect(TransferCommitBody.safeParse(handover).success).toBe(false);
    expect(TransferCommitBody.parse({ ...handover, reason: 'left FORESE' })).toMatchObject({ deactivateFrom: false });
    // A selected transfer cannot ask to deactivate anyone.
    expect(TransferCommitBody.safeParse({ kind: 'selected', contactIds: [U(1)], toOwnerId: U(2), token: 'b'.repeat(64), deactivateFrom: true }).success).toBe(false);
  });

  it('export: teamId only with scope team', () => {
    expect(ExportBody.safeParse({ scope: 'all' }).success).toBe(true);
    expect(ExportBody.safeParse({ scope: 'all', teamId: TEAM }).success).toBe(false);
    expect(ExportBody.safeParse({ scope: 'team', teamId: TEAM }).success).toBe(true);
  });

  it('audit filters are exact and bounded', () => {
    expect(AuditListQuery.safeParse({ action: 'contact.deleted' }).success).toBe(true);
    expect(AuditListQuery.safeParse({ action: "x'; drop" }).success).toBe(false);
    expect(AuditListQuery.safeParse({ pageSize: '201' }).success).toBe(false);
    expect(AuditListQuery.safeParse({ from: '2026-12-13', to: '2026-12-01' }).success).toBe(false);
  });
});

describe('services refuse before touching the database', () => {
  const fake = () => {
    const calls: string[] = [];
    const tx = { query: vi.fn(async (sql: string) => { calls.push(sql); return { rows: [] }; }) } as unknown as TxClient;
    return { tx, calls };
  };

  it('members cannot delete or export; an ED cannot export another team or everything', async () => {
    const f = fake();
    expect(await codeOf(deleteContact(f.tx, member, U(5), { version: 1, reason: 'abc' }))).toBe('forbidden');
    expect(await codeOf(exportContacts(f.tx, member, { scope: 'team' }))).toBe('forbidden');
    expect(await codeOf(exportContacts(f.tx, ed, { scope: 'all' }))).toBe('export_scope');
    expect(await codeOf(exportContacts(f.tx, ed, { scope: 'team', teamId: U(32) }))).toBe('export_scope');
    expect(await codeOf(exportContacts(f.tx, admin, { scope: 'team' }))).toBe('team_required');
    expect(f.calls).toEqual([]);
  });

  it('a contact the caller cannot see is 404 before the delete function runs', async () => {
    const f = fake();
    expect(await codeOf(deleteContact(f.tx, ed, U(5), { version: 1, reason: 'abc' }))).toBe('not_found');
    expect(f.calls.some((c) => c.includes('contact_soft_delete'))).toBe(false);
  });
});

describe('database refusals from migration 0009', () => {
  const dbError = (code: string, extra: Partial<pg.DatabaseError> = {}) => {
    const err = new pg.DatabaseError('contacts: something internal', 10, 'error');
    Object.assign(err, { code, severity: 'ERROR', ...extra });
    return err;
  };
  it.each([
    ['HRD01', 404, 'not_found'],
    ['HRD02', 409, 'version_conflict'],
    ['HRD03', 409, 'blacklisted_not_deletable'],
    ['HRD04', 409, 'restore_conflict'],
    ['22023', 422, 'invalid_value'],
  ])('%s -> %i %s, without the database message', (code, status, out) => {
    const e = translateDbError(dbError(code));
    expect(e).toMatchObject({ statusCode: status, code: out });
    expect(e!.message).not.toMatch(/internal/);
  });

  it('a reused import key is 409 import_key_used', () => {
    expect(translateDbError(dbError('23505', { constraint: 'uploads_import_key_key' }))).toMatchObject({ statusCode: 409, code: 'import_key_used' });
  });
});

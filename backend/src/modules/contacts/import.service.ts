import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Actor } from '../../authz/actor.js';
import { findVisibleUser } from '../../authz/lookups.js';
import { assertImportRecipient } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { CsvError, parseCsv, writeCsv } from '../../lib/csv.js';
import { ConflictError, RateLimitedHttpError, UnprocessableError } from '../../lib/httpErrors.js';
import { normalizeIndianPhone, PHONE_MESSAGES } from '../../lib/phone.js';
import { recordAuditEvent } from '../audit/audit.service.js';
import { FIELD } from './contacts.schemas.js';

/**
 * Stage 4, feature 5: bulk CSV import (BULK_UPLOAD_FLOW.md, Q-22 to Q-27, Q-47, Q-48).
 *
 * Flow: download the template -> preview -> confirm (commit). Both preview and commit receive the
 * file's text and do the same work:
 *   1. read the CSV (lib/csv.ts; at most 5,000 rows, Q-22) and map its headers: the template's
 *      names, or a known alias (Q-23); other columns are ignored and listed; a missing required
 *      column (HR name, phone, company) fails the whole file with one error;
 *   2. validate each row with the same rules as a single contact (phone normalised, D-1);
 *   3. a row with the same phone or email as an EARLIER valid row is a duplicate in the file
 *      (first row wins, Q-24);
 *   4. insert the remaining rows for the recipient with INSERT ... ON CONFLICT DO NOTHING, as the
 *      caller, under RLS and every contacts trigger. A row the database skips is "Already in HRDB"
 *      (Q-26): the unique indexes see every team's contacts, but nothing about the matching contact
 *      (owner, team, id) is ever returned.
 * The preview runs step 4 in a transaction that is ROLLED BACK, so it reports exactly what the
 * commit would do at that moment and keeps nothing. No staging table holds the file's personal data
 * at rest (a deliberate deviation from upload_rows in the design; see the Stage 4 report).
 *
 * Partial import (Q-25, documented): the commit imports the valid, new rows and skips the others,
 * all in ONE transaction: if anything unexpected fails, nothing is imported. There is no undo
 * (Q-48). Commits run one at a time (advisory lock, Q-47).
 *
 * Safe retries: the client sends an import key (a UUID it generates once per confirmed import). The
 * first commit stores it on the upload record (unique, migration 0009); a retry with the same key
 * returns that first result and imports nothing again. Stage 6 (migration 0010): the record also
 * stores a fingerprint of the recipient and the CSV text, and only the same person retrying the same
 * file counts as a retry; the same key with anything else is refused (409 import_key_conflict).
 *
 * The preview token is a hash of the recipient and the parsed rows, so a commit can only import
 * what was previewed; a changed file or recipient is refused (409 import_changed).
 *
 * Row errors name the row, the column and the rule, never a value and never anything about other
 * contacts. Previews and commits are rate-limited per user (Q-27), because each one tells the
 * caller whether numbers already exist in HRDB.
 */

export const MAX_IMPORT_ROWS = 5000;
export const MAX_IMPORT_CHARS = 3_000_000;

export const IMPORT_COLUMNS = [
  'hr_name', 'phone', 'email', 'company', 'interview_mode', 'hr_count', 'transport', 'internship', 'address',
] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];
const REQUIRED: readonly ImportColumn[] = ['hr_name', 'phone', 'company'];

/** Header names (normalised: lower case, spaces/dashes/dots as '_') -> template column (Q-23). */
const ALIASES: Readonly<Record<string, ImportColumn>> = {
  hr_name: 'hr_name', hr: 'hr_name', name: 'hr_name', hr_contact: 'hr_name', contact_name: 'hr_name', hr_contact_name: 'hr_name',
  phone: 'phone', mobile: 'phone', phone_number: 'phone', mobile_number: 'phone', contact_number: 'phone', phone_no: 'phone', mobile_no: 'phone',
  email: 'email', mail: 'email', email_id: 'email', e_mail: 'email', email_address: 'email', mail_id: 'email',
  company: 'company', company_name: 'company', organisation: 'company', organization: 'company',
  interview_mode: 'interview_mode', mode: 'interview_mode',
  hr_count: 'hr_count', number_of_hrs: 'hr_count', no_of_hrs: 'hr_count', hrs: 'hr_count',
  transport: 'transport',
  internship: 'internship', internships: 'internship',
  address: 'address', location: 'address',
};
const LABEL: Readonly<Record<ImportColumn, string>> = {
  hr_name: 'HR name', phone: 'Phone', email: 'Email', company: 'Company', interview_mode: 'Interview mode',
  hr_count: 'HR count', transport: 'Transport', internship: 'Internship', address: 'Address',
};

export function normaliseHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[\s\-.]+/g, '_').replace(/[^a-z_]/g, '').replace(/_+/g, '_').replace(/^_|_$/g, '');
}

/** The template: the column names only (no example person, so nothing invented is ever imported). */
export function importTemplate(): string {
  return writeCsv(IMPORT_COLUMNS, []);
}

// --- Bodies and responses -------------------------------------------------------------------------

export const FILE_NAME = z.string().trim().min(1).max(255)
  .transform((n) => n.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255) || 'import.csv');

export const ImportPreviewBody = z.strictObject({
  csv: z.string().min(1).max(MAX_IMPORT_CHARS).describe('The file\'s text (UTF-8).'),
  fileName: FILE_NAME,
  forMemberId: z.uuid().optional().describe('Whose contacts these become. A member may omit it (themselves); EDs and admins must name an active member (ED: of their team).'),
});
export type ImportPreviewInput = z.output<typeof ImportPreviewBody>;

export const ImportCommitBody = ImportPreviewBody.extend({
  token: z.string().regex(/^[0-9a-f]{64}$/).describe('The `token` from the preview of exactly this file and recipient.'),
  importKey: z.uuid().describe('Generated once by the client for this import; a retry with the same key returns the first result.'),
});
export type ImportCommitInput = z.output<typeof ImportCommitBody>;

export const ROW_STATUSES = ['new', 'invalid', 'duplicate_in_file', 'already_in_hrdb'] as const;
type RowStatus = (typeof ROW_STATUSES)[number];

const RowError = z.object({ field: z.enum(IMPORT_COLUMNS).nullable(), code: z.string(), message: z.string() });
const RowOutcome = z.object({
  row: z.number().int().min(1).describe('The line in the file where the row starts (the header is line 1).'),
  status: z.enum(ROW_STATUSES),
  errors: z.array(RowError).describe('Why the row is invalid; empty otherwise. Never contains a value.'),
  duplicateOfRow: z.number().int().nullable().describe('duplicate_in_file: the earlier row that is kept.'),
  hrName: z.string().nullable(),
  company: z.string().nullable(),
  phone: z.string().nullable().describe('As it will be stored (canonical 10 digits).'),
});
const Totals = z.object({
  rows: z.number().int().min(0),
  new: z.number().int().min(0),
  invalid: z.number().int().min(0),
  duplicateInFile: z.number().int().min(0),
  alreadyInHrdb: z.number().int().min(0),
});
export const ImportPreviewResponse = z.object({
  forMemberId: z.guid(),
  columns: z.object({
    mapped: z.array(z.object({ column: z.enum(IMPORT_COLUMNS), header: z.string() })),
    ignored: z.array(z.string()),
  }),
  totals: Totals,
  rows: z.array(RowOutcome),
  token: z.string(),
});
export const ImportCommitResponse = z.object({
  replayed: z.boolean().describe('true: this import key was already committed; nothing was imported again.'),
  uploadId: z.guid(),
  rowsTotal: z.number().int().min(0),
  rowsAdded: z.number().int().min(0),
  rowsSkipped: z.number().int().min(0),
  totals: Totals.nullable().describe('null for a replay.'),
  rows: z.array(RowOutcome).describe('Empty for a replay.'),
});
export type ImportPreview = z.output<typeof ImportPreviewResponse>;
export type ImportCommitResult = z.output<typeof ImportCommitResponse>;
type Outcome = z.output<typeof RowOutcome>;

// --- Rate limit (Q-27) ------------------------------------------------------------------------------

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly limit: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}
  /** Counts one attempt for `key`; false when the key already used its limit in the window. */
  take(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (v.every((x) => t - x >= this.windowMs)) this.hits.delete(k);
    }
    return true;
  }
  reset(): void {
    this.hits.clear();
  }
}

/** Q-27: 30 previews or commits per user per 10 minutes. */
export const IMPORT_RATE = { bucket: 'contacts.import', limit: 30, windowSeconds: 600 } as const;

/**
 * Fallback for databases without migration 0011 only: counts per server process, so it is neither
 * shared between instances nor kept across restarts (Stage 5 F-09). With 0011 the count is kept in
 * the database (public.take_rate_limit) and shared by every backend process.
 */
export const importLimiter = new RateLimiter(IMPORT_RATE.limit, IMPORT_RATE.windowSeconds * 1000);

export class RateLimitedError extends RateLimitedHttpError {
  constructor() {
    super('rate_limited', 'Too many import checks in a short time; wait a few minutes and try again', 60);
    this.name = 'RateLimitedError';
  }
}

/**
 * Stage 7 (F-09): counts one import preview or commit by the signed-in user, in its OWN committed
 * transaction run before the import's (a preview is rolled back, and a failed commit too, so a count
 * kept inside them would vanish). Every attempt counts: refused, failed and replayed ones alike. The
 * window slides, so nobody is blocked for longer than it. The database function takes an advisory
 * lock per user and bucket, so concurrent requests on any number of instances count exactly once each.
 */
export async function takeImportAllowance(
  run: <T>(fn: (tx: TxClient) => Promise<T>) => Promise<T>,
  userId: string,
): Promise<void> {
  const shared = await run(async (tx) => {
    const probe = await tx.query<{ available: boolean }>(
      "SELECT pg_catalog.to_regprocedure('public.take_rate_limit(text, integer, integer)') IS NOT NULL AS available",
      [],
    );
    if (probe.rows[0]?.available !== true) return null;
    const { rows } = await tx.query<{ allowed: boolean }>(
      'SELECT public.take_rate_limit($1, $2, $3) AS allowed',
      [IMPORT_RATE.bucket, IMPORT_RATE.limit, IMPORT_RATE.windowSeconds],
    );
    return rows[0]?.allowed === true;
  });
  const allowed = shared ?? importLimiter.take(userId);
  if (!allowed) throw new RateLimitedError();
}

// --- Reading and validating the file ------------------------------------------------------------------

interface ValidContact {
  hrName: string; company: string; phone: string; email: string | null; interviewMode: string | null;
  hrCount: number; transport: string; internship: boolean; address: string | null;
}
interface ParsedRow {
  line: number;
  status: RowStatus;
  errors: z.output<typeof RowError>[];
  duplicateOfRow: number | null;
  contact: ValidContact | null;
}
interface ParsedFile {
  mapped: { column: ImportColumn; header: string }[];
  ignored: string[];
  rows: ParsedRow[];
}

const ENUM_VALUES = {
  interview_mode: ['Online', 'Offline'],
  transport: ['None', 'Own', 'Required'],
} as const;
const YES = new Set(['yes', 'y', 'true', '1']);
const NO = new Set(['no', 'n', 'false', '0']);

function validateRow(get: (c: ImportColumn) => string): { contact: ValidContact | null; errors: ParsedRow['errors'] } {
  const errors: ParsedRow['errors'] = [];
  const err = (field: ImportColumn, code: string, message: string): null => {
    errors.push({ field, code, message });
    return null;
  };
  const text = (field: ImportColumn, schema: z.ZodType<string>, required: boolean): string | null => {
    const raw = get(field).trim();
    if (raw === '') return required ? err(field, 'required', `${LABEL[field]} is required`) : null;
    // Stage 7 (F-13): PostgreSQL text cannot hold a NUL character; the row is invalid, not the file.
    if (raw.includes('\u0000')) return err(field, 'invalid_character', `${LABEL[field]} contains a character that is not allowed`);
    const r = schema.safeParse(raw);
    return r.success ? r.data : err(field, 'too_long', `${LABEL[field]} is too long`);
  };
  const hrName = text('hr_name', FIELD.hrName, true);
  const company = text('company', FIELD.company, true);

  let phone: string | null = null;
  const rawPhone = get('phone').trim();
  if (rawPhone === '') err('phone', 'required', 'Phone is required');
  else {
    const p = normalizeIndianPhone(rawPhone);
    if (p.ok) phone = p.value;
    else err('phone', 'invalid_phone', PHONE_MESSAGES[p.reason]);
  }

  let email: string | null = null;
  const rawEmail = get('email').trim();
  if (rawEmail !== '') {
    const r = FIELD.email.safeParse(rawEmail);
    if (r.success) email = r.data;
    else err('email', 'invalid_email', 'Email is not a valid address');
  }

  const choose = (field: 'interview_mode' | 'transport'): string | null => {
    const raw = get(field).trim();
    if (raw === '') return null;
    const found = ENUM_VALUES[field].find((v) => v.toLowerCase() === raw.toLowerCase());
    return found ?? err(field, 'invalid_choice', `${LABEL[field]} must be one of: ${ENUM_VALUES[field].join(', ')}`);
  };
  const interviewMode = choose('interview_mode');
  const transport = choose('transport') ?? 'None';

  let hrCount = 1;
  const rawCount = get('hr_count').trim();
  if (rawCount !== '') {
    const n = /^\d{1,6}$/.test(rawCount) ? Number(rawCount) : Number.NaN;
    if (FIELD.hrCount.safeParse(n).success) hrCount = n;
    else err('hr_count', 'invalid_number', 'HR count must be a whole number from 1 to 10000');
  }

  let internship = false;
  const rawIntern = get('internship').trim().toLowerCase();
  if (rawIntern !== '') {
    if (YES.has(rawIntern)) internship = true;
    else if (!NO.has(rawIntern)) err('internship', 'invalid_choice', 'Internship must be Yes or No');
  }

  const address = text('address', FIELD.address.unwrap() as z.ZodType<string>, false);

  if (errors.length > 0 || hrName === null || company === null || phone === null) return { contact: null, errors };
  return { contact: { hrName, company, phone, email, interviewMode, hrCount, transport, internship, address }, errors };
}

/**
 * QA-01 (Phase 2): text that was decoded with the wrong character set. U+FFFD is what a decoder
 * writes in place of bytes it could not read (an Excel "CSV (Comma delimited)" file read as UTF-8
 * turns "René" into "Ren�"); U+0080-U+009F are C1 control characters, which appear when Windows
 * text is read as ISO-8859-1. Neither occurs in a real name, company or address, and importing them
 * would store mangled text for good, so the whole file is refused and nothing is imported.
 */
const MISDECODED = /[�\u0080-\u009F]/;

export const ENCODING_MESSAGE =
  'Some characters in this file could not be read (the file is not UTF-8, or was damaged by a conversion). ' +
  'In Excel, save it as "CSV UTF-8 (Comma delimited)" and upload it again.';

/** The line (1 = header) of the first mis-decoded character, or null when the text is clean. */
export function findMisdecodedLine(csv: string): number | null {
  const at = csv.search(MISDECODED);
  if (at < 0) return null;
  let line = 1;
  for (let i = 0; i < at; i++) if (csv.charCodeAt(i) === 10) line++;
  return line;
}

/** Reads, maps, validates and de-duplicates the file. File-level problems are a 422 for the whole file. */
export function parseImportFile(csv: string): ParsedFile {
  const badLine = findMisdecodedLine(csv);
  if (badLine !== null) throw new UnprocessableError('invalid_encoding', `${ENCODING_MESSAGE} First problem on line ${badLine}.`);
  let parsed: { records: string[][]; lines: number[] };
  try {
    parsed = parseCsv(csv, { maxRecords: MAX_IMPORT_ROWS, maxFields: 60, maxFieldLength: 5000 });
  } catch (e) {
    if (e instanceof CsvError) throw new UnprocessableError(e.code, e.message);
    throw e;
  }
  const [header, ...records] = parsed.records;
  if (header === undefined) throw new UnprocessableError('empty_file', 'The file is empty');
  if (records.length === 0) throw new UnprocessableError('no_rows', 'The file has a header but no rows');

  const index = new Map<ImportColumn, number>();
  const mapped: ParsedFile['mapped'] = [];
  const ignored: string[] = [];
  header.forEach((h, i) => {
    const column = ALIASES[normaliseHeader(h)];
    if (column === undefined) {
      if (h.trim() !== '') ignored.push(h.trim().slice(0, 100));
      return;
    }
    if (index.has(column)) throw new UnprocessableError('duplicate_column', `More than one column is ${LABEL[column]}; keep one`);
    index.set(column, i);
    mapped.push({ column, header: h.trim().slice(0, 100) });
  });
  const missing = REQUIRED.filter((c) => !index.has(c));
  if (missing.length > 0) {
    throw new UnprocessableError('missing_columns', `The file needs these columns: ${missing.map((c) => c).join(', ')} (see the template)`);
  }

  const seenPhone = new Map<string, number>();
  const seenEmail = new Map<string, number>();
  const rows = records.map((record, k): ParsedRow => {
    const line = parsed.lines[k + 1]!;
    const get = (c: ImportColumn): string => {
      const i = index.get(c);
      return i === undefined ? '' : record[i] ?? '';
    };
    const { contact, errors } = validateRow(get);
    if (contact === null) return { line, status: 'invalid', errors, duplicateOfRow: null, contact: null };
    // Q-24: the first valid row with a phone or email wins.
    const first = seenPhone.get(contact.phone) ?? (contact.email === null ? undefined : seenEmail.get(contact.email));
    if (first !== undefined) return { line, status: 'duplicate_in_file', errors: [], duplicateOfRow: first, contact };
    seenPhone.set(contact.phone, line);
    if (contact.email !== null) seenEmail.set(contact.email, line);
    return { line, status: 'new', errors: [], duplicateOfRow: null, contact };
  });
  return { mapped, ignored, rows };
}

/**
 * Stage 6 (F-08, migration 0010): what an import key is bound to. SHA-256 (hex) over the recipient
 * and the exact CSV text, computed by the server from the text it received.
 */
export function importFingerprint(ownerId: string, csv: string): string {
  return createHash('sha256').update('hrdb-import-v1\n').update(ownerId.toLowerCase()).update('\n').update(csv, 'utf8').digest('hex');
}

function tokenOf(ownerId: string, file: ParsedFile): string {
  const h = createHash('sha256');
  h.update(JSON.stringify({
    owner: ownerId,
    rows: file.rows.map((r) => [r.line, r.status, r.duplicateOfRow, r.contact === null ? null : Object.values(r.contact)]),
  }));
  return h.digest('hex');
}

// --- Database work -------------------------------------------------------------------------------------

async function recipient(tx: TxClient, actor: Actor, forMemberId: string | undefined): Promise<string> {
  if (forMemberId === undefined && actor.role !== 'member') {
    throw new UnprocessableError('recipient_required', 'Choose the member whose contacts these will be');
  }
  const id = (forMemberId ?? actor.userId).toLowerCase();
  assertImportRecipient(actor, await findVisibleUser(tx, id));
  return id;
}

/** Inserts the 'new' rows as the caller; rows the unique indexes refuse become already_in_hrdb. */
async function insertRows(tx: TxClient, ownerId: string, file: ParsedFile): Promise<void> {
  const pending = file.rows.filter((r) => r.status === 'new');
  if (pending.length === 0) return;
  const cols = (f: (c: ValidContact) => unknown) => pending.map((r) => f(r.contact!));
  const { rows } = await tx.query<{ phone: string }>(
    `INSERT INTO public.contacts AS c (owner_id, hr_name, company, phone, email, interview_mode, hr_count, transport, internship, address)
     SELECT $1::uuid, r.hr_name, r.company, r.phone, r.email, r.interview_mode, r.hr_count, r.transport, r.internship, r.address
       FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::int[], $8::text[], $9::bool[], $10::text[])
            AS r(hr_name, company, phone, email, interview_mode, hr_count, transport, internship, address)
     ON CONFLICT DO NOTHING
     RETURNING c.phone::text AS phone`,
    [
      ownerId, cols((c) => c.hrName), cols((c) => c.company), cols((c) => c.phone), cols((c) => c.email),
      cols((c) => c.interviewMode), cols((c) => c.hrCount), cols((c) => c.transport), cols((c) => c.internship), cols((c) => c.address),
    ],
  );
  const inserted = new Set(rows.map((r) => r.phone));
  for (const r of pending) if (!inserted.has(r.contact!.phone)) r.status = 'already_in_hrdb';
}

function totalsOf(file: ParsedFile) {
  const count = (s: RowStatus) => file.rows.filter((r) => r.status === s).length;
  return { rows: file.rows.length, new: count('new'), invalid: count('invalid'), duplicateInFile: count('duplicate_in_file'), alreadyInHrdb: count('already_in_hrdb') };
}

function outcomes(file: ParsedFile): Outcome[] {
  return file.rows.map((r) => ({
    row: r.line,
    status: r.status,
    errors: r.errors,
    duplicateOfRow: r.duplicateOfRow,
    hrName: r.contact?.hrName ?? null,
    company: r.contact?.company ?? null,
    phone: r.contact?.phone ?? null,
  }));
}

/** Run inside a transaction that is ROLLED BACK (withActor(..., { rollback: true })). */
export async function previewImport(tx: TxClient, actor: Actor, input: ImportPreviewInput): Promise<ImportPreview> {
  const ownerId = await recipient(tx, actor, input.forMemberId);
  const file = parseImportFile(input.csv);
  const token = tokenOf(ownerId, file); // before the database classifies rows: the commit recomputes it the same way
  await insertRows(tx, ownerId, file);
  return {
    forMemberId: ownerId,
    columns: { mapped: file.mapped, ignored: file.ignored },
    totals: totalsOf(file),
    rows: outcomes(file),
    token,
  };
}

export async function commitImport(tx: TxClient, actor: Actor, input: ImportCommitInput): Promise<ImportCommitResult> {
  const ownerId = await recipient(tx, actor, input.forMemberId);
  // Q-47: one import commit at a time, so the duplicate classification of each is exact.
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('hrdb:upload_commit'))", []);
  const importKey = input.importKey.toLowerCase();
  // Stage 6 (F-08): the key is bound to what it imported. The server computes the fingerprint from
  // the CSV text it received (never trusting a client-supplied hash); a retry is a replay only if
  // the same person sends the same file for the same recipient.
  const fingerprint = importFingerprint(ownerId, input.csv);
  const previous = await tx.query<{
    id: string; rows_total: number; rows_added: number; rows_skipped: number; import_fingerprint: string | null; uploaded_by: string;
  }>(
    `SELECT x.id::text AS id, x.rows_total, x.rows_added, x.rows_skipped, x.import_fingerprint, x.uploaded_by::text AS uploaded_by
       FROM public.uploads x WHERE x.import_key = $1`,
    [importKey],
  );
  const done = previous.rows[0];
  if (done !== undefined) {
    if (done.import_fingerprint !== fingerprint || done.uploaded_by !== actor.userId) {
      throw new ConflictError('import_key_conflict',
        'This import key was already used for a different file; nothing was imported. Start the import again.');
    }
    return { replayed: true, uploadId: done.id, rowsTotal: done.rows_total, rowsAdded: done.rows_added, rowsSkipped: done.rows_skipped, totals: null, rows: [] };
  }
  const file = parseImportFile(input.csv);
  if (tokenOf(ownerId, file) !== input.token) {
    throw new ConflictError('import_changed', 'The file or the recipient changed since the preview; preview it again');
  }
  await insertRows(tx, ownerId, file);
  const totals = totalsOf(file);
  // A key another user already used is invisible here; the unique index refuses it (409 import_key_used).
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO public.uploads AS x (file_name, for_member_id, rows_total, rows_added, rows_skipped, import_key, import_fingerprint)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING x.id::text AS id`,
    [input.fileName, ownerId, totals.rows, totals.new, totals.rows - totals.new, importKey, fingerprint],
  );
  const uploadId = rows[0]!.id;
  await recordAuditEvent(tx, { action: 'contacts.imported', entityType: 'upload' }, uploadId, {
    for_member_id: ownerId,
    rows_total: totals.rows,
    rows_added: totals.new,
    invalid: totals.invalid,
    duplicate_in_file: totals.duplicateInFile,
    already_in_hrdb: totals.alreadyInHrdb,
  });
  return {
    replayed: false, uploadId, rowsTotal: totals.rows, rowsAdded: totals.new, rowsSkipped: totals.rows - totals.new,
    totals, rows: outcomes(file),
  };
}

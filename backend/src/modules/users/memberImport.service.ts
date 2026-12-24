import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Actor, Role } from '../../authz/actor.js';
import { assertCan } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { CsvError, parseCsv, writeCsv } from '../../lib/csv.js';
import { ConflictError, UnprocessableError } from '../../lib/httpErrors.js';
import {
  ENCODING_MESSAGE, FILE_NAME, findMisdecodedLine, MAX_IMPORT_CHARS, MAX_IMPORT_ROWS, normaliseHeader,
} from '../contacts/import.service.js';
import { assertEdTeamConsistency } from '../teams/teams.service.js';
import { EMAIL } from './users.service.js';

/**
 * Bulk member import (admins only): a CSV of names and SVCE emails becomes new, active MEMBERS of one
 * team that the admin chooses.
 *
 * It differs from the contact import (import.service.ts) in one deliberate way: it is ALL OR NOTHING.
 * A contact file may be partly imported (Q-25); a team roster may not. One row with a problem blocks
 * the whole file, so what is in HRDB is always exactly a file somebody saw without errors.
 *
 *  - Preview runs in a READ ONLY transaction: PostgreSQL itself refuses any write in it.
 *  - Commit repeats every check in its own transaction, after locking the team's row (the lock
 *    enforce_team_membership_rules() takes too), so the free places cannot change under it. It then
 *    adds the rows with one INSERT. Any refusal rolls back every row and its audit events.
 *  - It only ever INSERTs. There is no UPDATE and no ON CONFLICT, so an existing admin, ED or member
 *    cannot be changed by it: an email that is already in HRDB is an error on its row.
 *  - The role is the literal 'member' in the SQL, never a value from the file. A role column that
 *    says anything else is an error, not something silently ignored.
 *  - The database enforces the same rules again: admins only and SVCE emails (RLS), one account per
 *    email (users_email_unique), at most 14 active members (trigger). trg_users_audit writes one
 *    user.created event per member, stamped with the signed-in admin.
 *
 * Safe retries: no import key is needed. If the response to a commit is lost and it is sent again,
 * every email is already in HRDB, so the second attempt is refused and adds nobody.
 *
 * No personal data is stored besides the users themselves: the file is not kept, and an error names
 * the row, the column and the rule. (Preview rows do echo names and emails: only admins can call this,
 * and they can already read every user.)
 */

/** Enforced by the database (enforce_team_membership_rules); checked here first to explain it. */
export const TEAM_CAPACITY = 14;

export const MEMBER_IMPORT_COLUMNS = ['name', 'email', 'team', 'role'] as const;
export type MemberImportColumn = (typeof MEMBER_IMPORT_COLUMNS)[number];
const REQUIRED: readonly MemberImportColumn[] = ['name', 'email'];

const ALIASES: Readonly<Record<string, MemberImportColumn>> = {
  name: 'name', full_name: 'name', member_name: 'name', student_name: 'name', member: 'name',
  email: 'email', mail: 'email', e_mail: 'email', email_id: 'email', mail_id: 'email', email_address: 'email',
  svce_email: 'email', svce_mail: 'email', svce_email_id: 'email', svce_mail_id: 'email',
  college_email: 'email', college_mail: 'email', college_email_id: 'email', college_mail_id: 'email',
  team: 'team', team_name: 'team',
  role: 'role',
};
const LABEL: Readonly<Record<MemberImportColumn, string>> = { name: 'Name', email: 'Email', team: 'Team', role: 'Role' };

/** The template: the required column names only, so nothing invented is ever imported. */
export function memberImportTemplate(): string {
  return writeCsv(REQUIRED, []);
}

// --- Bodies and responses ---------------------------------------------------------------------------

export const MemberImportPreviewBody = z.strictObject({
  teamId: z.uuid().describe('The team every row joins.'),
  csv: z.string().min(1).max(MAX_IMPORT_CHARS).describe('The file\'s text (UTF-8).'),
  fileName: FILE_NAME,
});
export type MemberImportPreviewInput = z.output<typeof MemberImportPreviewBody>;

export const MemberImportCommitBody = MemberImportPreviewBody.extend({
  token: z.string().regex(/^[0-9a-f]{64}$/).describe('The `token` from the preview of exactly this file and team.'),
});
export type MemberImportCommitInput = z.output<typeof MemberImportCommitBody>;

const RowIssue = z.object({ field: z.enum(MEMBER_IMPORT_COLUMNS).nullable(), code: z.string(), message: z.string() });
type Issue = z.output<typeof RowIssue>;

const TeamSummary = z.object({
  id: z.guid(),
  name: z.string(),
  activeMembers: z.number().int().min(0),
  capacity: z.number().int(),
});
export const MemberImportPreviewResponse = z.object({
  team: TeamSummary.describe('As it is now, before the import.'),
  columns: z.object({
    mapped: z.array(z.object({ column: z.enum(MEMBER_IMPORT_COLUMNS), header: z.string() })),
    ignored: z.array(z.string()),
  }),
  totals: z.object({
    rows: z.number().int().min(0),
    ready: z.number().int().min(0),
    withErrors: z.number().int().min(0),
    withWarnings: z.number().int().min(0),
  }),
  fileErrors: z.array(z.object({ code: z.string(), message: z.string() })).describe('Problems with the file as a whole, e.g. more people than the team has room for.'),
  rows: z.array(z.object({
    row: z.number().int().min(1).describe('The line in the file where the row starts (the header is line 1).'),
    name: z.string().nullable().describe('As it will be stored; null when invalid.'),
    email: z.string().nullable().describe('As it will be stored; null when invalid.'),
    errors: z.array(RowIssue).describe('Any error blocks the whole file.'),
    warnings: z.array(RowIssue).describe('Worth checking; does not block.'),
  })),
  canImport: z.boolean().describe('true only when no row and nothing about the file has an error.'),
  token: z.string(),
});
export const MemberImportCommitResponse = z.object({
  team: TeamSummary.describe('After the import.'),
  added: z.number().int().min(1),
  members: z.array(z.object({ id: z.guid(), name: z.string(), email: z.string() })),
});
export type MemberImportPreview = z.output<typeof MemberImportPreviewResponse>;
export type MemberImportResult = z.output<typeof MemberImportCommitResponse>;

// --- Reading and validating the file -----------------------------------------------------------------

export interface MemberRow {
  line: number;
  name: string | null;
  email: string | null;
  /** The team named in the file, as typed; null when there is no such column or the cell is blank. */
  team: string | null;
  errors: Issue[];
  warnings: Issue[];
}
export interface MemberFile {
  mapped: { column: MemberImportColumn; header: string }[];
  ignored: string[];
  rows: MemberRow[];
}

/**
 * Control characters, and invisible or direction-changing ones that make two different names look the
 * same. U+200C and U+200D (joiners) are allowed: Tamil and Hindi spelling uses them.
 */
const HIDDEN = /[\p{Cc}\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/u;
const FORMULA_START = /^[=+\-@]/;
/** The usual SVCE student address, e.g. 2024cs0001@svce.ac.in. Anything else is only a warning. */
const USUAL_EMAIL = /^20\d{2}[a-z]{2}\d{4}@svce\.ac\.in$/;

const collapse = (s: string): string => s.normalize('NFC').replace(/\s+/g, ' ').trim();
/** Names and team names compare without capitals or extra spaces (as team names do, QA-02). */
const nameKey = (s: string): string => collapse(s).toLowerCase();

function readName(raw: string, errors: Issue[]): string | null {
  const err = (code: string, message: string): null => {
    errors.push({ field: 'name', code, message });
    return null;
  };
  const name = collapse(raw);
  if (name === '') return err('required', 'Name is required');
  if (HIDDEN.test(name)) return err('invalid_character', 'Name contains a hidden character that is not allowed; type it again');
  if (name.includes('@')) return err('invalid_name', 'Name looks like an email address; check that the columns are not swapped');
  if (FORMULA_START.test(name) || !/\p{L}/u.test(name)) return err('invalid_name', 'Name is not a person\'s name');
  if (name.length > 150) return err('too_long', 'Name is longer than 150 characters');
  return name;
}

function readEmail(raw: string, errors: Issue[]): string | null {
  const err = (code: string, message: string): null => {
    errors.push({ field: 'email', code, message });
    return null;
  };
  if (raw.trim() === '') return err('required', 'Email is required');
  if (HIDDEN.test(raw.trim())) return err('invalid_character', 'Email contains a hidden character that is not allowed; type it again');
  const parsed = EMAIL.safeParse(raw);
  if (parsed.success) return parsed.data;
  // Said separately because it is the likeliest mistake: a real address, but a personal one.
  return z.email().safeParse(raw.trim()).success
    ? err('not_svce_email', 'Email must be an @svce.ac.in address')
    : err('invalid_email', 'Email is not a valid address');
}

/** Reads, maps and validates the file on its own (no database). File-level problems are a 422. */
export function parseMemberFile(csv: string): MemberFile {
  const badLine = findMisdecodedLine(csv);
  if (badLine !== null) throw new UnprocessableError('invalid_encoding', `${ENCODING_MESSAGE} First problem on line ${badLine}.`);
  let parsed: { records: string[][]; lines: number[] };
  try {
    parsed = parseCsv(csv, { maxRecords: MAX_IMPORT_ROWS, maxFields: 60, maxFieldLength: 5000 });
  } catch (e) {
    if (e instanceof CsvError) throw new UnprocessableError(e.code, e.message);
    throw e;
  }
  const [header, ...allRecords] = parsed.records;
  if (header === undefined) throw new UnprocessableError('empty_file', 'The file is empty');

  const index = new Map<MemberImportColumn, number>();
  const mapped: MemberFile['mapped'] = [];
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
    throw new UnprocessableError('missing_columns', `The file needs these columns: ${missing.join(', ')} (see the template)`);
  }

  // Excel often saves formatted but empty rows as ",,,": no person is on such a line.
  const records = allRecords
    .map((cells, k) => ({ cells, line: parsed.lines[k + 1]! }))
    .filter(({ cells }) => cells.some((c) => c.trim() !== ''));
  if (records.length === 0) throw new UnprocessableError('no_rows', 'The file has a header but no rows');

  const firstEmail = new Map<string, number>();
  const firstName = new Map<string, number>();
  const rows = records.map(({ cells, line }): MemberRow => {
    const get = (c: MemberImportColumn): string => {
      const i = index.get(c);
      return i === undefined ? '' : cells[i] ?? '';
    };
    const errors: Issue[] = [];
    const warnings: Issue[] = [];
    // More cells than the header: usually an unquoted comma in a name, which shifts every later column.
    if (cells.slice(header.length).some((c) => c.trim() !== '')) {
      errors.push({ field: null, code: 'extra_cells', message: 'The row has more values than the header has columns; put quotes around a name that contains a comma' });
    }
    const name = readName(get('name'), errors);
    const email = readEmail(get('email'), errors);
    const role = get('role').trim();
    if (role !== '' && role.toLowerCase() !== 'member') {
      errors.push({ field: 'role', code: 'role_not_allowed', message: 'This import adds members only; EDs and admins are never created here' });
    }
    if (email !== null) {
      const first = firstEmail.get(email);
      if (first !== undefined) errors.push({ field: 'email', code: 'duplicate_in_file', message: `The same email is on line ${first}` });
      else firstEmail.set(email, line);
      if (!USUAL_EMAIL.test(email)) {
        warnings.push({ field: 'email', code: 'unusual_email', message: 'Not in the usual form (like 2024cs0001@svce.ac.in); check it' });
      }
    }
    if (name !== null) {
      const first = firstName.get(nameKey(name));
      if (first !== undefined) warnings.push({ field: 'name', code: 'repeated_name', message: `The same name is on line ${first}; check that they are two people` });
      else firstName.set(nameKey(name), line);
    }
    return { line, name, email, team: collapse(get('team')) || null, errors, warnings };
  });
  return { mapped, ignored, rows };
}

/** What a commit is bound to: the team, and each row as it will be stored. */
function tokenOf(teamId: string, file: MemberFile): string {
  return createHash('sha256')
    .update('hrdb-member-import-v1\n')
    .update(JSON.stringify({ team: teamId, rows: file.rows.map((r) => [r.line, r.name, r.email, r.team]) }))
    .digest('hex');
}

// --- Checks against HRDB ------------------------------------------------------------------------------

type Team = z.output<typeof TeamSummary>;

async function loadTeam(tx: TxClient, teamId: string, lock: boolean): Promise<Team> {
  const found = await tx.query<{ id: string; name: string }>(
    `SELECT t.id::text AS id, t.name FROM public.teams t WHERE t.id = $1${lock ? ' FOR UPDATE' : ''}`,
    [teamId],
  );
  const team = found.rows[0];
  if (team === undefined) throw new UnprocessableError('invalid_team', 'Choose an existing team');
  // A separate statement, so after waiting for the lock it sees what the other transaction committed.
  const counted = await tx.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM public.users u WHERE u.team_id = $1 AND u.role = 'member' AND u.is_active",
    [teamId],
  );
  return { ...team, activeMembers: counted.rows[0]!.n, capacity: TEAM_CAPACITY };
}

const ROLE_NAME: Readonly<Record<Role, string>> = { member: 'a member', ed: 'an ED', admin: 'an admin' };

/** Adds the errors and warnings that depend on what is in HRDB now. Returns the file-level ones. */
async function checkAgainstDatabase(tx: TxClient, team: Team, file: MemberFile): Promise<{ code: string; message: string }[]> {
  // An admin reads every user (RLS), so nobody is missed.
  const { rows: existing } = await tx.query<{ email: string; name_key: string | null; role: Role; is_active: boolean; team_id: string | null; team_name: string | null }>(
    `SELECT lower(btrim(u.email)) AS email, lower(btrim(regexp_replace(u.name, '\\s+', ' ', 'g'))) AS name_key,
            u.role::text AS role, u.is_active, u.team_id::text AS team_id, t.name AS team_name
       FROM public.users u LEFT JOIN public.teams t ON t.id = u.team_id
      WHERE lower(btrim(u.email)) = ANY($1::text[])
         OR lower(btrim(regexp_replace(u.name, '\\s+', ' ', 'g'))) = ANY($2::text[])`,
    [
      file.rows.flatMap((r) => (r.email === null ? [] : [r.email])),
      file.rows.flatMap((r) => (r.name === null ? [] : [nameKey(r.name)])),
    ],
  );
  const byEmail = new Map(existing.map((u) => [u.email, u]));
  const names = new Set(existing.map((u) => u.name_key));

  for (const r of file.rows) {
    if (r.team !== null && nameKey(r.team) !== nameKey(team.name)) {
      r.errors.push({ field: 'team', code: 'team_mismatch', message: `This row is for another team; you are importing into ${team.name}` });
    }
    const user = r.email === null ? undefined : byEmail.get(r.email);
    if (user !== undefined) {
      const where = user.team_id === team.id ? ' of this team' : user.team_name === null ? '' : ` of ${user.team_name}`;
      r.errors.push({
        field: 'email', code: 'already_in_hrdb',
        message: `Already in HRDB as ${ROLE_NAME[user.role]}${where}${user.is_active ? '' : ' (deactivated)'}; the import never changes existing people`,
      });
    } else if (r.name !== null && names.has(nameKey(r.name))) {
      r.warnings.push({ field: 'name', code: 'name_in_hrdb', message: 'Someone with this name is already in HRDB under another email; check that they are two people' });
    }
  }

  const free = Math.max(0, team.capacity - team.activeMembers);
  if (file.rows.length <= free) return [];
  return [{
    code: 'team_full',
    message: `${team.name} has ${team.activeMembers} of ${team.capacity} members, so it has room for ${free}; the file has ${file.rows.length}`,
  }];
}

// --- Preview and commit ---------------------------------------------------------------------------------

/** Run it in a READ ONLY transaction. */
export async function previewMemberImport(tx: TxClient, actor: Actor, input: MemberImportPreviewInput): Promise<MemberImportPreview> {
  assertCan(actor, 'user.manage');
  const team = await loadTeam(tx, input.teamId.toLowerCase(), false);
  const file = parseMemberFile(input.csv);
  const token = tokenOf(team.id, file);
  const fileErrors = await checkAgainstDatabase(tx, team, file);
  const withErrors = file.rows.filter((r) => r.errors.length > 0).length;
  return {
    team,
    columns: { mapped: file.mapped, ignored: file.ignored },
    totals: {
      rows: file.rows.length,
      ready: file.rows.length - withErrors,
      withErrors,
      withWarnings: file.rows.filter((r) => r.warnings.length > 0).length,
    },
    fileErrors,
    rows: file.rows.map((r) => ({ row: r.line, name: r.name, email: r.email, errors: r.errors, warnings: r.warnings })),
    canImport: withErrors === 0 && fileErrors.length === 0,
    token,
  };
}

export async function commitMemberImport(tx: TxClient, actor: Actor, input: MemberImportCommitInput): Promise<MemberImportResult> {
  assertCan(actor, 'user.manage');
  const file = parseMemberFile(input.csv);
  const teamId = input.teamId.toLowerCase();
  if (tokenOf(teamId, file) !== input.token) {
    throw new ConflictError('import_changed', 'The file or the team changed since the preview; nobody was added. Preview it again');
  }
  const team = await loadTeam(tx, teamId, true);
  const fileErrors = await checkAgainstDatabase(tx, team, file);
  if (fileErrors.length > 0 || file.rows.some((r) => r.errors.length > 0)) {
    throw new ConflictError('import_has_errors', 'The file has errors, or HRDB changed since the preview; nobody was added. Preview it again to see why');
  }

  const { rows } = await tx.query<{ id: string; name: string; email: string; role: Role; team_id: string | null; is_active: boolean }>(
    `INSERT INTO public.users AS u (name, email, role, team_id, is_active)
     SELECT r.name, r.email, 'member'::public.user_role, $1::uuid, true
       FROM unnest($2::text[], $3::text[]) AS r(name, email)
     RETURNING u.id::text AS id, u.name, u.email, u.role::text AS role, u.team_id::text AS team_id, u.is_active`,
    [team.id, file.rows.map((r) => r.name), file.rows.map((r) => r.email)],
  );
  // Checked before COMMIT: exactly these rows, all plain members of this team, and its ED untouched.
  if (rows.length !== file.rows.length || rows.some((u) => u.role !== 'member' || u.team_id !== team.id || !u.is_active)) {
    throw new Error('member import: the stored rows are not what was asked for');
  }
  await assertEdTeamConsistency(tx, { teamIds: [team.id], userIds: rows.map((u) => u.id) });
  return {
    team: { ...team, activeMembers: team.activeMembers + rows.length },
    added: rows.length,
    members: rows.map((u) => ({ id: u.id, name: u.name, email: u.email })),
  };
}

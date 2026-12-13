import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Actor } from '../../authz/actor.js';
import { assertCan } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { writeCsv, type CsvCell } from '../../lib/csv.js';
import { ForbiddenError, NotFoundError, UnprocessableError } from '../../lib/httpErrors.js';
import { TODAY_IST } from '../../lib/istDate.js';
import { recordAuditEvent } from '../audit/audit.service.js';

/**
 * Stage 4, feature 4: CSV export of contacts (R14, Q-35).
 *
 * Scope: an ED exports their own team's contacts (scope 'team'; no other team, no 'all'); an admin
 * exports all contacts or one team's. Members cannot export (they can only read their own contacts
 * on screen). The rows are read AS THE CALLER, so RLS applies on top of the scope check, and
 * deleted contacts are never exported.
 *
 * Fields by role: both get every contact field and the owner's name; only an admin also gets the
 * owner's team and email (an ED's export is one team, their own). Ids, creator ids and version
 * numbers are not exported.
 *
 * The file: UTF-8 with a byte-order mark, RFC 4180 quoting, CRLF line ends, formula cells
 * neutralised (lib/csv.ts), dates in Asia/Kolkata. Each export writes one audit event with the
 * scope, team and row count, never the data (Q-35, Q-53: reads are not logged, exports are).
 */

export const MAX_EXPORT_ROWS = 50_000;

export const ExportBody = z
  .strictObject({
    scope: z.enum(['team', 'all']).describe("'team': one team's contacts (an ED: their own team); 'all': every contact (admin)."),
    teamId: z.uuid().optional().describe('Admin, scope team: which team. An ED may omit it or name their own team.'),
  })
  .refine((v) => v.scope === 'team' || v.teamId === undefined, { error: "teamId goes with scope 'team'", path: ['teamId'] });
export type ExportInput = z.output<typeof ExportBody>;

const BASE_HEADER = [
  'Company', 'HR name', 'Phone', 'Email', 'Status', 'Follow-up date', 'Interview mode', 'HR count',
  'Transport', 'Internship', 'Address', 'Notes', 'Owner',
] as const;
const ADMIN_HEADER = ['Owner email', 'Team'] as const;
const TAIL_HEADER = ['Created (IST)', 'Updated (IST)'] as const;

interface ExportRow {
  company: string; hr_name: string; phone: string; email: string | null; status: string; follow_up_date: string | null;
  interview_mode: string | null; hr_count: number; transport: string | null; internship: boolean; address: string | null;
  notes: string | null; owner_name: string | null; owner_email: string | null; team_name: string | null;
  created_ist: string; updated_ist: string;
}

export interface ContactExport {
  fileName: string;
  csv: string;
  rowCount: number;
}

export async function exportContacts(tx: TxClient, actor: Actor, input: ExportInput): Promise<ContactExport> {
  assertCan(actor, 'contact.export');
  let teamId: string | null = null;
  let teamLabel = 'all';
  if (actor.role === 'ed') {
    if (input.scope !== 'team' || actor.teamId === null) throw new ForbiddenError('export_scope', 'EDs can export only their own team');
    if (input.teamId !== undefined && input.teamId.toLowerCase() !== actor.teamId) {
      throw new ForbiddenError('export_scope', 'EDs can export only their own team');
    }
    teamId = actor.teamId;
  } else if (input.scope === 'team') {
    if (input.teamId === undefined) throw new UnprocessableError('team_required', 'Choose the team to export');
    teamId = input.teamId.toLowerCase();
  }
  if (teamId !== null) {
    const team = await tx.query<{ name: string }>('SELECT t.name FROM public.teams t WHERE t.id = $1', [teamId]);
    if (team.rows[0] === undefined) throw new NotFoundError('not_found', 'Team not found');
    teamLabel = team.rows[0].name;
  }

  const { rows } = await tx.query<ExportRow>(
    `SELECT c.company, c.hr_name, c.phone, c.email, c.status::text AS status, c.follow_up_date::text AS follow_up_date,
            c.interview_mode, c.hr_count, c.transport, c.internship, c.address, c.notes,
            o.name AS owner_name, o.email AS owner_email, t.name AS team_name,
            to_char(c.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS created_ist,
            to_char(c.updated_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') AS updated_ist
       FROM public.contacts c
       LEFT JOIN public.users o ON o.id = c.owner_id
       LEFT JOIN public.teams t ON t.id = o.team_id
      WHERE ($1::uuid IS NULL OR o.team_id = $1::uuid)
      ORDER BY t.name NULLS LAST, coalesce(o.name, o.email), c.company, c.hr_name, c.id
      LIMIT $2`,
    [teamId, MAX_EXPORT_ROWS + 1],
  );
  if (rows.length > MAX_EXPORT_ROWS) {
    throw new UnprocessableError('export_too_large', `An export holds at most ${MAX_EXPORT_ROWS} contacts; export one team at a time`);
  }

  const admin = actor.role === 'admin';
  const header = [...BASE_HEADER, ...(admin ? ADMIN_HEADER : []), ...TAIL_HEADER];
  const cells = rows.map((r): CsvCell[] => [
    r.company, r.hr_name, r.phone, r.email, r.status, r.follow_up_date, r.interview_mode, r.hr_count,
    r.transport, r.internship ? 'Yes' : 'No', r.address, r.notes, r.owner_name ?? r.owner_email,
    ...(admin ? [r.owner_email, r.team_name] : []),
    r.created_ist, r.updated_ist,
  ]);
  const exportId = randomUUID();
  await recordAuditEvent(tx, { action: 'contacts.exported', entityType: 'export' }, exportId, {
    scope: teamId === null ? 'all' : 'team',
    team_id: teamId,
    row_count: rows.length,
    columns: header.length,
    owner_emails_included: admin,
  });
  const today = await tx.query<{ today: string }>(`SELECT (${TODAY_IST})::text AS today`, []);
  const slug = teamLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'team';
  return { fileName: `hrdb-contacts-${slug}-${today.rows[0]!.today}.csv`, csv: writeCsv(header, cells), rowCount: rows.length };
}

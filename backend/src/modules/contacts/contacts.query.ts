import { TODAY_IST } from '../../lib/istDate.js';
import { escapeLike } from '../../lib/listing.js';
import { normalizeIndianPhone } from '../../lib/phone.js';
import type { ContactListInput } from './contacts.schemas.js';

/**
 * SQL for the contact list (B5). Pure functions, so the allowlists and escaping are unit-tested.
 *
 * Safety rules:
 *  - every client value is a bind parameter ($n); the only text put into SQL is chosen from the
 *    fixed maps below by keys that Zod has already restricted to an allowlist;
 *  - search patterns escape LIKE's own wildcards, so "%" and "_" match themselves;
 *  - the visible rows are decided by RLS in the caller's transaction; filters only narrow them.
 *  - total and page are read by ONE statement, so they come from the same snapshot.
 */

/** Today's date in India (decision D5); shared with the dashboard. */
export { TODAY_IST };

/** Sort key -> SQL expression. Text sorts ignore case. */
const SORT_EXPRESSION: Readonly<Record<ContactListInput['sort'], string>> = {
  updatedAt: 'c.updated_at',
  createdAt: 'c.created_at',
  followUpDate: 'c.follow_up_date',
  hrName: 'lower(c.hr_name)',
  company: 'lower(c.company)',
  status: 'c.status',
};
const DIRECTION: Readonly<Record<ContactListInput['order'], string>> = { asc: 'ASC', desc: 'DESC' };

export { escapeLike };

/** The ORDER BY clause: the chosen key, blanks last, then the id as a unique tie-breaker. */
export function orderByClause(sort: ContactListInput['sort'], order: ContactListInput['order']): string {
  const expression = SORT_EXPRESSION[sort];
  const direction = DIRECTION[order];
  if (expression === undefined || direction === undefined) throw new Error('unsupported sort');
  return `${expression} ${direction} NULLS LAST, c.id ASC`;
}

/** Columns returned for a contact, with its owner and creator as the CALLER may see them (RLS). */
export const ENRICHED_COLUMNS = `
  c.id::text AS id, c.owner_id::text AS owner_id,
  (o.id IS NOT NULL) AS owner_visible, coalesce(o.name, o.email) AS owner_name,
  c.hr_name, c.company, c.phone, c.email, c.interview_mode, c.hr_count, c.transport, c.internship,
  c.address, c.status::text AS status, c.follow_up_date::text AS follow_up_date, c.notes,
  c.created_by::text AS created_by, (cb.id IS NOT NULL) AS creator_visible,
  cb.name AS creator_name, cb.email AS creator_email, cb.role::text AS creator_role,
  c.created_at, c.updated_at, c.version`;

/** Joins that read users THROUGH RLS: a user the caller may not see simply does not join. */
export const ENRICHED_JOINS = `
  LEFT JOIN public.users o ON o.id = c.owner_id
  LEFT JOIN public.users cb ON cb.id = c.created_by`;

export interface SqlQuery {
  text: string;
  values: unknown[];
}

export function buildContactListQuery(q: ContactListInput): SqlQuery {
  const values: unknown[] = [];
  const param = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const where: string[] = [];

  if (q.q !== undefined) {
    const like = param(`%${escapeLike(q.q)}%`);
    const any = [
      `c.hr_name ILIKE ${like} ESCAPE '\\'`,
      `c.company ILIKE ${like} ESCAPE '\\'`,
      `c.email ILIKE ${like} ESCAPE '\\'`,
    ];
    // A complete number in any accepted format ("+91 98765 43210") searches its canonical form,
    // as stored (D-1); anything else searches its digits as typed.
    const whole = normalizeIndianPhone(q.q);
    const digits = whole.ok ? whole.value : q.q.replace(/\D/g, '');
    if (digits.length >= 3) any.push(`regexp_replace(c.phone, '[^0-9]', '', 'g') LIKE ${param(`%${digits}%`)}`);
    where.push(`(${any.join(' OR ')})`);
  }
  if (q.status !== undefined) where.push(`c.status = ANY(${param(q.status)}::public.contact_status[])`);
  if (q.company !== undefined) where.push(`lower(btrim(c.company)) = lower(${param(q.company)})`);
  if (q.interviewMode === 'none') where.push('c.interview_mode IS NULL');
  else if (q.interviewMode !== undefined) where.push(`c.interview_mode = ${param(q.interviewMode)}`);
  if (q.internship !== undefined) where.push(`c.internship = ${param(q.internship)}`);
  switch (q.followUp) {
    case 'overdue': where.push(`c.follow_up_date < ${TODAY_IST}`); break;
    case 'today': where.push(`c.follow_up_date = ${TODAY_IST}`); break;
    case 'next7': where.push(`c.follow_up_date > ${TODAY_IST} AND c.follow_up_date <= ${TODAY_IST} + 7`); break;
    case 'none': where.push('c.follow_up_date IS NULL'); break;
    case undefined: break;
  }
  if (q.followUpFrom !== undefined) where.push(`c.follow_up_date >= ${param(q.followUpFrom)}::date`);
  if (q.followUpTo !== undefined) where.push(`c.follow_up_date <= ${param(q.followUpTo)}::date`);
  if (q.ownerId !== undefined) where.push(`c.owner_id = ${param(q.ownerId.toLowerCase())}::uuid`);
  if (q.teamId !== undefined) {
    // Through RLS: a member sees only their own users row, so this can never reveal other teams.
    where.push(`EXISTS (SELECT 1 FROM public.users tu WHERE tu.id = c.owner_id AND tu.team_id = ${param(q.teamId.toLowerCase())}::uuid)`);
  }

  const orderBy = orderByClause(q.sort, q.order);
  const limit = param(q.pageSize);
  const offset = param((q.page - 1) * q.pageSize);

  const text = `
    WITH filtered AS MATERIALIZED (
      SELECT c.* FROM public.contacts c
      ${where.length > 0 ? `WHERE ${where.join('\n        AND ')}` : ''}
    )
    SELECT t.total, p.*
      FROM (SELECT count(*)::int AS total FROM filtered) t
      LEFT JOIN LATERAL (
        SELECT ${ENRICHED_COLUMNS}, row_number() OVER (ORDER BY ${orderBy}) AS position
          FROM filtered c ${ENRICHED_JOINS}
         ORDER BY ${orderBy}
         LIMIT ${limit} OFFSET ${offset}
      ) p ON true
     ORDER BY p.position`;
  return { text, values };
}

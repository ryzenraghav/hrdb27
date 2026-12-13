import { z } from 'zod';
import { ActorRef } from '../../authz/labels.js';
import { PageMeta, pageParams, queryBoolean } from '../../lib/listing.js';
import type { Role } from '../../authz/actor.js';
import { MAX_PHONE_INPUT, normalizeIndianPhone, PHONE_MESSAGES } from '../../lib/phone.js';

/**
 * Request bodies for contacts. Every object is STRICT: an unknown key (owner_id, createdBy,
 * created_by, role, teamId, userId, ...) is a 400, never silently ignored. Owners change only
 * through the reassignment body; attribution columns are never accepted at all.
 */

export const CONTACT_STATUSES = [
  'Not contacted', 'Email sent', 'Awaiting response', 'Call postponed', 'Accepted invite',
  'Called declined', 'Emailed declined', 'Wrong number', 'Not reachable', 'Blacklisted',
] as const;

/**
 * D-1, Q-7: a phone is normalised to its canonical 10 digits BEFORE anything else sees it, so
 * validation, the duplicate check (unique index on the digits) and storage all use one form.
 * An invalid or ambiguous number is a 400 with a reason; it is never stored as typed.
 */
const phone = z
  .string()
  .max(MAX_PHONE_INPUT)
  .transform((value, ctx) => {
    const r = normalizeIndianPhone(value);
    if (r.ok) return r.value;
    ctx.issues.push({ code: 'custom', message: PHONE_MESSAGES[r.reason], input: value });
    return z.NEVER;
  })
  .describe('An Indian number: 10 digits, optionally with +91 or a leading 0; spaces, brackets, dots and dashes are ignored. Stored and returned as the canonical 10 digits.');

/** D-3: the version the client read (contact.version); a stale one is 409 version_conflict. */
const version = z.number().int().min(1).max(2_147_483_647)
  .describe('The `version` of the contact as the client last read it. If the contact changed since, the edit is refused with 409 `version_conflict`.');

const text = (max: number) => z.string().trim().min(1).max(max);

/** Every editable contact field, with the database's limits (also used by the Stage 4 import). */
export const FIELD = {
  hrName: text(150),
  company: text(200),
  phone,
  email: z.string().trim().toLowerCase().pipe(z.email().max(255)).nullable(),
  interviewMode: z.enum(['Online', 'Offline']).nullable(),
  hrCount: z.number().int().min(1).max(10_000),
  transport: z.enum(['None', 'Own', 'Required']).nullable(),
  internship: z.boolean(),
  address: z.string().trim().max(2000).nullable(),
  status: z.enum(CONTACT_STATUSES),
  followUpDate: z.iso.date().nullable(),
  notes: z.string().max(5000).nullable(),
};

export const ContactCreateBody = z.strictObject({
  hrName: FIELD.hrName,
  company: FIELD.company,
  phone: FIELD.phone,
  email: FIELD.email.optional(),
  interviewMode: FIELD.interviewMode.optional(),
  hrCount: FIELD.hrCount.optional(),
  transport: FIELD.transport.optional(),
  internship: FIELD.internship.optional(),
  address: FIELD.address.optional(),
  status: FIELD.status.optional(),
  followUpDate: FIELD.followUpDate.optional(),
  notes: FIELD.notes.optional(),
  /** Required for EDs and admins; a member may omit it or name themselves (C1). */
  ownerId: z.uuid().optional(),
});
export type ContactStatus = (typeof CONTACT_STATUSES)[number];
export type ContactCreateInput = z.output<typeof ContactCreateBody>;

const nonEmpty = { error: 'at least one field to change is required (besides version)' };
const hasChange = (v: Record<string, unknown>) => Object.keys(v).some((k) => k !== 'version');

/** C2: the only fields a member may change. */
export const MemberContactPatchBody = z
  .strictObject({
    version,
    status: FIELD.status.optional(),
    followUpDate: FIELD.followUpDate.optional(),
    notes: FIELD.notes.optional(),
    interviewMode: FIELD.interviewMode.optional(),
    hrCount: FIELD.hrCount.optional(),
    transport: FIELD.transport.optional(),
    internship: FIELD.internship.optional(),
    address: FIELD.address.optional(),
  })
  .refine(hasChange, nonEmpty);

/** EDs and admins may also change the identifying fields. */
export const StaffContactPatchBody = z
  .strictObject({
    version,
    status: FIELD.status.optional(),
    followUpDate: FIELD.followUpDate.optional(),
    notes: FIELD.notes.optional(),
    interviewMode: FIELD.interviewMode.optional(),
    hrCount: FIELD.hrCount.optional(),
    transport: FIELD.transport.optional(),
    internship: FIELD.internship.optional(),
    address: FIELD.address.optional(),
    hrName: FIELD.hrName.optional(),
    company: FIELD.company.optional(),
    phone: FIELD.phone.optional(),
    email: FIELD.email.optional(),
  })
  .refine(hasChange, nonEmpty);

export type ContactPatchInput = z.output<typeof StaffContactPatchBody>;

export function contactPatchBodyFor(role: Role) {
  return role === 'member' ? MemberContactPatchBody : StaffContactPatchBody;
}

export const ContactReassignBody = z.strictObject({ ownerId: z.uuid() });

// --- Listing (B5: search, filters, sorting, totals, pagination) ------------------------------

/** Sort keys the client may choose. Each maps to a fixed SQL expression (contacts.query.ts). */
export const CONTACT_SORTS = ['updatedAt', 'createdAt', 'followUpDate', 'hrName', 'company', 'status'] as const;
export const FOLLOW_UP_WINDOWS = ['overdue', 'today', 'next7', 'none'] as const;
export const MAX_PAGE_SIZE = 100;
export const MAX_FOLLOW_UP_RANGE_DAYS = 366;


/** One status, or a comma-separated list of up to 10 (each must be a known status). */
const statusList = z
  .string()
  .max(400)
  .transform((v) => [...new Set(v.split(',').map((s) => s.trim()))])
  .pipe(z.array(z.enum(CONTACT_STATUSES)).min(1).max(CONTACT_STATUSES.length));

const DAY_MS = 86_400_000;

export const ContactListQuery = z
  .strictObject({
    /** Searches HR name, company and email (case-insensitive substring) and phone digits (D4). */
    q: z.string().trim().min(1).max(100).optional().describe('Case-insensitive search in HR name, company and email; with 3 or more digits, also the phone digits. Never searches notes or address.'),
    status: statusList.optional().describe('One status, or a comma-separated list.'),
    /** Case-insensitive exact company name. */
    company: z.string().trim().min(1).max(200).optional().describe('Exact company name, case-insensitive.'),
    /** 'none' selects contacts with no interview mode recorded. */
    interviewMode: z.enum(['Online', 'Offline', 'none']).optional().describe("'none': no interview mode recorded."),
    internship: queryBoolean.optional().describe("'true' or 'false'."),
    /** Windows on the follow-up date, by today's date in Asia/Kolkata (D5). */
    followUp: z.enum(FOLLOW_UP_WINDOWS).optional().describe('By today in Asia/Kolkata: overdue = date before today (any status); today = today; next7 = after today up to today + 7; none = no date.'),
    followUpFrom: z.iso.date().optional().describe('Follow-up date on or after this day (inclusive).'),
    followUpTo: z.iso.date().optional().describe('Follow-up date on or before this day (inclusive); at most 366 days after followUpFrom.'),
    /** Narrow what the caller can already see; they never widen it (RLS decides visibility). */
    ownerId: z.uuid().optional().describe('Only this owner. Narrows what the caller can already see; never widens it.'),
    teamId: z.uuid().optional().describe("Only contacts whose owner is in this team. Narrows only."),
    sort: z.enum(CONTACT_SORTS).default('updatedAt'),
    order: z.enum(['asc', 'desc']).default('desc').describe('Ties are broken by id, so pages never overlap.'),
    ...pageParams(MAX_PAGE_SIZE, 50),
  })
  .refine((v) => v.followUpFrom === undefined || v.followUpTo === undefined || v.followUpFrom <= v.followUpTo, {
    error: 'followUpFrom must not be after followUpTo',
    path: ['followUpFrom'],
  })
  .refine(
    (v) =>
      v.followUpFrom === undefined ||
      v.followUpTo === undefined ||
      (Date.parse(v.followUpTo) - Date.parse(v.followUpFrom)) / DAY_MS <= MAX_FOLLOW_UP_RANGE_DAYS,
    { error: `the follow-up date range may span at most ${MAX_FOLLOW_UP_RANGE_DAYS} days`, path: ['followUpTo'] },
  );
export type ContactListInput = z.output<typeof ContactListQuery>;

// --- Responses (D6, D8). Serialised through these schemas: undeclared fields are dropped. -----

/** Database ids. guid (any 8-4-4-4-12 hex form), so a valid stored id never fails the response. */
const ID = z.guid();

/** Who did something (creator, history author): see authz/labels.ts (C10, D6). */
export { ActorRef };

export const ContactResponse = z.object({
  id: ID,
  /** The owner's id, or null if the caller may not read the owner (cannot happen under RLS today). */
  ownerId: ID.nullable(),
  owner: z.object({ id: ID, name: z.string() }).nullable(),
  hrName: z.string(),
  company: z.string(),
  phone: z.string(),
  email: z.string().nullable(),
  interviewMode: z.string().nullable(),
  hrCount: z.number().int(),
  transport: z.string().nullable(),
  internship: z.boolean(),
  address: z.string().nullable(),
  status: z.enum(CONTACT_STATUSES),
  followUpDate: z.iso.date().nullable(),
  notes: z.string().nullable(),
  /** The creator's id only when the caller may read the creator; null otherwise (and when unknown). */
  createdBy: ID.nullable(),
  creator: ActorRef,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** D-3: send back on PATCH; changes on every update (migration 0008). */
  version: z.number().int().min(1),
});

export const ContactListResponse = z.object({ items: z.array(ContactResponse), page: PageMeta });

export const HistoryEntryResponse = z.object({
  id: ID,
  oldStatus: z.enum(CONTACT_STATUSES).nullable(),
  newStatus: z.enum(CONTACT_STATUSES),
  note: z.string().nullable(),
  changedAt: z.iso.datetime(),
  changedBy: ActorRef,
});
export const HistoryListResponse = z.object({ items: z.array(HistoryEntryResponse) });

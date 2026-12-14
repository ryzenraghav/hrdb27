import { z } from 'zod';
import type { Actor } from '../../authz/actor.js';
import { requireRecordId } from '../../authz/lookups.js';
import { assertCan } from '../../authz/policy.js';
import type { TxClient } from '../../db/transaction.js';
import { NotFoundError } from '../../lib/httpErrors.js';

/**
 * The HR pitch: everyone reads it; only admins write and delete sections (Phase 2 decision,
 * 2026-12-13; EDs read only). updated_by and updated_at are stamped by the database, never taken
 * from the request. From migration 0012 the database refuses EDs too (Admin-only write policies);
 * before it the 0004 policies admit EDs and this backend rule is what refuses them.
 */

const TITLE = z.string().trim().min(1).max(200);
const BODY = z.string().trim().min(1).max(20_000);
const ORDER = z.number().int().min(0).max(10_000);

export const PitchCreateBody = z.strictObject({ sectionTitle: TITLE, body: BODY, displayOrder: ORDER.default(0) });
export const PitchPatchBody = z
  .strictObject({ sectionTitle: TITLE.optional(), body: BODY.optional(), displayOrder: ORDER.optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { error: 'at least one field is required' });

/**
 * What any caller receives for a section (B5, D8). Serialised through this schema: nothing else is
 * sent (updated_by, for one, is recorded by the database but not part of the response).
 */
export const PitchSectionResponse = z.object({
  id: z.guid(),
  sectionTitle: z.string(),
  body: z.string(),
  displayOrder: z.number().int(),
  updatedAt: z.iso.datetime(),
});
export const PitchListResponse = z.object({ items: z.array(PitchSectionResponse) });

export type PitchCreateInput = z.output<typeof PitchCreateBody>;
export type PitchPatchInput = z.output<typeof PitchPatchBody>;

export interface PitchSection {
  id: string;
  sectionTitle: string;
  body: string;
  displayOrder: number;
  updatedAt: string;
}

const SELECT_LIST = 'p.id::text AS id, p.section_title, p.body, p.display_order, p.updated_at';
interface PitchRow { id: string; section_title: string; body: string; display_order: number; updated_at: Date }
const toSection = (r: PitchRow): PitchSection => ({
  id: r.id, sectionTitle: r.section_title, body: r.body, displayOrder: r.display_order, updatedAt: r.updated_at.toISOString(),
});

export async function listPitch(tx: TxClient, actor: Actor): Promise<PitchSection[]> {
  assertCan(actor, 'pitch.read');
  const { rows } = await tx.query<PitchRow>(`SELECT ${SELECT_LIST} FROM public.hr_pitch p ORDER BY p.display_order, p.section_title`, []);
  return rows.map(toSection);
}

export async function createPitch(tx: TxClient, actor: Actor, input: PitchCreateInput): Promise<PitchSection> {
  assertCan(actor, 'pitch.write');
  const { rows } = await tx.query<PitchRow>(
    `INSERT INTO public.hr_pitch AS p (section_title, body, display_order) VALUES ($1, $2, $3) RETURNING ${SELECT_LIST}`,
    [input.sectionTitle, input.body, input.displayOrder],
  );
  return toSection(rows[0]!);
}

export async function updatePitch(tx: TxClient, actor: Actor, id: string, patch: PitchPatchInput): Promise<PitchSection> {
  assertCan(actor, 'pitch.write');
  const pitchId = requireRecordId(id, 'Pitch section');
  const { rows } = await tx.query<PitchRow>(
    `UPDATE public.hr_pitch AS p
        SET section_title = coalesce($2, p.section_title),
            body = coalesce($3, p.body),
            display_order = coalesce($4, p.display_order)
      WHERE p.id = $1
      RETURNING ${SELECT_LIST}`,
    [pitchId, patch.sectionTitle ?? null, patch.body ?? null, patch.displayOrder ?? null],
  );
  if (rows[0] === undefined) throw new NotFoundError('not_found', 'Pitch section not found');
  return toSection(rows[0]);
}

export async function deletePitch(tx: TxClient, actor: Actor, id: string): Promise<void> {
  assertCan(actor, 'pitch.write');
  const pitchId = requireRecordId(id, 'Pitch section');
  const { rowCount } = await tx.query('DELETE FROM public.hr_pitch WHERE id = $1', [pitchId]);
  if (rowCount === 0) throw new NotFoundError('not_found', 'Pitch section not found');
}

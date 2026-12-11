import { z } from 'zod';

/**
 * Shared pieces for paginated lists (B5, decision D7): page parameters, page metadata and LIKE
 * escaping. Lists read their total and their page in ONE statement (see the services), so the two
 * always agree.
 */

/** Escapes LIKE wildcards and the escape character itself (use with ESCAPE '\'). */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** page (from 1) and pageSize (1..max), with the given default size. */
export function pageParams(maxPageSize: number, defaultPageSize: number) {
  return {
    page: z.coerce.number().int().min(1).max(10_000).default(1).describe('Page number, from 1.'),
    pageSize: z.coerce.number().int().min(1).max(maxPageSize).default(defaultPageSize).describe(`Items per page (1 to ${maxPageSize}).`),
  };
}

/** Query-string booleans are the literal words; z.coerce.boolean() would read "false" as true. */
export const queryBoolean = z.enum(['true', 'false']).transform((v) => v === 'true');

export const PageMeta = z
  .object({
    page: z.number().int().min(1).describe('The page returned (as requested, even past the last page).'),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0).describe('Items matching the filters, across all pages.'),
    totalPages: z.number().int().min(0).describe('ceil(total / pageSize); 0 when nothing matches.'),
  })
  .describe('Read in the same statement as the items, so it always agrees with them.');
export type PageMeta = z.output<typeof PageMeta>;

export function pageMeta(page: number, pageSize: number, total: number): PageMeta {
  return { page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
}

import { z } from 'zod';
import type { Actor, Role } from './actor.js';

/**
 * C10 actor labels, shared by contacts (creator), status history (author) and uploads (uploader,
 * recipient). A person is named, with their id, only when the viewer can read their users row
 * through RLS; otherwise the label is a role description and the id is null (D6).
 */
export type ActorLabel =
  | { kind: 'you' | 'user'; id: string; label: string; role: Role }
  | { kind: 'restricted' | 'unknown'; id: null; label: string };

/** The users-row facts a query read AS THE VIEWER (null when RLS hid the row or there is none). */
export type VisibleUserFacts = { name: string | null; email: string; role: Role } | null;

export function actorLabel(viewer: Actor, userId: string | null, visible: VisibleUserFacts): ActorLabel {
  if (userId === null) return { kind: 'unknown', id: null, label: 'Former user or system' };
  if (userId === viewer.userId) return { kind: 'you', id: userId, label: 'You', role: viewer.role };
  if (visible !== null) return { kind: 'user', id: userId, label: visible.name ?? visible.email, role: visible.role };
  return { kind: 'restricted', id: null, label: viewer.role === 'member' ? 'Team lead or admin' : 'Admin or another team' };
}

/** Builds VisibleUserFacts from columns of a LEFT JOIN on public.users (read under RLS). */
export function visibleFacts(email: string | null, role: Role | null, name: string | null): VisibleUserFacts {
  return email !== null && role !== null ? { name, email, role } : null;
}

const ROLE = z.enum(['member', 'ed', 'admin']);

/** Response schema for an ActorLabel: a restricted or unknown label can never carry an id. */
export const ActorRef = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('you'), id: z.guid(), label: z.string(), role: ROLE }),
  z.object({ kind: z.literal('user'), id: z.guid(), label: z.string(), role: ROLE }),
  z.object({ kind: z.literal('restricted'), id: z.null(), label: z.string() }),
  z.object({ kind: z.literal('unknown'), id: z.null(), label: z.string() }),
]);

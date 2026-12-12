import pg from 'pg';
import {
  ConflictError,
  ForbiddenError,
  type HttpError,
  UnprocessableError,
} from '../lib/httpErrors.js';

/**
 * Turns the refusals PostgreSQL raises for HRDB's rules into client-safe errors. Only the SQLSTATE,
 * the constraint NAME and (for the existing triggers) the fixed message are inspected; the
 * server's message details, column values and DETAIL text are never copied into a response.
 * Anything not listed here stays a 500 (logged, never shown).
 */

/** Unique constraints and indexes -> 409 codes. Contact duplicates are reported generically (C7). */
const UNIQUE_VIOLATIONS: Readonly<Record<string, [code: string, message: string]>> = {
  contacts_unique_phone: ['duplicate_contact', 'A contact with this phone number or email already exists'],
  contacts_unique_email: ['duplicate_contact', 'A contact with this phone number or email already exists'],
  users_email_unique: ['email_taken', 'A user with this email already exists'],
  teams_name_key: ['team_name_taken', 'A team with this name already exists'],
  teams_ed_id_key: ['ed_already_assigned', 'This ED already leads another team'],
  hr_pitch_section_title_unique: ['pitch_section_exists', 'A pitch section with this title already exists'],
};

/** Messages raised (SQLSTATE P0001) by the triggers that existed before the backend. */
const TRIGGER_RULES: ReadonlyArray<[prefix: string, make: () => HttpError]> = [
  ['This team already has 14 active members', () => new ConflictError('team_full', 'This team already has 14 active members')],
  ['An assigned team ED cannot be deactivated or have their role changed', () =>
    new ConflictError('ed_locked', 'An assigned team ED cannot be deactivated or change role; assign the team another ED first')],
  ['A team must be assigned to an active user with the ED role', () =>
    new UnprocessableError('invalid_team_ed', 'A team must be led by an active user with the ED role')],
  ['The assigned ED user does not exist', () =>
    new UnprocessableError('invalid_team_ed', 'A team must be led by an active user with the ED role')],
  // Migration 0007 (Q-18), raised at COMMIT. The backend refuses such changes first
  // (admin_replacement_required); this is the database's own refusal, e.g. under a race.
  ['HRDB requires exactly two active admins', () =>
    new ConflictError('admin_invariant', 'HRDB must always have exactly two active admins; nothing was changed')],
];

export function isDatabaseError(err: unknown): err is pg.DatabaseError {
  return err instanceof pg.DatabaseError;
}

export function translateDbError(err: unknown): HttpError | null {
  if (!isDatabaseError(err)) return null;
  switch (err.code) {
    case '42501': // insufficient_privilege: a policy, column grant or HRDB trigger refused the write
      return new ForbiddenError();
    case '23505': {
      const known = err.constraint === undefined ? undefined : UNIQUE_VIOLATIONS[err.constraint];
      return known === undefined
        ? new ConflictError('conflict', 'The change conflicts with existing data')
        : new ConflictError(known[0], known[1]);
    }
    case 'P0001': {
      const rule = TRIGGER_RULES.find(([prefix]) => err.message.startsWith(prefix));
      return rule === undefined ? null : rule[1]();
    }
    case '23503':
      return new UnprocessableError('invalid_reference', 'A referenced record does not exist');
    case '23502':
      return new UnprocessableError('missing_value', 'A required value is missing');
    case '23514':
    case '22P02':
    case '22007':
    case '22008':
      return new UnprocessableError('invalid_value', 'A value is not allowed');
    case '22001':
      return new UnprocessableError('value_too_long', 'A value is too long');
    default:
      return null;
  }
}

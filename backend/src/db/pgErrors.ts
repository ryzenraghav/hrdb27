import pg from 'pg';
import {
  ConflictError,
  DatabaseBusyError,
  ForbiddenError,
  type HttpError,
  NotFoundError,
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
  // Migration 0009: an import key is used once; a retry finds the first import instead.
  uploads_import_key_key: ['import_key_used', 'This import was already committed'],
};

/**
 * Migrations 0009's and 0010's own SQLSTATEs (contact_soft_delete, contact_restore, the owner-active
 * guard). The backend checks first; these are the database's refusals, e.g. under a race.
 */
const HRDB_STATES: Readonly<Record<string, () => HttpError>> = {
  HRD01: () => new NotFoundError('not_found', 'Contact not found'),
  HRD02: () => new ConflictError('version_conflict',
    'This contact was changed by someone else after you opened it. Reload it to see the latest version, then make your change again.'),
  HRD03: () => new ConflictError('blacklisted_not_deletable', 'A Blacklisted contact cannot be deleted'),
  HRD04: () => new ConflictError('restore_conflict', 'An active contact already has this phone number or email; the contact stays deleted'),
  // Migration 0010: the new owner was deactivated by a concurrent change (e.g. a handover).
  HRD06: () => new ConflictError('owner_inactive', 'The owner is no longer active; nothing was changed'),
  // Migration 0011 (Stage 7).
  HRD07: () => new ConflictError('replacement_owns_contacts',
    'This user owns contacts and cannot become an admin (Q-51); hand their contacts over first'),
  HRD08: () => new ConflictError('owner_not_eligible', 'Contacts can be owned only by a member or an ED; nothing was changed'),
  HRD09: () => new ConflictError('restore_owner_inactive',
    'The contact\'s owner is no longer an active member or ED; choose a new owner to restore it to'),
  // Migration 0013 (Q-15): the backend checks first (with counts); this is the database's guarantee.
  HRD10: () => new ConflictError('owner_has_contacts',
    'This person still owns contacts and cannot be deactivated (Q-15). Use Handover with "deactivate": it moves all of their contacts, deleted ones included, and deactivates them in one step.'),
};

/** CHECK constraints with their own 422 code; any other CHECK is the generic invalid_value. */
const CHECK_VIOLATIONS: Readonly<Record<string, [code: string, message: string]>> = {
  // Migration 0008 (Q-7). The backend normalises first, so this is only a backstop.
  contacts_phone_canonical: ['invalid_phone', 'The phone number is not a valid 10-digit Indian number'],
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
  const hrdb = err.code === undefined ? undefined : HRDB_STATES[err.code];
  if (hrdb !== undefined) return hrdb();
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
    case '23514': {
      const known = err.constraint === undefined ? undefined : CHECK_VIOLATIONS[err.constraint];
      return known === undefined
        ? new UnprocessableError('invalid_value', 'A value is not allowed')
        : new UnprocessableError(known[0], known[1]);
    }
    case '22P02':
    case '22007':
    case '22008':
      return new UnprocessableError('invalid_value', 'A value is not allowed');
    case '22001':
      return new UnprocessableError('value_too_long', 'A value is too long');
    case '22023': // invalid_parameter_value, raised by 0009's functions (a missing reason, a bad page)
      return new UnprocessableError('invalid_value', 'A value is not allowed');
    case '22021': // character_not_in_repertoire: e.g. a NUL character, which PostgreSQL text cannot hold
      return new UnprocessableError('invalid_value', 'A value contains a character that is not allowed');
    // Stage 7: the transaction was rolled back and may simply be retried.
    case '55P03': // lock_not_available (lock_timeout)
    case '57014': // query_canceled (statement_timeout)
    case '40P01': // deadlock_detected
    case '40001': // serialization_failure
      return new DatabaseBusyError();
    default:
      return null;
  }
}

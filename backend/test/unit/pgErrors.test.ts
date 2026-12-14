/**
 * PostgreSQL refusals -> client-safe HTTP errors, and the error handler's response bodies. No
 * database: DatabaseError objects are built the way pg builds them.
 */
import pg from 'pg';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { translateDbError } from '../../src/db/pgErrors.js';
import { registerErrorHandling } from '../../src/plugins/errors.js';

function dbError(code: string, message: string, extra: Partial<pg.DatabaseError> = {}): pg.DatabaseError {
  const err = new pg.DatabaseError(message, message.length, 'error');
  Object.assign(err, { code, severity: 'ERROR', ...extra });
  return err;
}

describe('translateDbError', () => {
  it('ignores anything that is not a database error', () => {
    expect(translateDbError(new Error('boom'))).toBeNull();
    expect(translateDbError({ code: '42501' })).toBeNull();
    expect(translateDbError(null)).toBeNull();
  });

  it('42501 (RLS, column grant, HRDB trigger) -> 403 forbidden, without the database message', () => {
    const e = translateDbError(dbError('42501', 'new row violates row-level security policy for table "contacts"'));
    expect(e).toMatchObject({ statusCode: 403, code: 'forbidden' });
    expect(e!.message).not.toMatch(/contacts|row-level|policy/);
  });

  it.each([
    ['contacts_unique_phone', 'duplicate_contact'],
    ['contacts_unique_email', 'duplicate_contact'],
    ['users_email_unique', 'email_taken'],
    ['teams_name_key', 'team_name_taken'],
    ['teams_ed_id_key', 'ed_already_assigned'],
    ['hr_pitch_section_title_unique', 'pitch_section_exists'],
    ['some_future_index', 'conflict'],
  ])('23505 on %s -> 409 %s', (constraint, code) => {
    expect(translateDbError(dbError('23505', 'duplicate key', { constraint }))).toMatchObject({ statusCode: 409, code });
  });

  it('C7: phone and email duplicates get the SAME generic message, never the existing record', () => {
    const detail = 'Key (regexp_replace(phone)) =(9876543210) already exists.';
    const a = translateDbError(dbError('23505', 'duplicate key value violates unique constraint "contacts_unique_phone"', { constraint: 'contacts_unique_phone', detail }));
    const b = translateDbError(dbError('23505', 'duplicate key value violates unique constraint "contacts_unique_email"', { constraint: 'contacts_unique_email', detail }));
    expect(a!.message).toBe(b!.message);
    expect(a!.message).not.toContain('9876543210');
  });

  it.each([
    ['This team already has 14 active members. Maximum is 14 members plus 1 ED.', 409, 'team_full'],
    ['An assigned team ED cannot be deactivated or have their role changed. Reassign the team ED first.', 409, 'ed_locked'],
    ['A team must be assigned to an active user with the ED role.', 422, 'invalid_team_ed'],
    ['The assigned ED user does not exist.', 422, 'invalid_team_ed'],
    ['HRDB requires exactly two active admins (this change leaves 1)', 409, 'admin_invariant'],
    ['HRDB requires exactly two active admins (this change leaves 3)', 409, 'admin_invariant'],
  ])('P0001 "%s" -> %s %s', (message, statusCode, code) => {
    expect(translateDbError(dbError('P0001', message))).toMatchObject({ statusCode, code });
  });

  it('the two-admins refusal (0007) never repeats the database text', () => {
    const e = translateDbError(dbError('P0001', 'HRDB requires exactly two active admins (this change leaves 1)'));
    expect(e!.message).not.toMatch(/leaves|\(/);
  });

  it('an unknown P0001 message stays a 500', () => {
    expect(translateDbError(dbError('P0001', 'something else'))).toBeNull();
  });

  it.each([
    ['23503', 422, 'invalid_reference'],
    ['23502', 422, 'missing_value'],
    ['23514', 422, 'invalid_value'],
    ['22P02', 422, 'invalid_value'],
    ['22001', 422, 'value_too_long'],
  ])('%s -> %s %s', (code, statusCode, errCode) => {
    expect(translateDbError(dbError(code, 'x'))).toMatchObject({ statusCode, code: errCode });
  });

  // Stage 7 (lock timeout): 40001 and 57014 were listed here as 500s; the Stage 7 brief requires a
  // meaningful, retryable response for them instead (EXPECTED DIFFERENCE, see the Stage 7 report).
  it.each(['08006', '42P01', 'XX000'])('%s stays a 500', (code) => {
    expect(translateDbError(dbError(code, 'x'))).toBeNull();
  });

  it.each(['55P03', '57014', '40P01', '40001'])('%s is a retryable 503 database_busy with Retry-After, no detail (Stage 7)', (code) => {
    const e = translateDbError(dbError(code, 'canceling statement due to lock timeout on relation contacts'));
    expect(e).toMatchObject({ statusCode: 503, code: 'database_busy', retryAfterSeconds: 2 });
    expect(e!.message).not.toMatch(/contacts|relation|statement|lock timeout/);
  });

  it('22021 (a NUL character) is 422 invalid_value, not a 500 (Stage 7, F-13)', () => {
    expect(translateDbError(dbError('22021', 'invalid byte sequence for encoding "UTF8": 0x00'))).toMatchObject({ statusCode: 422, code: 'invalid_value' });
  });

  it.each([['HRD07', 'replacement_owns_contacts'], ['HRD08', 'owner_not_eligible'], ['HRD09', 'restore_owner_inactive']])(
    '%s (migration 0011) is 409 %s', (code, errCode) => {
      expect(translateDbError(dbError(code, 'x'))).toMatchObject({ statusCode: 409, code: errCode });
    });

  it('HRD10 (migration 0013, Q-15) is 409 owner_has_contacts and points to the handover', () => {
    const e = translateDbError(dbError('HRD10', 'HRDB ownership rule: a user who owns contacts (1 active, 0 deleted) cannot be deactivated'));
    expect(e).toMatchObject({ statusCode: 409, code: 'owner_has_contacts' });
    expect(e!.message).toMatch(/Handover/);
    expect(e!.message).not.toMatch(/HRDB ownership rule/);
  });
});

describe('error handler responses for database errors', () => {
  async function respond(err: unknown) {
    const app = Fastify({ logger: false });
    registerErrorHandling(app);
    app.get('/x', async () => {
      throw err;
    });
    const res = await app.inject({ url: '/x' });
    await app.close();
    return res;
  }

  it('a refusal is mapped, and no database text reaches the client', async () => {
    const res = await respond(dbError('42501', 'permission denied for table contacts', { table: 'contacts', schema: 'public' }));
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: { code: 'forbidden', message: 'You do not have permission to do this' } });
    expect(res.body).not.toMatch(/permission denied|contacts|public/);
  });

  it('a duplicate contact is a generic 409', async () => {
    const res = await respond(dbError('23505', 'duplicate key value violates unique constraint "contacts_unique_phone"', {
      constraint: 'contacts_unique_phone', detail: 'Key (...)=(9876543210) already exists.',
    }));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('duplicate_contact');
    expect(res.body).not.toMatch(/9876543210|contacts_unique_phone|Key/);
  });

  it('an unmapped database error is a 500 with no details', async () => {
    const res = await respond(dbError('XX000', 'internal: relation "secret_table" has corrupt page'));
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: 'internal_error', message: 'Internal server error' } });
  });
});

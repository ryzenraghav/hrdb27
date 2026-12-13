// Stage 3 (audit defects D-1, D-2, D-3): canonical phones (Q-7), admin-only Blacklisted (Q-3)
// and optimistic concurrency on contact edits. No database: the service runs against a scripted
// transaction that records every statement.
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../src/authz/actor.js';
import { ADMIN_ONLY_STATUSES, assertStatusChangeAllowed } from '../../src/authz/policy.js';
import { translateDbError } from '../../src/db/pgErrors.js';
import type { TxClient } from '../../src/db/transaction.js';
import { CANONICAL_PHONE, formatIndianPhone, normalizeIndianPhone, PHONE_MESSAGES } from '../../src/lib/phone.js';
import { buildContactListQuery } from '../../src/modules/contacts/contacts.query.js';
import {
  CONTACT_STATUSES,
  ContactCreateBody,
  ContactListQuery,
  MemberContactPatchBody,
  StaffContactPatchBody,
} from '../../src/modules/contacts/contacts.schemas.js';
import { createContact, updateContact, VERSION_CONFLICT_MESSAGE } from '../../src/modules/contacts/contacts.service.js';

const TEAM = '11111111-0000-4000-8000-0000000000a1';
const member: Actor = { userId: '11111111-0000-4000-8000-000000000001', role: 'member', teamId: TEAM };
const ed: Actor = { userId: '11111111-0000-4000-8000-000000000002', role: 'ed', teamId: TEAM };
const admin: Actor = { userId: '11111111-0000-4000-8000-000000000004', role: 'admin', teamId: null };
const CONTACT = '22222222-0000-4000-8000-000000000001';

// --- D-1: canonical phone numbers -----------------------------------------------------------

describe('normalizeIndianPhone (Q-7)', () => {
  it.each([
    ['9876543210'],
    ['98765 43210'],
    ['98765-43210'],
    ['(98765) 43210'],
    ['98.765.432.10'],
    ['+91 98765 43210'],
    ['+919876543210'],
    ['+91-98765-43210'],
    ['(+91) 98765 43210'],
    ['+ 91 98765 43210'],
    ['91 98765 43210'],
    ['919876543210'],
    ['098765 43210'],
    ['09876543210'],
    ['  98765 43210  '],
  ])('%j is the same number: 9876543210', (input) => {
    expect(normalizeIndianPhone(input)).toEqual({ ok: true, value: '9876543210' });
  });

  it('a landline with its STD code: with or without the trunk 0, and with +91', () => {
    for (const input of ['044 2345 6789', '04423456789', '(044) 2345-6789', '+91 44 2345 6789', '44 2345 6789']) {
      expect(normalizeIndianPhone(input), input).toEqual({ ok: true, value: '4423456789' });
    }
  });

  it('a mobile number that itself starts 91 is not mistaken for a country code', () => {
    expect(normalizeIndianPhone('9123456789')).toEqual({ ok: true, value: '9123456789' });
    expect(normalizeIndianPhone('+91 91234 56789')).toEqual({ ok: true, value: '9123456789' });
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['98765 43210 ext 12', 'characters'],
    ['98765/43210', 'characters'],
    ['9876543210, 9876543211', 'characters'],
    ['９８７６５４３２１０', 'characters'], // full-width digits are not ASCII digits
    ['98765​43210', 'characters'], // zero-width space
    ['9'.repeat(31), 'characters'], // longer than any accepted input
    ['98765+43210', 'plus'],
    ['++91 98765 43210', 'plus'],
    ['+1 415 555 0100', 'country'],
    ['+44 20 7946 0958', 'country'],
    ['+98765 43210', 'country'], // +98 is another country: ambiguous, refused
    ['+91 98765 4321', 'length'],
    ['+91 098765 43210', 'length'], // +91 and a trunk 0 together: 13 digits
    ['0091 98765 43210', 'length'], // international dialling prefix: not accepted (Q-7)
    ['98765 4321', 'length'],
    ['987654321012', 'length'], // 12 digits not starting 91
    ['19876543210', 'length'], // 11 digits not starting 0
    ['12345', 'length'],
    ['0987654321', 'leading_zero'], // 10 digits with a trunk 0: only 9 real digits
    ['00 9876 5432', 'leading_zero'],
    ['910987654321', 'leading_zero'],
  ])('%j is refused (%s)', (input, reason) => {
    expect(normalizeIndianPhone(input)).toEqual({ ok: false, reason });
  });

  it('every accepted result has the canonical form the database CHECK requires', () => {
    for (const input of ['+91 98765 43210', '044 2345 6789', '6000000000', '1100000000']) {
      const r = normalizeIndianPhone(input);
      expect(r.ok && CANONICAL_PHONE.test(r.value)).toBe(true);
    }
    expect(CANONICAL_PHONE.source).toBe('^[1-9][0-9]{9}$'); // same pattern as contacts_phone_canonical
  });

  it('is idempotent: a canonical number normalises to itself', () => {
    for (const n of ['9876543210', '4423456789', '1234567890']) expect(normalizeIndianPhone(n)).toEqual({ ok: true, value: n });
  });

  it('formats canonical numbers for display and leaves anything else alone', () => {
    expect(formatIndianPhone('9876543210')).toBe('+91 98765 43210');
    expect(formatIndianPhone('4423456789')).toBe('+91 4423456789');
    expect(formatIndianPhone('98765 43210')).toBe('98765 43210');
  });
});

describe('phone in the request schemas', () => {
  const base = { hrName: 'H', company: 'C' };
  it('create stores the canonical form, whatever the formatting', () => {
    for (const phone of ['+91 98765 43210', '098765-43210', '98765 43210']) {
      expect(ContactCreateBody.parse({ ...base, phone }).phone).toBe('9876543210');
    }
  });
  it('an invalid, ambiguous or empty phone is a validation error with a reason, never stored as typed', () => {
    for (const [phone, reason] of [['+1 415 555 0100', 'country'], ['12345', 'length'], ['', 'empty'], ['call me', 'characters']] as const) {
      const r = ContactCreateBody.safeParse({ ...base, phone });
      expect(r.success, phone).toBe(false);
      expect(r.error!.issues.map((i) => i.message)).toContain(PHONE_MESSAGES[reason]);
      expect(r.error!.issues[0]!.path).toEqual(['phone']);
    }
  });
  it('a missing or null phone is refused on create', () => {
    expect(ContactCreateBody.safeParse(base).success).toBe(false);
    expect(ContactCreateBody.safeParse({ ...base, phone: null }).success).toBe(false);
  });
  it('the staff patch normalises the phone; a member cannot send one at all', () => {
    expect(StaffContactPatchBody.parse({ version: 3, phone: '+91 98765 43210' }).phone).toBe('9876543210');
    expect(StaffContactPatchBody.safeParse({ version: 3, phone: '' }).success).toBe(false);
    expect(StaffContactPatchBody.safeParse({ version: 3, phone: null }).success).toBe(false);
    expect(MemberContactPatchBody.safeParse({ version: 3, phone: '9876543210' }).success).toBe(false);
  });
  it('a database CHECK refusal maps to 422 invalid_phone, without the value', () => {
    const err = Object.assign(new pg.DatabaseError('new row violates check constraint "contacts_phone_canonical"', 0, 'error'), {
      code: '23514', constraint: 'contacts_phone_canonical', detail: 'Failing row contains (… 98765 43210 …)',
    });
    const http = translateDbError(err)!;
    expect([http.statusCode, http.code]).toEqual([422, 'invalid_phone']);
    expect(http.message).not.toMatch(/98765|Failing/);
  });
  it('searching a complete number in any format searches its canonical digits', () => {
    for (const q of ['+91 98400 12345', '098400-12345', '98400 12345']) {
      const { values } = buildContactListQuery(ContactListQuery.parse({ q }));
      expect(values, q).toContain('%9840012345%');
    }
    expect(buildContactListQuery(ContactListQuery.parse({ q: '400 12' })).values).toContain('%40012%'); // partial: digits as typed
  });
});

// --- D-2: Blacklisted is admin-only (Q-3) ----------------------------------------------------

describe('assertStatusChangeAllowed (Q-3)', () => {
  const others = CONTACT_STATUSES.filter((s) => s !== 'Blacklisted');
  const refused = (a: Actor, from: string | null, to: string | undefined) => {
    try { assertStatusChangeAllowed(a, from, to); return null; } catch (e) { return e as { statusCode: number; code: string }; }
  };

  it('Blacklisted is the only admin-only status', () => {
    expect([...ADMIN_ONLY_STATUSES]).toEqual(['Blacklisted']);
  });

  it.each([['member', member], ['ed', ed]] as const)('%s: cannot set, clear or create Blacklisted (403 blacklist_admin_only)', (_n, a) => {
    for (const from of others) expect(refused(a, from, 'Blacklisted'), `${from} -> Blacklisted`).toMatchObject({ statusCode: 403, code: 'blacklist_admin_only' });
    for (const to of others) expect(refused(a, 'Blacklisted', to), `Blacklisted -> ${to}`).toMatchObject({ statusCode: 403, code: 'blacklist_admin_only' });
    expect(refused(a, null, 'Blacklisted')).toMatchObject({ statusCode: 403, code: 'blacklist_admin_only' });
  });

  it.each([['member', member], ['ed', ed]] as const)('%s: every other transition is still allowed', (_n, a) => {
    for (const from of others) for (const to of others) expect(refused(a, from, to), `${from} -> ${to}`).toBeNull();
    for (const to of others) expect(refused(a, null, to)).toBeNull();
    expect(refused(a, 'Blacklisted', 'Blacklisted')).toBeNull(); // unchanged: neither sets nor clears
    expect(refused(a, 'Blacklisted', undefined)).toBeNull(); // other fields of a blacklisted contact
  });

  it('admin: may set, clear and create Blacklisted', () => {
    for (const s of others) {
      expect(refused(admin, s, 'Blacklisted')).toBeNull();
      expect(refused(admin, 'Blacklisted', s)).toBeNull();
    }
    expect(refused(admin, null, 'Blacklisted')).toBeNull();
  });
});

// --- The service against a scripted transaction -----------------------------------------------

interface Call { text: string; values: readonly unknown[] }

/** A transaction that answers by the statement's first words and records every call. */
function scriptedTx(current: { status: string; version: number } | null, updateReturns = true) {
  const calls: Call[] = [];
  const row = (over: Record<string, unknown> = {}) => ({
    id: CONTACT, owner_id: member.userId, owner_visible: true, owner_name: 'M', hr_name: 'H', company: 'C',
    phone: '9876543210', email: null, interview_mode: null, hr_count: 1, transport: 'None', internship: false,
    address: null, status: current?.status ?? 'Not contacted', follow_up_date: null, notes: null, created_by: member.userId,
    creator_visible: true, creator_name: 'M', creator_email: 'm@svce.ac.in', creator_role: 'member',
    created_at: new Date(0), updated_at: new Date(0), version: (current?.version ?? 0) + 1, ...over,
  });
  const tx: TxClient = {
    async query(text: string, values: readonly unknown[]) {
      calls.push({ text, values });
      const t = text.trim();
      const result = (rows: unknown[]) => ({ rows, rowCount: rows.length, command: '', oid: 0, fields: [] }) as never;
      if (t.startsWith('SELECT c.status::text AS status, c.version')) return result(current === null ? [] : [current]);
      if (t.startsWith('UPDATE public.contacts')) return result(updateReturns ? [{ id: CONTACT }] : []);
      if (t.startsWith('INSERT INTO public.contacts')) return result([{ id: CONTACT }]);
      if (t.startsWith('SELECT u.id')) return result([]);
      return result([row()]);
    },
  };
  return { tx, calls, writes: () => calls.filter((c) => /^\s*(UPDATE|INSERT)/.test(c.text)) };
}

describe('updateContact: optimistic concurrency (D-3)', () => {
  it('a current version: one UPDATE, conditioned on that version, and the new version is returned', async () => {
    const { tx, writes } = scriptedTx({ status: 'Not contacted', version: 4 });
    const out = await updateContact(tx, member, CONTACT, { version: 4, notes: 'called' });
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.text).toMatch(/WHERE c\.id = \$1 AND c\.version = \$2/);
    expect(writes()[0]!.values).toEqual([CONTACT, 4, 'called']);
    expect(out.version).toBe(5);
  });

  it('a stale version: 409 version_conflict and NOTHING is written', async () => {
    const { tx, writes } = scriptedTx({ status: 'Not contacted', version: 5 });
    await expect(updateContact(tx, member, CONTACT, { version: 4, notes: 'mine' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'version_conflict', message: VERSION_CONFLICT_MESSAGE });
    expect(writes()).toHaveLength(0);
  });

  it('a newer version than exists is also a conflict (never a blind write)', async () => {
    const { tx, writes } = scriptedTx({ status: 'Not contacted', version: 2 });
    await expect(updateContact(tx, ed, CONTACT, { version: 9, notes: 'x' })).rejects.toMatchObject({ statusCode: 409 });
    expect(writes()).toHaveLength(0);
  });

  it('if the guarded UPDATE matches nothing, it is a conflict, not a success', async () => {
    const { tx } = scriptedTx({ status: 'Not contacted', version: 4 }, false);
    await expect(updateContact(tx, member, CONTACT, { version: 4, notes: 'x' })).rejects.toMatchObject({ statusCode: 409, code: 'version_conflict' });
  });

  it('a contact the caller cannot see is 404 before the version is even compared', async () => {
    const { tx, writes } = scriptedTx(null);
    await expect(updateContact(tx, member, CONTACT, { version: 1, notes: 'x' })).rejects.toMatchObject({ statusCode: 404 });
    expect(writes()).toHaveLength(0);
  });

  it('the row is locked FOR UPDATE before it is checked', async () => {
    const { tx, calls } = scriptedTx({ status: 'Not contacted', version: 1 });
    await updateContact(tx, member, CONTACT, { version: 1, notes: 'x' });
    const lock = calls.findIndex((c) => /FOR UPDATE/.test(c.text));
    const write = calls.findIndex((c) => /^\s*UPDATE/.test(c.text));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(write);
  });
});

describe('updateContact and createContact: Blacklisted (Q-3)', () => {
  it.each([['member', member], ['ed', ed]] as const)('%s: setting Blacklisted is 403 and writes nothing', async (_n, a) => {
    const { tx, writes } = scriptedTx({ status: 'Email sent', version: 1 });
    await expect(updateContact(tx, a, CONTACT, { version: 1, status: 'Blacklisted' })).rejects.toMatchObject({ statusCode: 403, code: 'blacklist_admin_only' });
    expect(writes()).toHaveLength(0);
  });

  it.each([['member', member], ['ed', ed]] as const)('%s: clearing Blacklisted is 403; other fields of it may still change', async (_n, a) => {
    const one = scriptedTx({ status: 'Blacklisted', version: 1 });
    await expect(updateContact(one.tx, a, CONTACT, { version: 1, status: 'Email sent' })).rejects.toMatchObject({ statusCode: 403, code: 'blacklist_admin_only' });
    expect(one.writes()).toHaveLength(0);
    const two = scriptedTx({ status: 'Blacklisted', version: 1 });
    await updateContact(two.tx, a, CONTACT, { version: 1, notes: 'do not call' });
    expect(two.writes()).toHaveLength(1);
  });

  it('admin: may set and clear Blacklisted', async () => {
    const set = scriptedTx({ status: 'Email sent', version: 1 });
    await updateContact(set.tx, admin, CONTACT, { version: 1, status: 'Blacklisted' });
    expect(set.writes()[0]!.values).toEqual([CONTACT, 1, 'Blacklisted']);
    const clear = scriptedTx({ status: 'Blacklisted', version: 1 });
    await updateContact(clear.tx, admin, CONTACT, { version: 1, status: 'Not contacted' });
    expect(clear.writes()).toHaveLength(1);
  });

  it('a member keeps every other status change', async () => {
    const { tx, writes } = scriptedTx({ status: 'Not contacted', version: 1 });
    await updateContact(tx, member, CONTACT, { version: 1, status: 'Call postponed', followUpDate: '2026-12-20' });
    expect(writes()).toHaveLength(1);
  });

  it('the version is checked before the Blacklisted rule, so a stale request learns only that it is stale', async () => {
    const { tx } = scriptedTx({ status: 'Email sent', version: 2 });
    await expect(updateContact(tx, member, CONTACT, { version: 1, status: 'Blacklisted' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each([['member', member], ['ed', ed]] as const)('%s: creating a Blacklisted contact is 403 and inserts nothing', async (_n, a) => {
    const { tx, writes } = scriptedTx(null);
    const input = ContactCreateBody.parse({ hrName: 'H', company: 'C', phone: '9876543210', status: 'Blacklisted', ownerId: member.userId });
    await expect(createContact(tx, a, input)).rejects.toMatchObject({ statusCode: 403, code: 'blacklist_admin_only' });
    expect(writes()).toHaveLength(0);
  });
});

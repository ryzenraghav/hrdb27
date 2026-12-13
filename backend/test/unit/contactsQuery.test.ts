/**
 * B5 contact list: the query schema (allowlists, limits) and the SQL builder (parameters only,
 * escaped search, fixed sort expressions, unique tie-breaker), without a database. The same
 * behaviour is checked end to end against PostgreSQL in test/e2e/authz.e2e.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { buildContactListQuery, escapeLike, orderByClause } from '../../src/modules/contacts/contacts.query.js';
import {
  CONTACT_SORTS,
  ContactListQuery,
  ContactResponse,
  MAX_PAGE_SIZE,
  type ContactListInput,
} from '../../src/modules/contacts/contacts.schemas.js';

const parse = (query: Record<string, string>) => ContactListQuery.safeParse(query);
const ok = (query: Record<string, string>): ContactListInput => {
  const r = parse(query);
  if (!r.success) throw new Error(JSON.stringify(r.error.issues));
  return r.data;
};

describe('ContactListQuery', () => {
  it('has safe defaults', () => {
    expect(ok({})).toEqual({ sort: 'updatedAt', order: 'desc', page: 1, pageSize: 50 });
  });

  it.each([
    ['an unknown parameter', { limit: '5' }],
    ['an identity parameter', { userId: '00000000-0000-4000-8000-000000000001' }],
    ['a role parameter', { role: 'admin' }],
    ['a sort key outside the allowlist', { sort: 'owner_id' }],
    ['SQL in the sort key', { sort: 'updatedAt; DROP TABLE contacts' }],
    ['a raw column name as sort', { sort: 'updated_at' }],
    ['a bad order', { order: 'sideways' }],
    ['a page size over the maximum', { pageSize: String(MAX_PAGE_SIZE + 1) }],
    ['a zero page size', { pageSize: '0' }],
    ['page 0', { page: '0' }],
    ['a negative page', { page: '-1' }],
    ['a fractional page', { page: '1.5' }],
    ['a non-numeric page', { page: 'abc' }],
    ['an unknown status', { status: 'Nope' }],
    ['a list with an unknown status', { status: 'Email sent,Nope' }],
    ['an empty search', { q: '   ' }],
    ['an over-long search', { q: 'x'.repeat(101) }],
    ['a malformed ownerId', { ownerId: 'not-a-uuid' }],
    ['a malformed teamId', { teamId: "1' OR '1'='1" }],
    ['internship other than true/false', { internship: 'yes' }],
    ['internship as 0', { internship: '0' }],
    ['an unknown interview mode', { interviewMode: 'Phone' }],
    ['an unknown follow-up window', { followUp: 'later' }],
    ['a malformed date', { followUpFrom: '2026-13-01' }],
    ['from after to', { followUpFrom: '2026-12-10', followUpTo: '2026-12-01' }],
    ['a range over 366 days', { followUpFrom: '2026-01-01', followUpTo: '2027-01-03' }],
  ])('refuses %s', (_label, query) => {
    expect(parse(query).success).toBe(false);
  });

  it('accepts every allowlisted sort key in both directions', () => {
    for (const sort of CONTACT_SORTS) for (const order of ['asc', 'desc']) expect(parse({ sort, order }).success).toBe(true);
  });

  it('reads booleans literally ("false" is false)', () => {
    expect(ok({ internship: 'false' }).internship).toBe(false);
    expect(ok({ internship: 'true' }).internship).toBe(true);
  });

  it('splits, trims and de-duplicates a status list', () => {
    expect(ok({ status: 'Email sent, Not contacted,Email sent' }).status).toEqual(['Email sent', 'Not contacted']);
  });

  it('accepts a range of exactly 366 days', () => {
    expect(parse({ followUpFrom: '2026-01-01', followUpTo: '2027-01-02' }).success).toBe(true);
  });
});

describe('buildContactListQuery', () => {
  const build = (query: Record<string, string>) => buildContactListQuery(ok(query));
  const HOSTILE = "x'); DROP TABLE public.contacts; --";

  it('puts every client value in a parameter, never in the SQL text', () => {
    const { text, values } = build({
      q: HOSTILE, company: HOSTILE, status: 'Email sent', interviewMode: 'Online', internship: 'true',
      followUpFrom: '2026-01-01', followUpTo: '2026-02-01',
      ownerId: '00000000-0000-4000-8000-000000000001', teamId: '00000000-0000-4000-8000-000000000002',
      page: '3', pageSize: '20',
    });
    expect(text).not.toContain('DROP TABLE');
    expect(text).not.toContain('2026-01-01');
    expect(text).not.toContain('00000000-0000-4000-8000');
    expect(text).not.toContain('Email sent');
    expect(values).toContain(`%${HOSTILE}%`);
    expect(values).toContain(HOSTILE);
    expect(values.slice(-2)).toEqual([20, 40]); // LIMIT, OFFSET for page 3
    const placeholders = new Set(text.match(/\$\d+/g));
    expect(placeholders.size).toBe(values.length);
  });

  it('escapes LIKE wildcards so they match themselves', () => {
    expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\');
    expect(build({ q: '100%' }).values[0]).toBe('%100\\%%');
    expect(build({ q: 'a_b' }).text).toContain("ESCAPE '\\'");
  });

  it('searches HR name, company and email; phone only for 3+ digits; never notes or address', () => {
    const words = build({ q: 'acme' });
    expect(words.text).toMatch(/c\.hr_name ILIKE/);
    expect(words.text).toMatch(/c\.company ILIKE/);
    expect(words.text).toMatch(/c\.email ILIKE/);
    expect(words.text).not.toMatch(/regexp_replace\(c\.phone/);
    expect(words.text).not.toMatch(/c\.notes ILIKE|c\.address ILIKE/);
    const digits = build({ q: '98-40' });
    expect(digits.text).toMatch(/regexp_replace\(c\.phone/);
    expect(digits.values).toContain('%9840%');
  });

  it('D4 phone threshold: two digits do not search the phone; exactly three do, with only the digits', () => {
    const two = build({ q: '9-8' });
    expect(two.text).not.toMatch(/regexp_replace\(c\.phone/);
    expect(two.values.filter((v) => typeof v === 'string')).toEqual(['%9-8%']); // only the text pattern

    const three = build({ q: '9-8 4' });
    expect(three.text).toMatch(/regexp_replace\(c\.phone, '\[\^0-9\]', '', 'g'\) LIKE \$2/);
    expect(three.values.slice(0, 2)).toEqual(['%9-8 4%', '%984%']); // text pattern, then digits only, in order
  });

  it('orders by a fixed expression and always ends with the id tie-breaker', () => {
    for (const sort of CONTACT_SORTS) {
      for (const order of ['asc', 'desc'] as const) {
        const clause = orderByClause(sort, order);
        expect(clause).toMatch(new RegExp(`${order.toUpperCase()} NULLS LAST, c\\.id ASC$`));
      }
    }
    expect(orderByClause('hrName', 'asc')).toBe('lower(c.hr_name) ASC NULLS LAST, c.id ASC');
  });

  it('refuses a sort key that slipped past validation', () => {
    expect(() => orderByClause('owner_id' as never, 'asc')).toThrow('unsupported sort');
    expect(() => orderByClause('hrName', 'up' as never)).toThrow('unsupported sort');
  });

  it('measures follow-up windows from today in Asia/Kolkata', () => {
    expect(build({ followUp: 'overdue' }).text).toContain(`c.follow_up_date < (now() AT TIME ZONE 'Asia/Kolkata')::date`);
    expect(build({ followUp: 'today' }).text).toContain(`c.follow_up_date = (now() AT TIME ZONE 'Asia/Kolkata')::date`);
    expect(build({ followUp: 'none' }).text).toContain('c.follow_up_date IS NULL');
  });

  it('reads total and page in one statement', () => {
    const { text } = build({});
    expect(text.match(/;/g)).toBeNull();
    expect(text).toContain('count(*)::int AS total');
  });
});

describe('ContactResponse', () => {
  it('drops fields it does not declare', () => {
    const out = ContactResponse.parse({
      id: '00000000-0000-4000-8000-000000000001', ownerId: null, owner: null, hrName: 'A', company: 'B', phone: '123456',
      email: null, interviewMode: null, hrCount: 1, transport: 'None', internship: false, address: null,
      status: 'Not contacted', followUpDate: null, notes: null, createdBy: null,
      creator: { kind: 'restricted', id: null, label: 'Team lead or admin' },
      createdAt: '2026-12-11T00:00:00.000Z', updatedAt: '2026-12-11T00:00:00.000Z', version: 1,
      google_sub: 'secret', owner_id: 'x', creator_email: 'e@x',
    });
    expect(Object.keys(out)).not.toEqual(expect.arrayContaining(['google_sub']));
    expect(out).not.toHaveProperty('google_sub');
    expect(out).not.toHaveProperty('owner_id');
    expect(out).not.toHaveProperty('creator_email');
  });

  it('refuses a restricted actor that carries an id', () => {
    expect(ContactResponse.shape.creator.safeParse({ kind: 'restricted', id: '00000000-0000-4000-8000-000000000001', label: 'x' }).success).toBe(false);
  });
});

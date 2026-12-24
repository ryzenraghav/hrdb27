/**
 * Bulk member import: file reading, row rules, and the service's decisions with a fake transaction.
 * RLS, triggers, rollback and races are tested on a real database (test/e2e/memberImport.e2e.test.ts).
 */
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../src/authz/actor.js';
import type { TxClient } from '../../src/db/transaction.js';
import { UTF8_BOM } from '../../src/lib/csv.js';
import {
  commitMemberImport, MemberImportCommitBody, MemberImportPreviewBody, memberImportTemplate, parseMemberFile, previewMemberImport,
} from '../../src/modules/users/memberImport.service.js';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TEAM = U(31);
const admin: Actor = { userId: U(1), role: 'admin', teamId: null };
const ed: Actor = { userId: U(11), role: 'ed', teamId: TEAM };
const member: Actor = { userId: U(21), role: 'member', teamId: TEAM };

const csv = (header: string, ...rows: string[]) => [header, ...rows].join('\r\n');
const mail = (n: number) => `2024cs${String(n).padStart(4, '0')}@svce.ac.in`;
const people = (n: number) => csv('name,email', ...Array.from({ length: n }, (_, i) => `Person ${String.fromCharCode(65 + (i % 26))}${i},${mail(i + 1)}`));
const codes = (issues: { code: string }[]) => issues.map((e) => e.code);
const codeOf = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string; statusCode?: number }) => `${e.statusCode} ${e.code}`);

interface Existing { email: string; name_key: string | null; role: string; is_active: boolean; team_id: string | null; team_name: string | null }
function fakeTx(o: { team?: { id: string; name: string } | null; active?: number; existing?: Existing[]; stored?: (r: Record<string, unknown>) => Record<string, unknown> } = {}) {
  const log: { sql: string; values: readonly unknown[] }[] = [];
  const tx = {
    query: async (sql: string, values: readonly unknown[]) => {
      log.push({ sql, values });
      if (sql.includes('AS problems')) return { rows: [{ problems: 0 }] };
      if (sql.includes('INSERT INTO public.users')) {
        const [team, names, emails] = values as [string, string[], string[]];
        return { rows: names.map((name, i) => {
          const row = { id: U(100 + i), name, email: emails[i], role: 'member', team_id: team, is_active: true };
          return o.stored ? o.stored(row) : row;
        }) };
      }
      if (sql.includes('FROM public.teams t WHERE')) return { rows: o.team === null ? [] : [o.team ?? { id: TEAM, name: 'Team 1' }] };
      if (sql.includes('count(*)::int AS n ')) return { rows: [{ n: o.active ?? 0 }] };
      if (sql.includes('name_key')) return { rows: o.existing ?? [] };
      throw new Error(`unexpected SQL: ${sql}`);
    },
  } as unknown as TxClient;
  return { tx, log, wrote: () => log.some((l) => /\b(INSERT|UPDATE|DELETE)\b(?! OF)/.test(l.sql.replace('FOR UPDATE', ''))) };
}
const preview = (tx: TxClient, text: string, actor = admin) => previewMemberImport(tx, actor, { teamId: TEAM, csv: text, fileName: 'm.csv' });
const commit = (tx: TxClient, text: string, token: string, actor = admin) => commitMemberImport(tx, actor, { teamId: TEAM, csv: text, fileName: 'm.csv', token });

describe('member file: columns', () => {
  it('the template is the header only, and is itself readable', () => {
    expect(memberImportTemplate()).toBe(`${UTF8_BOM}name,email\r\n`);
  });

  it('accepts aliases in any order (a Google Form export), and lists the other columns as ignored', () => {
    const f = parseMemberFile(csv('Timestamp,Email Address,Full Name,Phone', `1,${mail(1)},Asha K,98`));
    expect(f.mapped.map((m) => m.column)).toEqual(['email', 'name']);
    expect(f.ignored).toEqual(['Timestamp', 'Phone']);
    expect(f.rows[0]).toMatchObject({ line: 2, name: 'Asha K', email: mail(1), errors: [], warnings: [] });
  });

  it.each([
    ['a missing column', csv('name', 'A'), 'missing_columns'],
    ['two email columns', csv('name,email,mail id', 'A,b,c'), 'duplicate_column'],
    ['a header only', csv('name,email'), 'no_rows'],
    ['blank rows only', csv('name,email', ',', ' , '), 'no_rows'],
    ['an empty file', '', 'empty_file'],
    ['a malformed file', csv('name,email', '"A,b'), 'malformed_csv'],
    ['mis-decoded text', csv('name,email', `Ren\uFFFD,${mail(1)}`), 'invalid_encoding'],
    ['more than 5,000 rows', `name,email\n${'A,b\n'.repeat(5001)}`, 'too_many_rows'],
  ])('refuses %s for the whole file', (_l, text, code) => {
    expect(() => parseMemberFile(text)).toThrow(expect.objectContaining({ code, statusCode: 422 }));
  });

  it('5,000 rows are still read (the limit is the contact import\'s)', () => {
    expect(parseMemberFile(people(5000)).rows).toHaveLength(5000);
  });

  it('skips the empty rows Excel leaves, and keeps the line numbers people see', () => {
    const f = parseMemberFile(csv('name,email', ',', `A,${mail(1)}`, ',,', `B,${mail(2)}`));
    expect(f.rows.map((r) => r.line)).toEqual([3, 5]);
  });
});

describe('member file: names', () => {
  it.each([
    ['René D’Souza', 'René D’Souza'],
    ['  T   Synthetic  Person ', 'T Synthetic Person'],
    ['க\u0BCD\u200Cஷ தமிழ்', 'க\u0BCD\u200Cஷ தமிழ்'],
    ['राहुल शर्मा', 'राहुल शर्मा'],
    ['Rene\u0301', 'René'],
    ['A. B. Kumar-Rao', 'A. B. Kumar-Rao'],
  ])('keeps %j as %j', (raw, stored) => {
    const r = parseMemberFile(csv('name,email', `${raw},${mail(1)}`)).rows[0]!;
    expect([r.name, r.errors]).toEqual([stored, []]);
  });

  it.each([
    ['', 'required'], ['   ', 'required'], ['12345', 'invalid_name'], ['=HYPERLINK(1)', 'invalid_name'], ['@sum', 'invalid_name'],
    [mail(9), 'invalid_name'], ['A\u202EB', 'invalid_character'], ['A\u200BB', 'invalid_character'], ['A\u0007B', 'invalid_character'],
    ['x'.repeat(151), 'too_long'],
  ])('refuses %j (%s)', (raw, code) => {
    const r = parseMemberFile(csv('name,email', `${raw},${mail(1)}`)).rows[0]!;
    expect([r.name, codes(r.errors), r.errors[0]!.field]).toEqual([null, [code], 'name']);
  });

  it('the same name twice is a warning, not an error', () => {
    const f = parseMemberFile(csv('name,email', `Asha K,${mail(1)}`, `asha  k,${mail(2)}`));
    expect(f.rows.map((r) => [codes(r.errors), codes(r.warnings)])).toEqual([[[], []], [[], ['repeated_name']]]);
    expect(f.rows[1]!.warnings[0]!.message).toContain('line 2');
  });
});

describe('member file: emails', () => {
  it('trims and lower-cases', () => {
    expect(parseMemberFile(csv('name,email', 'A, 2024CS0001@SVCE.AC.IN ')).rows[0]).toMatchObject({ email: mail(1), errors: [] });
  });

  it.each([
    ['', 'required'], ['asha', 'invalid_email'], ['a b@svce.ac.in', 'invalid_email'],
    ['asha@gmail.com', 'not_svce_email'], ['asha@svce.ac.in.evil.com', 'not_svce_email'], ['asha@cse.svce.ac.in', 'not_svce_email'],
    ['a@b@svce.ac.in', 'invalid_email'], ['2024cs\u200B0001@svce.ac.in', 'invalid_character'],
  ])('refuses %j (%s)', (raw, code) => {
    const r = parseMemberFile(csv('name,email', `A,${raw}`)).rows[0]!;
    expect([r.email, codes(r.errors), r.errors[0]!.field]).toEqual([null, [code], 'email']);
  });

  it('a repeated email is an error on the later row, whatever its capitals', () => {
    const f = parseMemberFile(csv('name,email', `A,${mail(1)}`, `B,${mail(1).toUpperCase()}`));
    expect(f.rows.map((r) => codes(r.errors))).toEqual([[], ['duplicate_in_file']]);
    expect(f.rows[1]!.errors[0]!.message).toContain('line 2');
  });

  it('an unusual SVCE address is only a warning', () => {
    const r = parseMemberFile(csv('name,email', 'A,asha.k@svce.ac.in')).rows[0]!;
    expect([codes(r.errors), codes(r.warnings)]).toEqual([[], ['unusual_email']]);
  });
});

describe('member file: other columns', () => {
  it.each(['ED', 'admin', 'Executive Director', '1'])('a role of %j is refused, never ignored', (role) => {
    expect(codes(parseMemberFile(csv('name,email,role', `A,${mail(1)},${role}`)).rows[0]!.errors)).toEqual(['role_not_allowed']);
  });
  it.each(['', 'member', ' Member '])('a role of %j is fine', (role) => {
    expect(parseMemberFile(csv('name,email,role', `A,${mail(1)},${role}`)).rows[0]!.errors).toEqual([]);
  });
  it('an unquoted comma that shifts the columns is reported', () => {
    expect(codes(parseMemberFile(csv('email,name', `${mail(1)},Kumar, Asha`)).rows[0]!.errors)).toEqual(['extra_cells']);
  });
  it('reports every problem of a row at once', () => {
    expect(codes(parseMemberFile(csv('name,email,role', ',x,ed')).rows[0]!.errors)).toEqual(['required', 'invalid_email', 'role_not_allowed']);
  });
});

describe('request bodies', () => {
  const body = { teamId: TEAM, csv: 'x', fileName: 'C:\\files\\m.csv' };
  it('takes only the team, the file and the token; a role or user id is refused', () => {
    expect(MemberImportPreviewBody.parse(body).fileName).toBe('m.csv');
    for (const extra of [{ role: 'admin' }, { isActive: true }, { userId: U(1) }]) {
      expect(MemberImportPreviewBody.safeParse({ ...body, ...extra }).success).toBe(false);
    }
    expect(MemberImportPreviewBody.safeParse({ ...body, teamId: 'Team 1' }).success).toBe(false);
    expect(MemberImportCommitBody.safeParse(body).success).toBe(false);
    expect(MemberImportPreviewBody.safeParse({ ...body, csv: 'x'.repeat(3_000_001) }).success).toBe(false);
  });
});

describe('preview', () => {
  it('EDs and members are refused before anything is read', async () => {
    for (const actor of [ed, member]) {
      const { tx, log } = fakeTx();
      expect(await codeOf(preview(tx, people(1), actor))).toBe('403 forbidden');
      expect(await codeOf(commit(tx, people(1), '0'.repeat(64), actor))).toBe('403 forbidden');
      expect(log).toHaveLength(0);
    }
  });

  it('a clean file for an empty team can be imported; nothing is written or locked', async () => {
    const { tx, log, wrote } = fakeTx();
    const p = await preview(tx, people(14));
    expect(p).toMatchObject({ canImport: true, fileErrors: [], totals: { rows: 14, ready: 14, withErrors: 0, withWarnings: 0 }, team: { name: 'Team 1', activeMembers: 0, capacity: 14 } });
    expect(wrote()).toBe(false);
    expect(log.some((l) => l.sql.includes('FOR UPDATE'))).toBe(false);
  });

  it('people already in HRDB are errors that say who they are, for any role, team or state', async () => {
    const base = { name_key: null, is_active: true, team_id: null, team_name: null };
    const { tx } = fakeTx({ existing: [
      { ...base, email: mail(1), role: 'admin' },
      { ...base, email: mail(2), role: 'ed', team_id: U(32), team_name: 'Team 2' },
      { ...base, email: mail(3), role: 'member', team_id: TEAM, team_name: 'Team 1', is_active: false },
    ] });
    const p = await preview(tx, people(4));
    expect(p.rows.map((r) => codes(r.errors))).toEqual([['already_in_hrdb'], ['already_in_hrdb'], ['already_in_hrdb'], []]);
    expect(p.rows.map((r) => r.errors[0]?.message ?? '')).toEqual([
      expect.stringContaining('an admin;'), expect.stringContaining('an ED of Team 2;'), expect.stringContaining('a member of this team (deactivated);'), '',
    ]);
    expect(p).toMatchObject({ canImport: false, totals: { rows: 4, ready: 1, withErrors: 3 } });
  });

  it('a known name under another email is a warning', async () => {
    const { tx } = fakeTx({ existing: [{ email: mail(99), name_key: 'person a0', role: 'member', is_active: true, team_id: null, team_name: null }] });
    const p = await preview(tx, people(1));
    expect([p.canImport, codes(p.rows[0]!.warnings)]).toEqual([true, ['name_in_hrdb']]);
  });

  it('a team column must name the chosen team (capitals and spaces aside); blank is fine', async () => {
    const { tx } = fakeTx();
    const p = await preview(tx, csv('name,email,team', `A,${mail(1)}, team  1`, `B,${mail(2)},Team 2`, `C,${mail(3)},`));
    expect(p.rows.map((r) => codes(r.errors))).toEqual([[], ['team_mismatch'], []]);
  });

  it.each([[0, 14, true], [0, 15, false], [10, 4, true], [10, 5, false], [14, 1, false]])(
    'a team with %i members and a file of %i: allowed = %s', async (active, n, allowed) => {
      const p = await preview(fakeTx({ active }).tx, people(n));
      expect([p.canImport, codes(p.fileErrors)]).toEqual([allowed, allowed ? [] : ['team_full']]);
    });

  it('an unknown team is refused', async () => {
    expect(await codeOf(preview(fakeTx({ team: null }).tx, people(1)))).toBe('422 invalid_team');
  });
});

describe('commit', () => {
  const tokenFor = async (text: string) => (await preview(fakeTx().tx, text)).token;

  it('locks the team, then writes one INSERT whose role is fixed in the SQL', async () => {
    const text = people(3);
    const { tx, log } = fakeTx({ active: 2 });
    const r = await commit(tx, text, await tokenFor(text));
    expect(r).toMatchObject({ added: 3, team: { activeMembers: 5 } });
    const writes = log.filter((l) => /^\s*(INSERT|UPDATE|DELETE)/.test(l.sql));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.sql).toContain("'member'::public.user_role");
    expect(writes[0]!.sql).not.toMatch(/ON CONFLICT/);
    expect(writes[0]!.values).toEqual([TEAM, ['Person A0', 'Person B1', 'Person C2'], [mail(1), mail(2), mail(3)]]);
    expect(log[0]!.sql).toContain('FOR UPDATE');
  });

  it.each([
    ['a changed file', people(2), {}, '409 import_changed'],
    ['a team that filled up', people(3), { active: 12 }, '409 import_has_errors'],
    ['somebody added meanwhile', people(3), { existing: [{ email: mail(2), name_key: null, role: 'member', is_active: true, team_id: null, team_name: null }] }, '409 import_has_errors'],
  ])('refuses %s and writes nothing', async (_l, text, state, expected) => {
    const { tx, wrote } = fakeTx(state);
    expect(await codeOf(commit(tx, text, await tokenFor(people(3))))).toBe(expected);
    expect(wrote()).toBe(false);
  });

  it('one bad row refuses the whole file even with its own valid token', async () => {
    const text = csv('name,email', `A,${mail(1)}`, 'B,b@gmail.com');
    const { tx, wrote } = fakeTx();
    expect(await codeOf(commit(tx, text, await tokenFor(text)))).toBe('409 import_has_errors');
    expect(wrote()).toBe(false);
  });

  it('a token is bound to the team', async () => {
    const other = await previewMemberImport(fakeTx({ team: { id: U(32), name: 'Team 2' } }).tx, admin, { teamId: U(32), csv: people(1), fileName: 'm.csv' });
    expect(await codeOf(commit(fakeTx().tx, people(1), other.token))).toBe('409 import_changed');
  });

  it.each([{ role: 'ed' }, { role: 'admin' }, { team_id: U(32) }, { is_active: false }])(
    'throws (so everything rolls back) if a stored row came back as %j', async (wrong) => {
      const text = people(2);
      await expect(commit(fakeTx({ stored: (r) => ({ ...r, ...wrong }) }).tx, text, await tokenFor(text))).rejects.toThrow('member import');
    });
});

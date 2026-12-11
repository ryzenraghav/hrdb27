/**
 * B5 stage 5: dashboard query validation, IST date arithmetic, response schema, and the service's
 * statement count and single date reference, without a database (a recording stand-in for the
 * transaction). Counting itself is checked against PostgreSQL in test/e2e/authz.e2e.test.ts.
 */
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../src/authz/actor.js';
import type { TxClient } from '../../src/db/transaction.js';
import { addDays, daysBetween, isIsoDate, TODAY_IST } from '../../src/lib/istDate.js';
import {
  DASHBOARD_SQL,
  DashboardQuery,
  DashboardResponse,
  fullByStatus,
  getDashboard,
  resolvePeriod,
} from '../../src/modules/dashboard/dashboard.service.js';

const U1 = '00000000-0000-4000-8000-000000000001';
const T1 = '00000000-0000-4000-8000-000000000011';

describe('IST date arithmetic', () => {
  it('rolls over month, year and leap-day boundaries', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-01-01', -6)).toBe('2026-12-26');
    expect(addDays('2027-03-01', -6)).toBe('2027-02-23');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
    expect(daysBetween('2026-01-01', '2027-01-02')).toBe(366);
  });

  it('accepts only real calendar dates', () => {
    expect(isIsoDate('2028-02-29')).toBe(true);
    for (const bad of ['2027-02-29', '2026-13-01', '2026-1-1', 'today', '2026-12-31T00:00:00Z']) expect(isIsoDate(bad), bad).toBe(false);
    expect(() => addDays('nope', 1)).toThrow();
  });

  it('today comes from the database clock in Asia/Kolkata', () => {
    expect(TODAY_IST).toBe(`(now() AT TIME ZONE 'Asia/Kolkata')::date`);
  });
});

describe('DashboardQuery', () => {
  it('takes no parameters by default, or both dates', () => {
    expect(DashboardQuery.parse({})).toEqual({});
    expect(DashboardQuery.parse({ from: '2026-12-01', to: '2026-12-31' })).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });

  it.each([
    ['only from', { from: '2026-12-01' }],
    ['only to', { to: '2026-12-01' }],
    ['from after to', { from: '2026-12-02', to: '2026-12-01' }],
    ['more than 366 days', { from: '2026-01-01', to: '2027-01-03' }],
    ['an impossible date', { from: '2026-02-30', to: '2026-03-01' }],
    ['a scope parameter', { scope: 'all' }],
    ['a team parameter', { teamId: T1 }],
    ['a user parameter', { userId: U1 }],
    ['a date override', { today: '2026-01-01' }],
  ])('refuses %s', (_l, query) => {
    expect(DashboardQuery.safeParse(query).success).toBe(false);
  });
});

describe('resolvePeriod', () => {
  it('defaults to the last 7 days including today, across month and year ends', () => {
    expect(resolvePeriod('2026-12-31', {})).toEqual({ from: '2026-12-25', to: '2026-12-31' });
    expect(resolvePeriod('2027-01-01', {})).toEqual({ from: '2026-12-26', to: '2027-01-01' });
    expect(resolvePeriod('2027-03-01', {})).toEqual({ from: '2027-02-23', to: '2027-03-01' });
    expect(resolvePeriod('2027-03-01', { from: '2026-01-01', to: '2026-01-31' })).toEqual({ from: '2026-01-01', to: '2026-01-31' });
  });
});

describe('DashboardResponse', () => {
  const base = {
    scope: 'own', asOf: '2026-12-11', period: { from: '2026-12-05', to: '2026-12-11' },
    contacts: { total: 0, byStatus: fullByStatus({}), followUps: { overdue: 0, dueToday: 0, next7Days: 0, unscheduled: 0 }, addedInPeriod: 0 },
  };

  it('fills every one of the ten statuses with zero', () => {
    expect(Object.keys(fullByStatus({ 'Email sent': 2 }))).toHaveLength(10);
    expect(fullByStatus({ 'Email sent': 2 })['Email sent']).toBe(2);
    expect(fullByStatus({ 'Email sent': 2 }).Blacklisted).toBe(0);
  });

  it('drops undeclared fields at every level', () => {
    const out = DashboardResponse.parse({
      ...base, userId: U1, teamId: T1,
      contacts: { ...base.contacts, ownerIds: [U1], byStatus: { ...base.contacts.byStatus, Unknown: 4 } },
    });
    expect(Object.keys(out).sort()).toEqual(['asOf', 'contacts', 'period', 'scope']);
    expect(Object.keys(out.contacts).sort()).toEqual(['addedInPeriod', 'byStatus', 'followUps', 'total']);
    expect(Object.keys(out.contacts.byStatus)).toHaveLength(10);
  });

  it('refuses a missing status count or a negative number rather than send it', () => {
    const { Blacklisted: _omit, ...nine } = base.contacts.byStatus;
    void _omit;
    expect(DashboardResponse.safeParse({ ...base, contacts: { ...base.contacts, byStatus: nine } }).success).toBe(false);
    expect(DashboardResponse.safeParse({ ...base, contacts: { ...base.contacts, total: -1 } }).success).toBe(false);
  });
});

describe('getDashboard (statements and date reference)', () => {
  const row = {
    total: 3, overdue: 1, due_today: 1, next7: 0, unscheduled: 1, added: 2, by_status: { 'Email sent': 3 },
    members: [{ id: U1, name: 'A', role: 'member', isActive: true, total: 3, overdue: 1, byStatus: { 'Email sent': 3 } }],
    teams: [{ id: T1, name: 'T', activeMembers: 1, total: 3, overdue: 1, addedInPeriod: 2 }],
    no_team: 0,
  };
  function recordingTx(today = '2026-12-31') {
    const calls: { text: string; values: readonly unknown[] }[] = [];
    const tx = {
      query: async (text: string, values: readonly unknown[]) => {
        calls.push({ text, values });
        return { rows: text === DASHBOARD_SQL ? [row] : [{ today }], rowCount: 1 };
      },
    } as unknown as TxClient;
    return { tx, calls };
  }
  const actor = (role: Actor['role']): Actor => ({ userId: U1, role, teamId: role === 'admin' ? null : T1 });

  it('reads today once, then passes that one date to a single aggregate statement', async () => {
    const { tx, calls } = recordingTx('2026-12-31');
    const d = await getDashboard(tx, actor('member'), {});
    expect(calls).toHaveLength(2);
    expect(calls[0]!.text).toContain(TODAY_IST);
    expect(calls[1]!.text).toBe(DASHBOARD_SQL);
    expect(calls[1]!.values).toEqual(['2026-12-31', '2026-12-25', '2026-12-31', 'member']);
    expect(d.asOf).toBe('2026-12-31');
    expect(DASHBOARD_SQL).not.toMatch(/now\(\)|current_date|localtimestamp/i); // no second clock inside the aggregate
  });

  it('the same number of statements whatever the role or data (no N+1)', async () => {
    for (const role of ['member', 'ed', 'admin'] as const) {
      const { tx, calls } = recordingTx();
      await getDashboard(tx, actor(role), {});
      expect(calls, role).toHaveLength(2);
    }
  });

  it('shapes the response by role: members get no team or system sections', async () => {
    const m = await getDashboard(recordingTx().tx, actor('member'), {});
    expect(Object.keys(m).sort()).toEqual(['asOf', 'contacts', 'period', 'scope']);
    const e = await getDashboard(recordingTx().tx, actor('ed'), {});
    expect(Object.keys(e).sort()).toEqual(['asOf', 'contacts', 'period', 'scope', 'team']);
    expect(e.team!.members[0]!.byStatus.Blacklisted).toBe(0);
    const a = await getDashboard(recordingTx().tx, actor('admin'), {});
    expect(Object.keys(a).sort()).toEqual(['asOf', 'contacts', 'noTeam', 'period', 'scope', 'teams']);
    expect([m.scope, e.scope, a.scope]).toEqual(['own', 'team', 'all']);
  });

  it('a code-only date override skips the clock read; an invalid one is refused', async () => {
    const { tx, calls } = recordingTx();
    expect((await getDashboard(tx, actor('member'), {}, { today: '2027-01-01' })).period).toEqual({ from: '2026-12-26', to: '2027-01-01' });
    expect(calls).toHaveLength(1);
    await expect(getDashboard(recordingTx().tx, actor('member'), {}, { today: '2027-02-30' })).rejects.toThrow();
  });

  it('the aggregate binds every value; role-specific sections use the database identity', () => {
    expect(DASHBOARD_SQL).toContain('public.current_app_team_id()');
    expect(DASHBOARD_SQL).not.toMatch(/\$[5-9]/);
  });
});

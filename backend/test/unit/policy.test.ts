/**
 * The B4 authorization policy and request schemas, without a database. The same rules are enforced
 * again by PostgreSQL (tests/db, test/e2e/authz.e2e.test.ts); these tests pin the backend's half.
 */
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../src/authz/actor.js';
import {
  assertCan,
  assertContactOwner,
  assertEditableContactFields,
  assertUploadRecipient,
  can,
  editableContactFields,
  type Action,
  type UserFacts,
} from '../../src/authz/policy.js';
import { ForbiddenError, UnprocessableError } from '../../src/lib/httpErrors.js';
import {
  ContactCreateBody,
  ContactReassignBody,
  MemberContactPatchBody,
  StaffContactPatchBody,
  contactPatchBodyFor,
} from '../../src/modules/contacts/contacts.schemas.js';
import { historyActorLabel } from '../../src/modules/contacts/contacts.service.js';
import { UploadCreateBody } from '../../src/modules/uploads/uploads.service.js';
import { UserCreateBody, UserPatchBody } from '../../src/modules/users/users.service.js';
import { TeamCreateBody } from '../../src/modules/teams/teams.service.js';

const TEAM_A = '11111111-0000-4000-8000-0000000000a1';
const TEAM_B = '11111111-0000-4000-8000-0000000000b1';
const member: Actor = { userId: '11111111-0000-4000-8000-000000000001', role: 'member', teamId: TEAM_A };
const ed: Actor = { userId: '11111111-0000-4000-8000-000000000002', role: 'ed', teamId: TEAM_A };
const edNoTeam: Actor = { userId: '11111111-0000-4000-8000-000000000003', role: 'ed', teamId: null };
const admin: Actor = { userId: '11111111-0000-4000-8000-000000000004', role: 'admin', teamId: null };

const user = (over: Partial<UserFacts> = {}): UserFacts => ({
  id: '11111111-0000-4000-8000-000000000099', role: 'member', teamId: TEAM_A, isActive: true, ...over,
});

describe('capabilities by role', () => {
  const table: [Action, boolean, boolean, boolean][] = [
    // action,               member, ed,    admin
    ['contact.read', true, true, true],
    ['contact.create', true, true, true],
    ['contact.update', true, true, true],
    ['contact.reassign', false, true, true],
    ['contact.history.read', true, true, true],
    ['upload.read', true, true, true],
    ['upload.create', false, true, true],
    ['pitch.read', true, true, true],
    ['pitch.write', false, false, true], // Phase 2 decision: admins only (EDs read)
    ['user.read', true, true, true],
    ['user.manage', false, false, true],
    ['team.read', true, true, true],
    ['team.manage', false, false, true],
  ];
  it.each(table)('%s: member=%s ed=%s admin=%s', (action, m, e, a) => {
    expect([can(member, action), can(ed, action), can(admin, action)]).toEqual([m, e, a]);
  });
  it('assertCan throws a 403 for a refused action', () => {
    expect(() => assertCan(member, 'user.manage')).toThrow(ForbiddenError);
    expect(() => assertCan(admin, 'user.manage')).not.toThrow();
  });
});

describe('C2: contact fields a member may edit', () => {
  it('members: only status, follow-up date, notes, interview mode, HR count, transport, internship, address', () => {
    expect([...editableContactFields('member')].sort()).toEqual(
      ['address', 'followUpDate', 'hrCount', 'internship', 'interviewMode', 'notes', 'status', 'transport'],
    );
  });
  it.each(['hrName', 'company', 'phone', 'email'])('a member cannot change %s (403 field_not_editable)', (f) => {
    expect(() => assertEditableContactFields(member, ['status', f])).toThrow(expect.objectContaining({ statusCode: 403, code: 'field_not_editable' }));
  });
  it('EDs and admins can change the identifying fields too', () => {
    for (const a of [ed, admin]) expect(() => assertEditableContactFields(a, ['hrName', 'company', 'phone', 'email', 'status'])).not.toThrow();
  });
  it('the member schema refuses identifying fields; the staff schema accepts them', () => {
    expect(MemberContactPatchBody.safeParse({ version: 1, hrName: 'X' }).success).toBe(false);
    expect(MemberContactPatchBody.safeParse({ version: 1, phone: '9876543210' }).success).toBe(false);
    expect(MemberContactPatchBody.safeParse({ version: 1, status: 'Email sent', notes: 'ok' }).success).toBe(true);
    expect(StaffContactPatchBody.safeParse({ version: 1, hrName: 'X', company: 'Y' }).success).toBe(true);
    expect(contactPatchBodyFor('member')).toBe(MemberContactPatchBody);
    expect(contactPatchBodyFor('ed')).toBe(StaffContactPatchBody);
  });
  it('no patch schema accepts ownership or attribution fields', () => {
    for (const key of ['ownerId', 'owner_id', 'createdBy', 'created_by', 'updatedAt', 'id', 'role', 'teamId']) {
      expect(StaffContactPatchBody.safeParse({ version: 1, status: 'Email sent', [key]: member.userId }).success).toBe(false);
      expect(MemberContactPatchBody.safeParse({ version: 1, status: 'Email sent', [key]: member.userId }).success).toBe(false);
    }
  });
  it('an empty patch is refused', () => {
    expect(MemberContactPatchBody.safeParse({}).success).toBe(false);
    expect(StaffContactPatchBody.safeParse({}).success).toBe(false);
    // version alone changes nothing (D-3)
    expect(MemberContactPatchBody.safeParse({ version: 1 }).success).toBe(false);
    expect(StaffContactPatchBody.safeParse({ version: 1 }).success).toBe(false);
  });
});

describe('C1/C3: who may own a contact', () => {
  it('member: may create only for themselves', () => {
    expect(() => assertContactOwner(member, user({ id: member.userId }), 'create')).not.toThrow();
    expect(() => assertContactOwner(member, user(), 'create')).toThrow(expect.objectContaining({ statusCode: 403, code: 'owner_not_allowed' }));
    expect(() => assertContactOwner(member, null, 'create')).toThrow(ForbiddenError);
  });
  it('member: may never reassign, not even to themselves', () => {
    expect(() => assertContactOwner(member, user({ id: member.userId }), 'reassign')).toThrow(ForbiddenError);
  });
  it('ED: an active member of their own team', () => {
    for (const mode of ['create', 'reassign'] as const) expect(() => assertContactOwner(ed, user(), mode)).not.toThrow();
  });
  it.each([
    ['themselves', user({ id: ed.userId, role: 'ed' })],
    ['another ED', user({ role: 'ed' })],
    ['an admin', user({ role: 'admin', teamId: null })],
    ['a member of another team', user({ teamId: TEAM_B })],
    ['a member with no team', user({ teamId: null })],
    ['an inactive member of their team', user({ isActive: false })],
    ['a user they cannot see', null],
  ])('ED: never %s (422 invalid_owner)', (_label, target) => {
    for (const mode of ['create', 'reassign'] as const) {
      expect(() => assertContactOwner(ed, target, mode)).toThrow(expect.objectContaining({ statusCode: 422, code: 'invalid_owner' }));
    }
  });
  it('ED without a team cannot assign to anyone', () => {
    expect(() => assertContactOwner(edNoTeam, user({ teamId: null }), 'create')).toThrow(UnprocessableError);
  });
  it('admin: any active member or ED, never an inactive user or an admin', () => {
    expect(() => assertContactOwner(admin, user(), 'create')).not.toThrow();
    expect(() => assertContactOwner(admin, user({ role: 'ed', teamId: TEAM_B }), 'reassign')).not.toThrow();
    expect(() => assertContactOwner(admin, user({ isActive: false }), 'create')).toThrow(UnprocessableError);
    expect(() => assertContactOwner(admin, user({ role: 'admin' }), 'create')).toThrow(UnprocessableError);
    expect(() => assertContactOwner(admin, null, 'create')).toThrow(UnprocessableError);
  });
});

describe('upload recipients (C5: records are create/read only)', () => {
  it('members cannot record uploads', () => {
    expect(() => assertUploadRecipient(member, user({ id: member.userId }))).toThrow(ForbiddenError);
  });
  it('ED: active members of their own team only', () => {
    expect(() => assertUploadRecipient(ed, user())).not.toThrow();
    expect(() => assertUploadRecipient(ed, user({ teamId: TEAM_B }))).toThrow(UnprocessableError);
    expect(() => assertUploadRecipient(ed, user({ isActive: false }))).toThrow(UnprocessableError);
    expect(() => assertUploadRecipient(ed, user({ id: ed.userId, role: 'ed' }))).toThrow(UnprocessableError);
  });
  it('admin: any active member or ED', () => {
    expect(() => assertUploadRecipient(admin, user({ role: 'ed' }))).not.toThrow();
    expect(() => assertUploadRecipient(admin, user({ isActive: false }))).toThrow(UnprocessableError);
  });
  it('the body takes no uploader or timestamp, and the counts must add up', () => {
    const ok = { fileName: 'a.csv', forMemberId: member.userId, rowsTotal: 3, rowsAdded: 2, rowsSkipped: 1 };
    expect(UploadCreateBody.safeParse(ok).success).toBe(true);
    expect(UploadCreateBody.safeParse({ ...ok, uploadedBy: admin.userId }).success).toBe(false);
    expect(UploadCreateBody.safeParse({ ...ok, createdAt: '2026-01-01' }).success).toBe(false);
    expect(UploadCreateBody.safeParse({ ...ok, rowsAdded: 3 }).success).toBe(false);
  });
});

describe('request bodies never carry identity', () => {
  const create = { hrName: 'H', company: 'C', phone: '9876543210' };
  it.each(['createdBy', 'created_by', 'owner_id', 'userId', 'role', 'teamId', 'id', 'createdAt'])('contact create refuses %s', (key) => {
    expect(ContactCreateBody.safeParse({ ...create, [key]: member.userId }).success).toBe(false);
  });
  it('contact create accepts ownerId (checked against the actor later) and normalises email', () => {
    const parsed = ContactCreateBody.parse({ ...create, ownerId: member.userId, email: '  HR@Example.COM ' });
    expect(parsed.email).toBe('hr@example.com');
  });
  it('reassignment takes only ownerId', () => {
    expect(ContactReassignBody.safeParse({ ownerId: member.userId, changedBy: admin.userId }).success).toBe(false);
  });
  it('users: no google_sub, id or created_at; @svce.ac.in emails only', () => {
    const ok = { name: 'N', email: 'New.User@SVCE.ac.in' };
    expect(UserCreateBody.parse(ok).email).toBe('new.user@svce.ac.in');
    expect(UserCreateBody.safeParse({ ...ok, googleSub: 'x' }).success).toBe(false);
    expect(UserCreateBody.safeParse({ ...ok, id: member.userId }).success).toBe(false);
    expect(UserCreateBody.safeParse({ ...ok, email: 'someone@gmail.com' }).success).toBe(false);
    expect(UserPatchBody.safeParse({ google_sub: 'x' }).success).toBe(false);
    expect(UserPatchBody.safeParse({}).success).toBe(false);
  });
  it('teams: name and ED only', () => {
    expect(TeamCreateBody.safeParse({ name: 'T', edId: ed.userId, memberIds: [] }).success).toBe(false);
  });
});

describe('C10: history attribution labels', () => {
  const visible = { name: 'Asha', email: 'asha@svce.ac.in', role: 'ed' as const };
  it('the viewer themselves is "You"', () => {
    expect(historyActorLabel(member, member.userId, null)).toEqual({ kind: 'you', id: member.userId, label: 'You', role: 'member' });
  });
  it('a user the viewer may read is named', () => {
    expect(historyActorLabel(ed, '11111111-0000-4000-8000-000000000077', visible)).toEqual({ kind: 'user', id: '11111111-0000-4000-8000-000000000077', label: 'Asha', role: 'ed' });
  });
  it('a user the viewer may not read is a role label, with no name, email or id', () => {
    const label = historyActorLabel(member, ed.userId, null);
    expect(label).toEqual({ kind: 'restricted', id: null, label: 'Team lead or admin' });
    expect(JSON.stringify(label)).not.toContain(ed.userId);
    expect(historyActorLabel(ed, admin.userId, null).label).toBe('Admin or another team');
  });
  it('a deleted user or system change is "Former user or system"', () => {
    expect(historyActorLabel(member, null, null).kind).toBe('unknown');
  });
});

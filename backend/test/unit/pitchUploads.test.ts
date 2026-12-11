/**
 * B5 stage 4: HR pitch and upload response schemas, the upload list query, and the shared C10
 * label, without a database. Visibility is RLS and is tested end to end in authz.e2e.test.ts.
 */
import { describe, expect, it } from 'vitest';
import type { Actor } from '../../src/authz/actor.js';
import { actorLabel, ActorRef, visibleFacts } from '../../src/authz/labels.js';
import { PitchSectionResponse } from '../../src/modules/pitch/pitch.service.js';
import { MAX_UPLOAD_PAGE_SIZE, UploadListQuery, UploadResponse } from '../../src/modules/uploads/uploads.service.js';

const U1 = '00000000-0000-4000-8000-000000000001';
const U2 = '00000000-0000-4000-8000-000000000002';
const member: Actor = { userId: U1, role: 'member', teamId: U2 };
const ed: Actor = { userId: U2, role: 'ed', teamId: U2 };

describe('UploadListQuery', () => {
  it('has safe defaults and accepts the documented filters', () => {
    expect(UploadListQuery.parse({})).toEqual({ page: 1, pageSize: 50 });
    expect(UploadListQuery.parse({ forMemberId: U1, from: '2025-03-01', to: '2025-03-01', page: '2', pageSize: '100' }))
      .toEqual({ forMemberId: U1, from: '2025-03-01', to: '2025-03-01', page: 2, pageSize: 100 });
  });

  it.each([
    ['a page size over the maximum', { pageSize: String(MAX_UPLOAD_PAGE_SIZE + 1) }],
    ['page 0', { page: '0' }],
    ['a malformed forMemberId', { forMemberId: 'x' }],
    ['an impossible date', { from: '2025-02-30' }],
    ['from after to', { from: '2025-03-02', to: '2025-03-01' }],
    ['an uploader filter', { uploadedBy: U1 }],
    ['B4 limit', { limit: '5' }],
  ])('refuses %s', (_l, query) => {
    expect(UploadListQuery.safeParse(query).success).toBe(false);
  });
});

describe('UploadResponse', () => {
  const upload = {
    id: U1, fileName: 'a.csv', rowsTotal: 3, rowsAdded: 2, rowsSkipped: 1, createdAt: '2026-12-11T00:00:00.000Z',
    uploadedBy: null, uploader: { kind: 'restricted', id: null, label: 'Team lead or admin' },
    forMemberId: U1, forMember: { kind: 'you', id: U1, label: 'You', role: 'member' },
  };

  it('drops undeclared fields, including raw columns and joined user details', () => {
    const out = UploadResponse.parse({ ...upload, uploaded_by: U2, for_member_id: U1, ub_email: 'ed@svce.ac.in', google_sub: 'g' });
    expect(Object.keys(out).sort()).toEqual(['createdAt', 'fileName', 'forMember', 'forMemberId', 'id', 'rowsAdded', 'rowsSkipped', 'rowsTotal', 'uploadedBy', 'uploader']);
  });

  it('allows no recipient, but never a restricted label with an id', () => {
    expect(UploadResponse.safeParse({ ...upload, forMemberId: null, forMember: null }).success).toBe(true);
    expect(UploadResponse.safeParse({ ...upload, uploader: { kind: 'restricted', id: U2, label: 'x' } }).success).toBe(false);
  });
});

describe('PitchSectionResponse', () => {
  it('drops updated_by and any other undeclared field', () => {
    const out = PitchSectionResponse.parse({
      id: U1, sectionTitle: 'Intro', body: 'Hi', displayOrder: 0, updatedAt: '2026-12-11T00:00:00.000Z', updatedBy: U2, updated_by: U2,
    });
    expect(Object.keys(out).sort()).toEqual(['body', 'displayOrder', 'id', 'sectionTitle', 'updatedAt']);
  });
});

describe('actorLabel (C10)', () => {
  it('names the viewer and readable users with their id; others get a role label and no id', () => {
    expect(actorLabel(member, U1, null)).toEqual({ kind: 'you', id: U1, label: 'You', role: 'member' });
    expect(actorLabel(ed, U1, visibleFacts('m@svce.ac.in', 'member', null))).toEqual({ kind: 'user', id: U1, label: 'm@svce.ac.in', role: 'member' });
    expect(actorLabel(member, U2, visibleFacts(null, null, null))).toEqual({ kind: 'restricted', id: null, label: 'Team lead or admin' });
    expect(actorLabel(ed, U1, null)).toEqual({ kind: 'restricted', id: null, label: 'Admin or another team' });
    expect(actorLabel(ed, null, null)).toEqual({ kind: 'unknown', id: null, label: 'Former user or system' });
    for (const l of [actorLabel(member, U2, null), actorLabel(ed, null, null)]) expect(ActorRef.safeParse(l).success).toBe(true);
  });
});

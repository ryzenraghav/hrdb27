/**
 * The generated OpenAPI document (B5 stages 2-3): paths live under /api (D1), the list query
 * parameters and allowlists are published, and every contact, user and team route declares a
 * response schema (D8) that names no internal field. No database is contacted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { DbPool } from '../../src/db/pool.js';
import { unitConfig } from '../helpers/config.js';

const pool = { connect: vi.fn(), end: vi.fn(async () => undefined), on: vi.fn() } as unknown as DbPool;

type Op = { parameters?: { name: string; in: string; schema: Record<string, unknown> }[]; responses?: Record<string, { content?: Record<string, { schema: unknown }> }> };
let app: App;
let doc: { paths: Record<string, Record<string, Op>> };

beforeAll(async () => {
  app = await buildApp({ config: unitConfig(), pool });
  const res = await app.inject({ method: 'GET', url: '/docs/json' });
  expect(res.statusCode).toBe(200);
  doc = res.json();
});
afterAll(async () => {
  await app.close();
});

describe('OpenAPI: contacts', () => {
  it('publishes data routes under /api only; /auth and /health stay at the root', () => {
    const paths = Object.keys(doc.paths);
    expect(paths).toEqual(expect.arrayContaining([
      '/api/contacts', '/api/contacts/{id}', '/api/contacts/{id}/history', '/api/contacts/{id}/reassign',
      '/api/hr-pitch', '/api/hr-pitch/{id}', '/health', '/health/ready',
    ]));
    for (const p of paths) {
      expect(p, p).toMatch(/^\/(api|auth|health)(\/|$)/);
      expect(p).not.toMatch(/^\/api\/pitch/);
    }
  });

  it('documents the list query: search, filters, sort allowlist and page limits', () => {
    const params = doc.paths['/api/contacts']!.get!.parameters!;
    const byName = Object.fromEntries(params.map((p) => [p.name, p]));
    expect(Object.keys(byName).sort()).toEqual([
      'company', 'followUp', 'followUpFrom', 'followUpTo', 'internship', 'interviewMode', 'order', 'ownerId',
      'page', 'pageSize', 'q', 'sort', 'status', 'teamId',
    ]);
    expect(params.every((p) => p.in === 'query')).toBe(true);
    expect(byName.sort!.schema).toMatchObject({ enum: ['updatedAt', 'createdAt', 'followUpDate', 'hrName', 'company', 'status'] });
    expect(byName.pageSize!.schema).toMatchObject({ maximum: 100, minimum: 1 });
  });

  it.each([
    ['/api/contacts', 'get', '200'],
    ['/api/contacts', 'post', '201'],
    ['/api/contacts/{id}', 'get', '200'],
    ['/api/contacts/{id}', 'patch', '200'],
    ['/api/contacts/{id}/history', 'get', '200'],
    ['/api/contacts/{id}/reassign', 'post', '200'],
  ])('%s %s declares a %s response schema without internal fields', (path, method, status) => {
    const schema = doc.paths[path]![method]!.responses?.[status]?.content?.['application/json']?.schema;
    expect(schema, `${method} ${path}`).toBeDefined();
    const text = JSON.stringify(schema);
    expect(text).not.toMatch(/google_?sub|owner_id|created_by|creator_email|password|token|hash/i);
  });
});

describe('OpenAPI: users and teams', () => {
  it('documents the user list query', () => {
    const params = doc.paths['/api/users']!.get!.parameters!;
    expect(params.map((p) => p.name).sort()).toEqual(['isActive', 'page', 'pageSize', 'q', 'role', 'teamId']);
    expect(params.find((p) => p.name === 'pageSize')!.schema).toMatchObject({ maximum: 200, minimum: 1 });
  });

  it.each([
    ['/api/users', 'get', '200'], ['/api/users', 'post', '201'], ['/api/users/{id}', 'get', '200'], ['/api/users/{id}', 'patch', '200'],
    ['/api/teams', 'get', '200'], ['/api/teams', 'post', '201'], ['/api/teams/{id}', 'get', '200'], ['/api/teams/{id}', 'patch', '200'],
    ['/api/admin-replacements', 'post', '200'],
  ])('%s %s declares a %s response schema without internal fields', (path, method, status) => {
    const schema = doc.paths[path]![method]!.responses?.[status]?.content?.['application/json']?.schema;
    expect(schema, `${method} ${path}`).toBeDefined();
    expect(JSON.stringify(schema)).not.toMatch(/google_?sub|session|token|hash|password|ed_email/i);
  });
});

describe('OpenAPI: HR pitch and uploads', () => {
  it('documents the upload list query', () => {
    const params = doc.paths['/api/uploads']!.get!.parameters!;
    expect(params.map((p) => p.name).sort()).toEqual(['forMemberId', 'from', 'page', 'pageSize', 'to']);
    expect(params.find((p) => p.name === 'pageSize')!.schema).toMatchObject({ maximum: 100, minimum: 1 });
  });

  it.each([
    ['/api/hr-pitch', 'get', '200'], ['/api/hr-pitch', 'post', '201'], ['/api/hr-pitch/{id}', 'patch', '200'],
    ['/api/uploads', 'get', '200'], ['/api/uploads', 'post', '201'], ['/api/uploads/{id}', 'get', '200'],
  ])('%s %s declares a %s response schema without internal fields', (path, method, status) => {
    const schema = doc.paths[path]![method]!.responses?.[status]?.content?.['application/json']?.schema;
    expect(schema, `${method} ${path}`).toBeDefined();
    expect(JSON.stringify(schema)).not.toMatch(/google_?sub|session|token|hash|password|updated_?by|uploaded_by|for_member_id/i);
  });

  it('DELETE /api/hr-pitch/{id} documents its 204', () => {
    expect(doc.paths['/api/hr-pitch/{id}']!.delete!.responses).toHaveProperty('204');
  });
});

describe('OpenAPI: dashboard', () => {
  it('documents the dashboard query and a response schema without internal fields', () => {
    const op = doc.paths['/api/dashboard']!.get!;
    expect(op.parameters!.map((p) => p.name).sort()).toEqual(['from', 'to']);
    const schema = op.responses?.['200']?.content?.['application/json']?.schema;
    expect(schema).toBeDefined();
    expect(JSON.stringify(schema)).not.toMatch(/google_?sub|session|token|hash|password|owner_id|team_id/i);
  });
});

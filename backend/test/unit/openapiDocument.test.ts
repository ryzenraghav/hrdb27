/**
 * B5 Stage 6 (decision D8): the generated OpenAPI document as a whole.
 *  - it is a valid OpenAPI document (@apidevtools/swagger-parser: structure, $refs, schemas);
 *  - every registered route is documented and every documented operation is a registered route;
 *  - tags, security requirements (session cookie; plus CSRF on state-changing requests) and error
 *    responses match how each route is actually guarded;
 *  - no internal database structure or sensitive auth field appears anywhere in it.
 * No database is contacted.
 */
import SwaggerParser from '@apidevtools/swagger-parser';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import type { DbPool } from '../../src/db/pool.js';
import { API_TAGS } from '../../src/plugins/swagger.js';
import { unitConfig } from '../helpers/config.js';

const pool = { connect: vi.fn(), end: vi.fn(async () => undefined), on: vi.fn() } as unknown as DbPool;

interface Response { description?: string; content?: Record<string, { schema: Record<string, unknown> }> }
interface Operation {
  tags?: string[];
  summary?: string;
  security?: Record<string, string[]>[];
  parameters?: { name: string; in: string }[];
  requestBody?: unknown;
  responses: Record<string, Response>;
}
interface Doc {
  openapi: string;
  tags: { name: string }[];
  components: { securitySchemes: Record<string, { type: string; in: string; name: string }> };
  paths: Record<string, Record<string, Operation>>;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
/** Routes that exist only to serve the documentation itself. */
const isDocsRoute = (url: string) => url === '/docs' || url.startsWith('/docs/');
const toOpenApiPath = (url: string) => url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');

let app: App;
let doc: Doc;
let operations: { key: string; method: string; path: string; op: Operation }[];

beforeAll(async () => {
  app = await buildApp({ config: unitConfig(), pool });
  const res = await app.inject({ method: 'GET', url: '/docs/json' });
  expect(res.statusCode).toBe(200);
  doc = res.json();
  operations = Object.entries(doc.paths).flatMap(([path, ops]) =>
    Object.entries(ops)
      .filter(([m]) => (METHODS as readonly string[]).includes(m))
      .map(([method, op]) => ({ key: `${method.toUpperCase()} ${path}`, method, path, op })),
  );
});
afterAll(async () => {
  await app.close();
});

describe('OpenAPI document: validity', () => {
  it('is a valid OpenAPI 3.1 document (swagger-parser: structure, schemas, $refs)', async () => {
    expect(doc.openapi).toBe('3.1.0');
    // validate() dereferences, so pass a copy; it throws on any structural or $ref error.
    await expect(SwaggerParser.validate(structuredClone(doc) as never)).resolves.toBeTruthy();
  });

  it('every $ref resolves to a component that exists', () => {
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1]!);
    for (const ref of refs) {
      expect(ref, ref).toMatch(/^#\/components\/schemas\//);
      const name = ref.slice('#/components/schemas/'.length);
      expect((doc.components as unknown as { schemas?: Record<string, unknown> }).schemas?.[name], ref).toBeDefined();
    }
  });

  it('the validation test really fails on an invalid document', async () => {
    const broken = structuredClone(doc) as unknown as { paths: Record<string, Record<string, { responses: unknown }>> };
    broken.paths['/api/contacts']!.get!.responses = { 200: { $ref: '#/components/schemas/DoesNotExist' } };
    await expect(SwaggerParser.validate(broken as never)).rejects.toThrow();
  });
});

describe('OpenAPI document: route coverage', () => {
  it('documents exactly the registered routes (HEAD and the docs UI aside)', () => {
    const registered = app
      .registeredRoutes()
      .filter((r) => r.method !== 'HEAD' && !isDocsRoute(r.url))
      .map((r) => `${r.method} ${toOpenApiPath(r.url)}`)
      .sort();
    const documented = operations.map((o) => o.key).sort();
    expect(documented).toEqual(registered);
    // 28 + POST /api/admin-replacements (Q-18, 2026-12-12) + 10 Stage 4 routes (deleted list, delete,
    // restore, transfer preview and commit, export, import template, preview and commit, audit log).
    // 39 + 3 member import routes (template, preview, commit).
    expect(documented).toHaveLength(42);
  });

  it('every registered route outside the docs UI is accounted for (nothing hidden)', () => {
    const all = app.registeredRoutes().filter((r) => !isDocsRoute(r.url));
    for (const r of all) {
      if (r.method === 'HEAD') {
        expect(all.some((g) => g.method === 'GET' && g.url === r.url), r.url).toBe(true);
        continue;
      }
      expect(doc.paths[toOpenApiPath(r.url)]?.[r.method.toLowerCase()], `${r.method} ${r.url}`).toBeDefined();
    }
  });

  it('no obsolete path remains (pitch moved to /api/hr-pitch; data only under /api)', () => {
    for (const path of Object.keys(doc.paths)) {
      expect(path).toMatch(/^\/(api|auth|health)(\/|$)/);
      expect(path).not.toMatch(/^\/(api\/)?pitch/);
      expect(path).not.toMatch(/^\/(contacts|users|teams|uploads|dashboard)/);
    }
  });
});

describe('OpenAPI document: tags, summaries and security', () => {
  it('declares every tag it uses and uses every tag it declares', () => {
    const declared = doc.tags.map((t) => t.name);
    expect(declared).toEqual(API_TAGS.map((t) => t.name));
    const used = new Set(operations.flatMap((o) => o.op.tags ?? []));
    expect([...used].sort()).toEqual([...declared].sort());
    for (const { key, op } of operations) {
      expect(op.tags, key).toHaveLength(1);
      expect(op.summary, key).toBeTruthy();
    }
  });

  it('tags follow the path: /api/<area> -> <area>; /auth -> auth; /health -> health', () => {
    const expected: Record<string, string> = {
      contacts: 'contacts', users: 'users', teams: 'teams', 'hr-pitch': 'pitch', uploads: 'uploads', dashboard: 'dashboard',
      'admin-replacements': 'users', 'audit-log': 'audit',
    };
    for (const { key, path, op } of operations) {
      const [first, second] = path.split('/').filter(Boolean);
      const tag = first === 'api' ? expected[second!] : first;
      expect(op.tags![0], key).toBe(tag);
    }
  });

  it('declares the cookie session and the CSRF header as security schemes', () => {
    const schemes = doc.components.securitySchemes;
    expect(schemes.sessionCookie).toMatchObject({ type: 'apiKey', in: 'cookie', name: unitConfig().auth.cookieName });
    expect(schemes.csrfToken).toMatchObject({ type: 'apiKey', in: 'header', name: 'X-CSRF-Token' });
  });

  it('health and sign-in need no session; logout accepts none or a session with CSRF', () => {
    for (const key of ['GET /health', 'GET /health/ready', 'POST /auth/google']) {
      expect(operations.find((o) => o.key === key)!.op.security, key).toBeUndefined();
    }
    expect(operations.find((o) => o.key === 'POST /auth/logout')!.op.security).toEqual([{}, { sessionCookie: [], csrfToken: [] }]);
  });

  it('every other route needs the session; state-changing ones also need the CSRF header', () => {
    const open = new Set(['GET /health', 'GET /health/ready', 'POST /auth/google', 'POST /auth/logout']);
    for (const { key, method, op } of operations) {
      if (open.has(key)) continue;
      const expected = method === 'get' ? { sessionCookie: [] } : { sessionCookie: [], csrfToken: [] };
      expect(op.security, key).toEqual([expected]);
    }
  });
});

describe('OpenAPI document: responses', () => {
  const errorSchemaOf = (r: Response | undefined) => r?.content?.['application/json']?.schema as { properties?: { error?: { properties?: Record<string, unknown> } } } | undefined;

  it('every operation has a 2xx response with a description, and every response is described', () => {
    for (const { key, op } of operations) {
      const statuses = Object.keys(op.responses);
      expect(statuses.some((s) => s.startsWith('2')), key).toBe(true);
      for (const [status, r] of Object.entries(op.responses)) expect(r.description, `${key} ${status}`).toBeTruthy();
    }
  });

  it('204 responses carry no body', () => {
    const empty = operations.filter((o) => o.op.responses['204'] !== undefined).map((o) => o.key).sort();
    expect(empty).toEqual(['DELETE /api/hr-pitch/{id}', 'POST /auth/logout']);
    for (const key of empty) {
      const r = operations.find((o) => o.key === key)!.op.responses['204']!;
      expect(r.content, key).toBeUndefined();
    }
  });

  it('every non-2xx response uses the error envelope', () => {
    for (const { key, op } of operations) {
      for (const [status, r] of Object.entries(op.responses)) {
        if (status.startsWith('2')) continue;
        if (key === 'GET /health/ready' && status === '503') continue; // readiness reports its own body
        const props = errorSchemaOf(r)?.properties?.error?.properties;
        expect(props, `${key} ${status}`).toBeDefined();
        expect(Object.keys(props!), `${key} ${status}`).toEqual(expect.arrayContaining(['code', 'message']));
      }
    }
  });

  it('protected routes document 401; state-changing routes document 403; :id routes document 404; inputs document 400', () => {
    const open = new Set(['GET /health', 'GET /health/ready', 'POST /auth/google', 'POST /auth/logout']);
    for (const { key, method, path, op } of operations) {
      const statuses = Object.keys(op.responses);
      if (!open.has(key)) expect(statuses, key).toContain('401');
      if (method !== 'get') expect(statuses, key).toContain('403');
      if (path.includes('{id}')) expect(statuses, key).toContain('404');
      if (op.parameters?.length || op.requestBody !== undefined) expect(statuses, key).toContain('400');
      expect(statuses, key).toContain('500');
    }
  });

  it('every write documents the business errors its service can return', () => {
    const byKey = Object.fromEntries(operations.map((o) => [o.key, Object.keys(o.op.responses)]));
    expect(byKey['POST /api/contacts']).toEqual(expect.arrayContaining(['403', '409', '422']));
    expect(byKey['PATCH /api/contacts/{id}']).toEqual(expect.arrayContaining(['403', '409', '422']));
    expect(byKey['POST /api/contacts/{id}/reassign']).toEqual(expect.arrayContaining(['403', '422']));
    expect(byKey['POST /api/users']).toEqual(expect.arrayContaining(['403', '409']));
    expect(byKey['PATCH /api/users/{id}']).toEqual(expect.arrayContaining(['403', '409']));
    expect(byKey['POST /api/users/import/preview']).toEqual(expect.arrayContaining(['403', '422', '429']));
    expect(byKey['POST /api/users/import']).toEqual(expect.arrayContaining(['403', '409', '422', '429']));
    expect(byKey['POST /api/teams']).toEqual(expect.arrayContaining(['403', '409', '422']));
    expect(byKey['POST /api/hr-pitch']).toEqual(expect.arrayContaining(['403', '409']));
    expect(byKey['POST /api/uploads']).toEqual(expect.arrayContaining(['403', '422']));
    expect(byKey['POST /api/admin-replacements']).toEqual(expect.arrayContaining(['403', '404', '409', '422']));
    const patchUser = operations.find((o) => o.key === 'PATCH /api/users/{id}')!.op.responses['409']!.description!;
    expect(patchUser).toMatch(/team_full/);
    expect(patchUser).toMatch(/email_change_linked_account/);
    expect(patchUser).toMatch(/admin_replacement_required/);
    const replace = operations.find((o) => o.key === 'POST /api/admin-replacements')!.op.responses['409']!.description!;
    expect(replace).toMatch(/not_an_active_admin/);
    expect(replace).toMatch(/admin_invariant/);
  });

  it('paginated lists document the page envelope', () => {
    for (const path of ['/api/contacts', '/api/users', '/api/uploads']) {
      const schema = doc.paths[path]!.get!.responses['200']!.content!['application/json']!.schema as {
        required?: string[]; properties: { page: { required: string[] } };
      };
      expect(schema.required, path).toEqual(expect.arrayContaining(['items', 'page']));
      expect(schema.properties.page.required.sort(), path).toEqual(['page', 'pageSize', 'total', 'totalPages']);
    }
  });

  it('documents the dashboard date semantics (IST today, overdue strictly before today)', () => {
    const op = doc.paths['/api/dashboard']!.get!;
    const text = JSON.stringify(op);
    expect(text).toMatch(/Asia\/Kolkata/);
    expect(text).toMatch(/before asOf, whatever the status/);
    expect(text).toMatch(/not counted as overdue/);
  });
});

describe('OpenAPI document: no internal or sensitive detail', () => {
  it('names no database column, auth internal or secret', () => {
    const text = JSON.stringify(doc).toLowerCase();
    for (const word of [
      'google_sub', 'googlesub', 'token_hash', 'tokenhash', 'sessionid', 'session_id', 'password', 'secret',
      'owner_id', 'created_by', 'changed_by', 'uploaded_by"', 'for_member_id', 'is_active', 'hrdb_auth', 'app.user_id',
      'rls', 'postgres', 'pg_', 'database_url', 'select ', 'insert ',
    ]) {
      expect(text.includes(word), word).toBe(false);
    }
  });
});

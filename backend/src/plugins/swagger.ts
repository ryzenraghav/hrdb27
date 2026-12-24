import type { FastifyInstance, RouteOptions } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { jsonSchemaTransform, jsonSchemaTransformObject } from 'fastify-type-provider-zod';

/**
 * OpenAPI document generated from the routes' Zod schemas (B5, decision D8).
 * Served at /docs (UI) and /docs/json. Enabled by default outside production (ENABLE_API_DOCS).
 *
 * Documentation only: the transform below adds each operation's security requirement and its
 * standard error responses to the DOCUMENT. It never changes what a route does or sends; runtime
 * replies are still serialised only through the schemas the routes declare.
 */

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export const API_TAGS = [
  { name: 'health', description: 'Liveness and readiness. No session needed.' },
  { name: 'auth', description: 'Google sign-in and the cookie session.' },
  { name: 'contacts', description: 'HR contacts. Member: own; ED: their team; admin: all.' },
  { name: 'users', description: 'Users. Member: self; ED: their team; admin: all. Only admins write.' },
  { name: 'teams', description: 'Teams. Member and ED: their own team; admin: all. Only admins write.' },
  { name: 'pitch', description: 'HR pitch sections. Everyone reads; only admins write.' },
  { name: 'uploads', description: 'Upload records. Create and read only; CSV imports are under contacts.' },
  { name: 'dashboard', description: 'Role-scoped contact statistics.' },
  { name: 'audit', description: 'The administrative audit log. Admins only; append-only.' },
] as const;

const DESCRIPTION = `HR contact database for FORESE, SVCE.

**Authentication.** Sign in with \`POST /auth/google\` (a Google ID token for a pre-registered @svce.ac.in user). The server sets an HttpOnly, SameSite=Strict session cookie and returns a \`csrfToken\`. Identity, role and team always come from that server-side session; no request field, query parameter or header can set them.

**State-changing requests** (POST, PATCH, DELETE) must send an allowed \`Origin\` header (otherwise 403 \`origin_not_allowed\`) and, when signed in, the \`X-CSRF-Token\` header with the \`csrfToken\` from sign-in or \`GET /auth/session\` (otherwise 403 \`csrf_failed\`).

**Errors** always have the form \`{"error":{"code":"…","message":"…","details":…}}\`. \`details\` appears only on 400 \`validation_failed\`. 5xx responses never include internal details. A record that does not exist and one the caller may not see are both 404 \`not_found\`.

**Paginated lists** (\`/api/contacts\`, \`/api/users\`, \`/api/uploads\`) return \`{"items":[…],"page":{"page","pageSize","total","totalPages"}}\`; the total and the page are read in one statement. \`/api/teams\`, \`/api/hr-pitch\` and contact history return \`{"items":[…]}\`.

**Dates.** "Today" is the current date in Asia/Kolkata (IST). Overdue means a follow-up date before today, whatever the status; due today is not overdue.

**People** on a record (creator, history author, uploader, recipient) are named, with their id, only when the caller may read that user; otherwise they are a role label with \`id: null\`.`;

const ERROR_SCHEMA = {
  type: 'object',
  required: ['error'],
  additionalProperties: false,
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message'],
      additionalProperties: false,
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        details: { description: 'Only on 400 validation_failed: the failing paths and messages.' },
      },
    },
  },
} as const;

const errorResponse = (description: string) => ({ ...ERROR_SCHEMA, description });

/**
 * Errors specific to a route beyond the standard ones (400 validation, 401 session, 403 origin
 * and CSRF, 404 for an :id route, 500). Keyed by "METHOD /full/url". Each entry is a code the
 * route's service, policy or the database mapping (db/pgErrors.ts) can actually return.
 */
export const ROUTE_ERRORS: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  'POST /auth/google': {
    401: '`invalid_google_token`: the Google ID token is invalid or expired',
    403: '`origin_not_allowed`, `email_not_verified`, `domain_not_allowed` (not @svce.ac.in), `not_registered`, `account_inactive`, `account_link_conflict`',
    503: '`auth_not_configured` (no GOOGLE_CLIENT_ID), `google_unavailable` (Google keys unreachable)',
  },
  'GET /auth/session': { 401: '`unauthenticated`: no valid session' },
  'POST /auth/logout': { 403: '`origin_not_allowed`, or `csrf_failed` when a valid session is presented without its CSRF token' },
  'POST /auth/logout-all': { 401: '`unauthenticated`: no valid session', 403: '`origin_not_allowed` or `csrf_failed`' },
  'POST /api/contacts': {
    403: '`owner_not_allowed` (a member named another owner, C1), `blacklist_admin_only` (Q-3: only an admin creates a Blacklisted contact), or `forbidden` (refused by the database)',
    409: '`duplicate_contact` (same phone or email, C7; phones are compared in their canonical 10-digit form)',
    422: '`owner_required`, `invalid_owner` (C3 owner rules), or a database value rule (`invalid_value`, `invalid_phone`, `value_too_long`, `invalid_reference`)',
  },
  'PATCH /api/contacts/:id': {
    403: '`field_not_editable` (C2: a member changed a field reserved to EDs and admins), `blacklist_admin_only` (Q-3: only an admin sets or clears Blacklisted), or `forbidden`',
    409: '`version_conflict` (the contact changed since the client read `version`: reload, then edit again; nothing was saved), or `duplicate_contact`',
    422: '`nothing_to_change`, or a database value rule',
  },
  'POST /api/contacts/:id/reassign': {
    403: '`forbidden` (members cannot reassign, C3)',
    422: '`invalid_owner` (C3: an ED reassigns only to active members of their own team)',
  },
  'POST /api/users': {
    403: '`forbidden` (admins only)',
    409: '`email_taken`, `ed_team_inconsistent` (C4), `team_full` (14 active members), `admin_replacement_required` (Q-18: admins are appointed only by replacement)',
    422: 'a database value rule',
  },
  'GET /api/users/import/template': { 403: '`forbidden` (admins only)' },
  'POST /api/users/import/preview': {
    403: '`forbidden` (admins only)',
    422: '`invalid_team`, `malformed_csv`, `too_many_rows` (5,000), `too_many_columns`, `field_too_long`, `empty_file`, `no_rows`, `duplicate_column`, `missing_columns`, `invalid_encoding`',
    429: '`rate_limited` (Q-27)',
  },
  'POST /api/users/import': {
    403: '`forbidden` (admins only)',
    409: '`import_changed` (the file or team changed since the preview), `import_has_errors` (a row or the file has an error now), or `email_taken` / `team_full` (the database refused, e.g. another admin was faster). Nobody was added',
    422: 'as for the preview',
    429: '`rate_limited` (Q-27)',
  },
  'PATCH /api/users/:id': {
    403: '`forbidden` (admins only), `cannot_demote_self`',
    409: '`email_taken`, `email_change_linked_account` (C9), `ed_locked`, `ed_team_inconsistent` (C4), `team_full`, `admin_replacement_required` (Q-18: an admin cannot be demoted, deactivated, promoted or reactivated on their own), `owner_has_contacts` (Q-15: a user who owns contacts, deleted ones included, is deactivated only by a handover with `deactivateFrom`), `admin_invariant` (the database refused: exactly two active admins)',
    422: 'a database value rule',
  },
  'POST /api/admin-replacements': {
    403: '`forbidden` (admins only), `cannot_demote_self` (the other admin must replace you)',
    404: '`not_found` (either user)',
    409: '`not_an_active_admin`, `invalid_replacement` (must be an active member, or an active ED who leads no team), `admin_invariant` (the database refused: exactly two active admins)',
    422: '`invalid_replacement` (the same user twice)',
  },
  'POST /api/teams': {
    403: '`forbidden` (admins only)',
    409: '`team_name_taken`, `ed_already_assigned`, `ed_team_inconsistent` (C4)',
    422: '`invalid_team_ed`',
  },
  'PATCH /api/teams/:id': {
    403: '`forbidden` (admins only)',
    409: '`team_name_taken`, `ed_already_assigned`, `ed_team_inconsistent` (C4)',
    422: '`invalid_team_ed`',
  },
  'POST /api/hr-pitch': { 403: '`forbidden` (admins only)', 409: '`pitch_section_exists`' },
  'PATCH /api/hr-pitch/:id': { 403: '`forbidden` (admins only)', 409: '`pitch_section_exists`' },
  'DELETE /api/hr-pitch/:id': { 403: '`forbidden` (admins only)' },
  'GET /api/contacts/deleted': { 403: '`forbidden` (admins only)' },
  'POST /api/contacts/:id/delete': {
    403: '`forbidden` (members cannot delete)',
    409: '`version_conflict` (reload, then delete again), `blacklisted_not_deletable` (Q-4)',
    422: '`invalid_value` (the database refused the reason)',
  },
  'POST /api/contacts/:id/restore': {
    403: '`forbidden` (admins only)',
    409: '`restore_conflict` (an active contact has the same phone or email; the contact stays deleted)',
  },
  'POST /api/contacts/transfers/preview': {
    403: '`forbidden` (members cannot transfer; a handover is admin only)',
    404: '`contacts_not_found` (a selected contact is missing, deleted or outside your team), `not_found` (the previous owner)',
    422: '`invalid_owner` (C3), `already_owner`, `same_owner`, `nothing_to_transfer` (the person owns no contacts, deleted ones included), `too_many_contacts`',
  },
  'POST /api/contacts/transfers': {
    403: '`forbidden`, `cannot_demote_self`, or a refusal from deactivating the previous owner',
    404: '`contacts_not_found`, `not_found`',
    409: '`transfer_stale` (something changed since the preview; nothing moved), `ed_locked`, `admin_replacement_required` (deactivating a team ED or an admin), `owner_has_contacts` (only if a contact was given to the person meanwhile)',
    422: '`invalid_owner`, `already_owner`, `same_owner`, `nothing_to_transfer`, `too_many_contacts`, `reason_required` (Q-13)',
  },
  'POST /api/contacts/export': {
    403: '`forbidden` (members cannot export), `export_scope` (an ED exports only their own team)',
    404: '`not_found` (the team)',
    422: '`team_required`, `export_too_large`',
  },
  'POST /api/contacts/import/preview': {
    403: '`forbidden`, `recipient_not_allowed` (a member imports only for themselves)',
    422: '`recipient_required`, `invalid_recipient`, `malformed_csv`, `too_many_rows` (5,000), `too_many_columns`, `field_too_long`, `empty_file`, `no_rows`, `duplicate_column`, `missing_columns`, `invalid_encoding` (the text is not UTF-8 or was damaged by a conversion, QA-01)',
    429: '`rate_limited` (Q-27)',
  },
  'POST /api/contacts/import': {
    403: '`forbidden`, `recipient_not_allowed`',
    409: '`import_changed` (the file or recipient changed since the preview), `import_key_used`',
    422: 'as for the preview',
    429: '`rate_limited` (Q-27)',
  },
  'GET /api/audit-log': { 403: '`forbidden` (admins only)' },
  'POST /api/uploads': {
    403: '`forbidden` (EDs and admins only)',
    422: '`invalid_recipient` (an active member of the ED\'s own team; for admins an active member or ED)',
  },
};

type Guard = 'required' | 'optional' | 'none';

function hooksOf(route: RouteOptions): unknown[] {
  return [route.onRequest, route.preHandler].flat().filter((h) => h !== undefined);
}

export async function registerApiDocs(app: FastifyInstance, opts: { cookieName: string }): Promise<void> {
  const guardOf = (route: RouteOptions): Guard => {
    const hooks = hooksOf(route);
    if (hooks.includes(app.requireAuth)) return 'required';
    if (hooks.includes(app.optionalAuth)) return 'optional';
    return 'none';
  };

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: { title: 'HRDB API', version: '0.1.0', description: DESCRIPTION },
      tags: [...API_TAGS],
      components: {
        securitySchemes: {
          sessionCookie: {
            type: 'apiKey',
            in: 'cookie',
            name: opts.cookieName,
            description: 'HttpOnly session cookie set by POST /auth/google. Resolved server-side on every request (expiry, idle timeout, revocation, active user).',
          },
          csrfToken: {
            type: 'apiKey',
            in: 'header',
            name: 'X-CSRF-Token',
            description: 'The csrfToken from sign-in or GET /auth/session. Required with the session on POST, PATCH and DELETE.',
          },
        },
      },
    },
    transform: (document) => {
      const out = jsonSchemaTransform(document);
      const schema = out.schema as Record<string, unknown>;
      if (schema.hide === true) return out;

      const method = [document.route.method].flat()[0]!.toUpperCase();
      const unsafe = UNSAFE_METHODS.has(method);
      const guard = guardOf(document.route);
      const key = `${method} ${document.url}`;

      if (guard === 'required') schema.security = [unsafe ? { sessionCookie: [], csrfToken: [] } : { sessionCookie: [] }];
      else if (guard === 'optional') schema.security = [{}, { sessionCookie: [], csrfToken: [] }];

      const response = { ...((schema.response as Record<string, Record<string, unknown>> | undefined) ?? {}) };
      // Responses a route declares at run time keep their schema; they only gain a description.
      const add = (status: number, description: string) => {
        const declared = response[status];
        if (declared === undefined) response[status] = errorResponse(description);
        else if (declared.description === undefined) response[status] = { ...declared, description };
      };
      if (response[204] !== undefined && response[204].description === undefined) response[204] = { ...response[204], description: 'No content' };
      if (schema.body !== undefined || schema.querystring !== undefined || schema.params !== undefined) {
        add(400, '`validation_failed`: the request did not match the documented schema (unknown fields and parameters included)');
      }
      if (guard === 'required') add(401, '`unauthenticated`: no valid session (missing, expired, idle, revoked), or `account_inactive`');
      for (const [status, description] of Object.entries(ROUTE_ERRORS[key] ?? {})) {
        const prefixed = Number(status) === 403 && unsafe && guard === 'required' ? `\`origin_not_allowed\`, \`csrf_failed\`, ${description}` : description;
        add(Number(status), prefixed);
      }
      if (unsafe) add(403, guard === 'none' ? '`origin_not_allowed`: missing or unlisted Origin header' : '`origin_not_allowed` or `csrf_failed`');
      if (document.url.includes(':id')) add(404, '`not_found`: no such record, or the caller may not see it');
      add(500, '`internal_error`: nothing internal is included');
      schema.response = response;
      return out;
    },
    // Puts the named Zod schemas (e.g. Liveness, Readiness) into components.schemas, so their $refs
    // resolve. Without it the document had dangling references (found by the Stage 6 validation).
    transformObject: jsonSchemaTransformObject,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
}

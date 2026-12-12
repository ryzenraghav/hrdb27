import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  ContactCreateBody,
  ContactListQuery,
  ContactListResponse,
  ContactReassignBody,
  ContactResponse,
  HistoryListResponse,
  StaffContactPatchBody,
} from './contacts/contacts.schemas.js';
import * as contacts from './contacts/contacts.service.js';
import * as dashboard from './dashboard/dashboard.service.js';
import * as pitch from './pitch/pitch.service.js';
import * as teams from './teams/teams.service.js';
import * as uploads from './uploads/uploads.service.js';
import * as users from './users/users.service.js';

/**
 * Data routes (B4; contacts extended in B5), mounted under /api by app.ts (D1). Every handler:
 *  - requires a session (requireAuth: cookie + CSRF on unsafe methods);
 *  - runs in ONE transaction as the signed-in user, with their role and team loaded from the
 *    database in that transaction (request.withActor), never from the request;
 *  - validates the body with a strict schema (unknown keys such as owner/creator/user ids,
 *    roles or team ids that the route does not take are refused with 400);
 *  - leaves RLS, column grants and the HRDB triggers to enforce the same rules again.
 * Ids in the URL that are not UUIDs, and records the user cannot see, are 404.
 */

const IdParams = z.strictObject({ id: z.string().min(1).max(64) });
const READ = { readOnly: true } as const;

export const apiRoutes: FastifyPluginAsync = async (root) => {
  const app = root.withTypeProvider<ZodTypeProvider>();
  // onRequest, not preHandler: an unauthenticated request is 401 before its body is even validated.
  const auth = { onRequest: app.requireAuth };

  // --- contacts (B5: list with search, filters, sorting and totals; D6 enrichment) ------------
  // Response schemas: the reply is serialised through them, so a field they do not declare is
  // never sent, and a reply that does not match is a 500 with no details (fail closed).
  app.get('/contacts', { ...auth, schema: { summary: "List contacts", description: "Search, filter, sort and page the contacts the caller can see (member: own; ED: their team; admin: all). `q` searches HR name, company and email, and phone digits when it has 3 or more digits; never notes or address. Follow-up windows use today's date in Asia/Kolkata.", tags: ['contacts'], querystring: ContactListQuery, response: { 200: ContactListResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.listContacts(tx, actor, req.query), READ));

  app.get('/contacts/:id', { ...auth, schema: { summary: "Get a contact", description: "404 if it does not exist or the caller may not see it.", tags: ['contacts'], params: IdParams, response: { 200: ContactResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.getContact(tx, actor, req.params.id), READ));

  app.get('/contacts/:id/history', { ...auth, schema: { summary: "A contact's status history", description: "Oldest first. Authors the caller may not read are role labels with no id (C10).", tags: ['contacts'], params: IdParams, response: { 200: HistoryListResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.getContactHistory(tx, actor, req.params.id).then((items) => ({ items })), READ));

  app.post('/contacts', { ...auth, schema: { summary: "Create a contact", description: "C1: a member creates for themselves only. C3: an ED or admin must name `ownerId` (ED: an active member of their own team; admin: an active member or ED). The creator is the session user.", tags: ['contacts'], body: ContactCreateBody, response: { 201: ContactResponse } } }, async (req, reply) =>
    reply.status(201).send(await req.withActor((tx, actor) => contacts.createContact(tx, actor, req.body))));

  // The body schema is the widest one (EDs/admins); the service narrows it to the member fields (C2).
  app.patch('/contacts/:id', { ...auth, schema: { summary: "Edit a contact", description: "C2: members may change status, followUpDate, notes, interviewMode, hrCount, transport, internship and address; EDs and admins may also change hrName, company, phone and email. The owner changes only through reassign.", tags: ['contacts'], params: IdParams, body: StaffContactPatchBody, response: { 200: ContactResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.updateContact(tx, actor, req.params.id, req.body)));

  // D3: reassignment stays a separate POST action.
  app.post('/contacts/:id/reassign', { ...auth, schema: { summary: "Reassign a contact", description: "C3: EDs reassign within their own team to active members (never to themselves or another ED); admins to any active member or ED. Members cannot reassign.", tags: ['contacts'], params: IdParams, body: ContactReassignBody, response: { 200: ContactResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.reassignContact(tx, actor, req.params.id, req.body.ownerId)));

  // --- users (B5 stage 3: filters, pagination, response schemas) -----------------------------
  // Visibility is RLS: member self, ED their team, admin everyone. The response schema has no
  // google_sub, session or credential field, so none can be sent.
  app.get('/users', { ...auth, schema: { summary: "List users", description: "Member: themselves; ED: their team (inactive members included); admin: everyone. Filters only narrow. Fixed order: role (member, ED, admin), name, email, id.", tags: ['users'], querystring: users.UserListQuery, response: { 200: users.UserListResponse } } }, (req) =>
    req.withActor((tx, actor) => users.listUsers(tx, actor, req.query), READ));

  app.get('/users/:id', { ...auth, schema: { summary: "Get a user", description: "404 if it does not exist or the caller may not see it. Never includes the Google subject or any session data.", tags: ['users'], params: IdParams, response: { 200: users.UserResponse } } }, (req) =>
    req.withActor((tx, actor) => users.getUser(tx, actor, req.params.id), READ));

  app.post('/users', { ...auth, schema: { summary: "Create a user (admin)", description: "Pre-registers an @svce.ac.in user. Only members join a team here; an ED joins a team by being made its ED (C4).", tags: ['users'], body: users.UserCreateBody, response: { 201: users.UserResponse } } }, async (req, reply) =>
    reply.status(201).send(await req.withActor((tx, actor) => users.createUser(tx, actor, req.body))));

  app.patch('/users/:id', { ...auth, schema: { summary: "Change a user (admin)", description: "C4: a team's ED cannot be deactivated, demoted or moved here. C9: a linked account's email cannot change. Deactivating a user revokes all their sessions (C8).", tags: ['users'], params: IdParams, body: users.UserPatchBody, response: { 200: users.UserResponse } } }, (req) =>
    req.withActor((tx, actor) => users.updateUser(tx, actor, req.params.id, req.body)));

  app.post('/admin-replacements', { ...auth, schema: { summary: "Replace an admin (admin)", description: "Q-18: HRDB always has exactly two active admins. In ONE transaction the replacement (an active member, or an active ED who leads no team) becomes an admin without a team and the outgoing admin is deactivated (their sessions are revoked, C8). Only the OTHER admin can be replaced. The database checks at commit that exactly two active admins remain; otherwise nothing changes.", tags: ['users'], body: users.AdminReplacementBody, response: { 200: users.AdminReplacementResponse } } }, (req) =>
    req.withActor((tx, actor) => users.replaceAdmin(tx, actor, req.body)));

  // --- teams (B5 stage 3: response schemas; behaviour unchanged) ------------------------------
  app.get('/teams', { ...auth, schema: { summary: "List teams", description: "Member and ED: their own team; admin: all. Members see the ED as a label and `activeMembers: null`.", tags: ['teams'], response: { 200: teams.TeamListResponse } } }, (req) =>
    req.withActor((tx, actor) => teams.listTeams(tx, actor).then((items) => ({ items })), READ));

  app.get('/teams/:id', { ...auth, schema: { summary: "Get a team", description: "404 for any team outside the caller's scope.", tags: ['teams'], params: IdParams, response: { 200: teams.TeamResponse } } }, (req) =>
    req.withActor((tx, actor) => teams.getTeam(tx, actor, req.params.id), READ));

  app.post('/teams', { ...auth, schema: { summary: "Create a team (admin)", description: "Sets the team's ED and the ED's team in one transaction (C4).", tags: ['teams'], body: teams.TeamCreateBody, response: { 201: teams.TeamResponse } } }, async (req, reply) =>
    reply.status(201).send(await req.withActor((tx, actor) => teams.createTeam(tx, actor, req.body))));

  app.patch('/teams/:id', { ...auth, schema: { summary: "Change a team (admin)", description: "Rename, or change the ED; both sides change together or not at all (C4).", tags: ['teams'], params: IdParams, body: teams.TeamPatchBody, response: { 200: teams.TeamResponse } } }, (req) =>
    req.withActor((tx, actor) => teams.updateTeam(tx, actor, req.params.id, req.body)));

  // --- HR pitch -------------------------------------------------------------------------------
  app.get('/hr-pitch', { ...auth, schema: { summary: "Read the HR pitch", description: "All sections, by display order, then title.", tags: ['pitch'], response: { 200: pitch.PitchListResponse } } }, (req) =>
    req.withActor((tx, actor) => pitch.listPitch(tx, actor).then((items) => ({ items })), READ));

  app.post('/hr-pitch', { ...auth, schema: { summary: "Add a pitch section (ED, admin)", description: "The last editor is recorded by the database.", tags: ['pitch'], body: pitch.PitchCreateBody, response: { 201: pitch.PitchSectionResponse } } }, async (req, reply) =>
    reply.status(201).send(await req.withActor((tx, actor) => pitch.createPitch(tx, actor, req.body))));

  app.patch('/hr-pitch/:id', { ...auth, schema: { summary: "Edit a pitch section (ED, admin)", description: "Changes only the fields given.", tags: ['pitch'], params: IdParams, body: pitch.PitchPatchBody, response: { 200: pitch.PitchSectionResponse } } }, (req) =>
    req.withActor((tx, actor) => pitch.updatePitch(tx, actor, req.params.id, req.body)));

  app.delete('/hr-pitch/:id', { ...auth, schema: { summary: "Delete a pitch section (ED, admin)", description: "204 with no body.", tags: ['pitch'], params: IdParams, response: { 204: z.null().describe('No content') } } }, async (req, reply) => {
    await req.withActor((tx, actor) => pitch.deletePitch(tx, actor, req.params.id));
    return reply.status(204).send(null); // Fastify sends no body with a 204
  });

  // --- upload records (create and read only, C5; B5 stage 4: pagination, C10 labels) ----------
  app.get('/uploads', { ...auth, schema: { summary: "Upload history", description: "Member: uploads for them; ED: uploads for their team, and unaddressed uploads by their team; admin: all. Newest first. `from`/`to` are IST calendar days.", tags: ['uploads'], querystring: uploads.UploadListQuery, response: { 200: uploads.UploadListResponse } } }, (req) =>
    req.withActor((tx, actor) => uploads.listUploads(tx, actor, req.query), READ));

  app.get('/uploads/:id', { ...auth, schema: { summary: "Get an upload record", description: "404 if it does not exist or the caller may not see it.", tags: ['uploads'], params: IdParams, response: { 200: uploads.UploadResponse } } }, (req) =>
    req.withActor((tx, actor) => uploads.getUpload(tx, actor, req.params.id), READ));

  // Record only; unchanged from B4 apart from the response labels (D10: no CSV ingestion).
  app.post('/uploads', { ...auth, schema: { summary: "Record an upload (ED, admin)", description: "Records who uploaded a file for whom, with row counts (C5). No file is read and no contact is created; there is no update or delete.", tags: ['uploads'], body: uploads.UploadCreateBody, response: { 201: uploads.UploadResponse } } }, async (req, reply) =>
    reply.status(201).send(await req.withActor((tx, actor) => uploads.createUpload(tx, actor, req.body))));

  // --- dashboard (B5 stage 5): role-scoped aggregates, all counted under RLS --------------------
  app.get('/dashboard', { ...auth, schema: { summary: "Dashboard", description: "Role-scoped counts over the contacts the caller can see, computed on the server. `asOf` is today in Asia/Kolkata, read once per request; every metric uses it. Overdue: follow-up date before asOf, whatever the status. Due today: equal to asOf (never also overdue). Next 7 days: after asOf up to asOf + 7. `addedInPeriod`: created within the IST days from..to (default: the last 7 days including today). EDs also get `team.members`; admins also get `teams` and `noTeam`.", tags: ['dashboard'], querystring: dashboard.DashboardQuery, response: { 200: dashboard.DashboardResponse } } }, (req) =>
    req.withActor((tx, actor) => dashboard.getDashboard(tx, actor, req.query), READ));
};

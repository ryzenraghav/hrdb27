import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { assertCan } from '../authz/policy.js';
import {
  ContactCreateBody,
  ContactListQuery,
  ContactListResponse,
  ContactReassignBody,
  ContactResponse,
  HistoryListResponse,
  StaffContactPatchBody,
} from './contacts/contacts.schemas.js';
import * as audit from './audit/audit.service.js';
import * as contacts from './contacts/contacts.service.js';
import * as exporter from './contacts/export.service.js';
import * as importer from './contacts/import.service.js';
import * as lifecycle from './contacts/lifecycle.service.js';
import * as transfers from './contacts/transfers.service.js';
import * as dashboard from './dashboard/dashboard.service.js';
import * as pitch from './pitch/pitch.service.js';
import * as teams from './teams/teams.service.js';
import * as uploads from './uploads/uploads.service.js';
import * as memberImport from './users/memberImport.service.js';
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
/** Stage 4: the import preview runs the real inserts and is then rolled back. */
const DRY_RUN = { rollback: true } as const;
/** An import carries the file's text in JSON: up to 3,000,000 characters, escaped. */
const IMPORT_BODY_LIMIT = 8 * 1_048_576;
const CsvFileResponse = z.object({
  fileName: z.string(),
  csv: z.string().describe('UTF-8 with a byte-order mark, RFC 4180 quoting, CRLF line ends.'),
  rowCount: z.number().int().min(0),
});

export const apiRoutes: FastifyPluginAsync = async (root) => {
  const app = root.withTypeProvider<ZodTypeProvider>();
  // onRequest, not preHandler: an unauthenticated request is 401 before its body is even validated.
  const auth = { onRequest: app.requireAuth };

  // --- contacts (B5: list with search, filters, sorting and totals; D6 enrichment) ------------
  // Response schemas: the reply is serialised through them, so a field they do not declare is
  // never sent, and a reply that does not match is a 500 with no details (fail closed).
  app.get('/contacts', { ...auth, schema: { summary: "List contacts", description: "Search, filter, sort and page the contacts the caller can see (member: own; ED: their team; admin: all). `q` searches HR name, company and email, and phone digits when it has 3 or more digits; never notes or address. Follow-up windows use today's date in Asia/Kolkata.", tags: ['contacts'], querystring: ContactListQuery, response: { 200: ContactListResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.listContacts(tx, actor, req.query), READ));

  // --- Stage 4: deleted contacts, transfers, export, import (static paths before /contacts/:id) ----
  app.get('/contacts/deleted', { ...auth, schema: { summary: "List deleted contacts (admin)", description: "Q-29: soft-deleted contacts, newest deletion first, with who deleted them and why. Deleted contacts appear in no other list.", tags: ['contacts'], querystring: lifecycle.DeletedListQuery, response: { 200: lifecycle.DeletedListResponse } } }, (req) =>
    req.withActor((tx, actor) => lifecycle.listDeletedContacts(tx, actor, req.query), READ));

  app.post('/contacts/transfers/preview', { ...auth, schema: { summary: "Preview a bulk transfer or handover (ED, admin)", description: "Validates everything and changes nothing. `selected`: the chosen contacts to one new owner (ED: within their team; admin: across teams). `handover` (admin): all of one person's contacts. Returns the affected contacts, whether a reason is required (handover, or any move to another team, Q-13) and a `token` for the commit.", tags: ['contacts'], body: transfers.TransferPreviewBody, response: { 200: transfers.TransferPreviewResponse } } }, (req) =>
    req.withActor((tx, actor) => transfers.previewTransfer(tx, actor, req.body), READ));

  app.post('/contacts/transfers', { ...auth, schema: { summary: "Commit a bulk transfer or handover (ED, admin)", description: "All or nothing. Refused (409 `transfer_stale`, nothing moved) if any contact changed, moved, was added or removed since the preview (Q-14b). Status and follow-up are kept (Q-14); each contact gets a history row and the transfer one audit event. A handover moves all of the person's contacts, including deleted ones (also when they own only deleted ones; `deletedCount`), and may also deactivate them in the same transaction (Q-15); it is refused if any contact would be left with them.", tags: ['contacts'], body: transfers.TransferCommitBody, response: { 200: transfers.TransferCommitResponse } } }, (req) =>
    req.withActor((tx, actor) => transfers.commitTransfer(tx, actor, req.body)));

  app.post('/contacts/export', { ...auth, schema: { summary: "Export contacts as CSV (ED, admin)", description: "R14: an ED exports their own team; an admin all contacts or one team. Members cannot export. Deleted contacts are never included. Admin exports also carry the owner's email and team. Cells that a spreadsheet would run as a formula start with an apostrophe. Every export is recorded in the audit log (scope and row count, not the data).", tags: ['contacts'], body: exporter.ExportBody, response: { 200: CsvFileResponse } } }, (req) =>
    req.withActor((tx, actor) => exporter.exportContacts(tx, actor, req.body)));

  app.get('/contacts/import/template', { ...auth, schema: { summary: "The import template", description: "The CSV header row of the import template. Aliases are also accepted (Q-23).", tags: ['contacts'], response: { 200: CsvFileResponse } } }, () =>
    ({ fileName: 'hrdb-import-template.csv', csv: importer.importTemplate(), rowCount: 0 }));

  app.post('/contacts/import/preview', { ...auth, bodyLimit: IMPORT_BODY_LIMIT, schema: { summary: "Preview a CSV import", description: "Reads and validates the file (at most 5,000 rows), then runs the import in a transaction that is rolled back, so each row's outcome is exactly what a commit would do now: new, invalid (with the column and the rule, never the value), duplicate in the file (the first row wins, Q-24) or already in HRDB (Q-26, nothing about the existing contact). Nothing is saved. Rate-limited per user (Q-27).", tags: ['contacts'], body: importer.ImportPreviewBody, response: { 200: importer.ImportPreviewResponse } } }, async (req) => {
    // Stage 7 (F-09): counted first, in its own committed transaction (the preview is rolled back).
    await importer.takeImportAllowance((fn) => req.withUserTransaction(fn), req.auth?.userId ?? '');
    return req.withActor((tx, actor) => importer.previewImport(tx, actor, req.body), DRY_RUN);
  });

  app.post('/contacts/import', { ...auth, bodyLimit: IMPORT_BODY_LIMIT, schema: { summary: "Commit a CSV import", description: "Imports the valid, new rows and skips the rest (Q-25), in one transaction: if anything unexpected fails, nothing is imported. Send the preview's `token` (a changed file is refused) and an `importKey` generated once per import: a retry of the same file with the same key returns the first result and imports nothing again; the same key with a different file is refused (409 `import_key_conflict`, nothing imported). Records an upload and an audit event. There is no undo (Q-48).", tags: ['contacts'], body: importer.ImportCommitBody, response: { 200: importer.ImportCommitResponse } } }, async (req) => {
    await importer.takeImportAllowance((fn) => req.withUserTransaction(fn), req.auth?.userId ?? '');
    return req.withActor((tx, actor) => importer.commitImport(tx, actor, req.body));
  });

  app.get('/contacts/:id', { ...auth, schema: { summary: "Get a contact", description: "404 if it does not exist or the caller may not see it.", tags: ['contacts'], params: IdParams, response: { 200: ContactResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.getContact(tx, actor, req.params.id), READ));

  app.get('/contacts/:id/history', { ...auth, schema: { summary: "A contact's status history", description: "Oldest first. Authors the caller may not read are role labels with no id (C10).", tags: ['contacts'], params: IdParams, response: { 200: HistoryListResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.getContactHistory(tx, actor, req.params.id).then((items) => ({ items })), READ));

  app.post('/contacts', { ...auth, schema: { summary: "Create a contact", description: "C1: a member creates for themselves only. C3: an ED or admin must name `ownerId` (ED: an active member of their own team; admin: an active member or ED). The creator is the session user.", tags: ['contacts'], body: ContactCreateBody, response: { 201: ContactResponse } } }, async (req, reply) =>
    reply.status(201).send(await req.withActor((tx, actor) => contacts.createContact(tx, actor, req.body))));

  // The body schema is the widest one (EDs/admins); the service narrows it to the member fields (C2).
  app.patch('/contacts/:id', { ...auth, schema: { summary: "Edit a contact", description: "C2: members may change status, followUpDate, notes, interviewMode, hrCount, transport, internship and address; EDs and admins may also change hrName, company, phone and email. The owner changes only through reassign. Send the contact's `version` as last read: if it changed since, nothing is saved and the answer is 409 `version_conflict` (reload, then edit again). Only an admin may set or clear Blacklisted (Q-3).", tags: ['contacts'], params: IdParams, body: StaffContactPatchBody, response: { 200: ContactResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.updateContact(tx, actor, req.params.id, req.body)));

  // D3: reassignment stays a separate POST action.
  app.post('/contacts/:id/reassign', { ...auth, schema: { summary: "Reassign a contact", description: "C3: EDs reassign within their own team to active members (never to themselves or another ED); admins to any active member or ED. Members cannot reassign.", tags: ['contacts'], params: IdParams, body: ContactReassignBody, response: { 200: ContactResponse } } }, (req) =>
    req.withActor((tx, actor) => contacts.reassignContact(tx, actor, req.params.id, req.body.ownerId)));

  app.post('/contacts/:id/delete', { ...auth, schema: { summary: "Delete a contact (ED, admin)", description: "A soft deletion: the contact and its history are kept but hidden from everyone, and its phone and email are free again (Q-5). EDs delete their own team's contacts; admins any. Never a Blacklisted contact (Q-4). A reason is required (Q-50), and the `version` last read (D-3). Recorded in the audit log.", tags: ['contacts'], params: IdParams, body: lifecycle.ContactDeleteBody, response: { 200: lifecycle.ContactDeleteResponse } } }, (req) =>
    req.withActor((tx, actor) => lifecycle.deleteContact(tx, actor, req.params.id, req.body)));

  app.post('/contacts/:id/restore', { ...auth, schema: { summary: "Restore a deleted contact (admin)", description: "Q-5. Refused (409 `restore_conflict`) while an active contact has the same phone or email. Recorded in the audit log. Stage 7: a contact is restored only to an active member or ED; when its old owner is not one any more the restore is refused (409 `restore_owner_inactive`) unless `ownerId` names a new owner, who then receives it in the same step (422 `invalid_owner` if that user cannot own contacts).", tags: ['contacts'], params: IdParams, body: lifecycle.ContactRestoreBody, response: { 200: ContactResponse } } }, (req) =>
    req.withActor((tx, actor) => lifecycle.restoreContact(tx, actor, req.params.id, req.body)));

  // --- audit log (Stage 4, admin) ---------------------------------------------------------------
  app.get('/audit-log', { ...auth, schema: { summary: "Audit log (admin)", description: "Administrative actions, newest first: user, team and pitch changes and contact deletions (written by the database), transfers, handovers, exports, imports and admin replacements. Who and when are stamped by the database. Never contains credentials, sign-in identities or contacts' HR details.", tags: ['audit'], querystring: audit.AuditListQuery, response: { 200: audit.AuditListResponse } } }, (req) =>
    req.withActor((tx, actor) => audit.listAuditEvents(tx, actor, req.query), READ));

  // --- users (B5 stage 3: filters, pagination, response schemas) -----------------------------
  // Visibility is RLS: member self, ED their team, admin everyone. The response schema has no
  // google_sub, session or credential field, so none can be sent.
  app.get('/users', { ...auth, schema: { summary: "List users", description: "Member: themselves; ED: their team (inactive members included); admin: everyone. Filters only narrow. Fixed order: role (member, ED, admin), name, email, id.", tags: ['users'], querystring: users.UserListQuery, response: { 200: users.UserListResponse } } }, (req) =>
    req.withActor((tx, actor) => users.listUsers(tx, actor, req.query), READ));

  // --- bulk member import (admin; static paths before /users/:id) ---------------------------------
  app.get('/users/import/template', { ...auth, schema: { summary: "The member import template (admin)", description: "The CSV header row: `name,email`. Common aliases are also accepted, and an optional `team` column.", tags: ['users'], response: { 200: CsvFileResponse } } }, (req) =>
    req.withActor(async (_tx, actor) => {
      assertCan(actor, 'user.manage');
      return { fileName: 'hrdb-members-template.csv', csv: memberImport.memberImportTemplate(), rowCount: 0 };
    }, READ));

  app.post('/users/import/preview', { ...auth, bodyLimit: IMPORT_BODY_LIMIT, schema: { summary: "Preview a member import (admin)", description: "Reads the file (at most 5,000 rows) and checks every row for one team: name, @svce.ac.in email, emails repeated in the file, people already in HRDB, an optional `team` column that must name the chosen team, and the team's free places (14 active members at most). Every error names its line and column. Runs in a read-only transaction. `canImport` is true only when nothing has an error. Rate-limited together with the contact import.", tags: ['users'], body: memberImport.MemberImportPreviewBody, response: { 200: memberImport.MemberImportPreviewResponse } } }, async (req) => {
    await importer.takeImportAllowance((fn) => req.withUserTransaction(fn), req.auth?.userId ?? '');
    return req.withActor((tx, actor) => memberImport.previewMemberImport(tx, actor, req.body), READ);
  });

  app.post('/users/import', { ...auth, bodyLimit: IMPORT_BODY_LIMIT, schema: { summary: "Commit a member import (admin)", description: "All or nothing: adds every row as an active member of the chosen team, or nobody. Send the preview's `token`; everything is checked again, and any error refuses the whole file (409 `import_has_errors`). Only ever creates members: it never creates an ED or an admin and never changes an existing user or team. Each member gets their own audit event. Sending the same file again adds nobody, because the emails are then already in HRDB.", tags: ['users'], body: memberImport.MemberImportCommitBody, response: { 200: memberImport.MemberImportCommitResponse } } }, async (req) => {
    await importer.takeImportAllowance((fn) => req.withUserTransaction(fn), req.auth?.userId ?? '');
    return req.withActor((tx, actor) => memberImport.commitMemberImport(tx, actor, req.body));
  });

  app.get('/users/:id', { ...auth, schema: { summary: "Get a user", description: "404 if it does not exist or the caller may not see it. Never includes the Google subject or any session data.", tags: ['users'], params: IdParams, response: { 200: users.UserResponse } } }, (req) =>
    req.withActor((tx, actor) => users.getUser(tx, actor, req.params.id), READ));

  app.post('/users', { ...auth, schema: { summary: "Create a user (admin)", description: "Pre-registers an @svce.ac.in user. Only members join a team here; an ED joins a team by being made its ED (C4).", tags: ['users'], body: users.UserCreateBody, response: { 201: users.UserResponse } } }, async (req, reply) =>
    reply.status(201).send(await req.withActor((tx, actor) => users.createUser(tx, actor, req.body))));

  app.patch('/users/:id', { ...auth, schema: { summary: "Change a user (admin)", description: "C4: a team's ED cannot be deactivated, demoted or moved here. C9: a linked account's email cannot change. Deactivating a user revokes all their sessions (C8). Q-15: a user who owns contacts (deleted ones included) cannot be deactivated here (409 `owner_has_contacts`); use a handover with `deactivateFrom`.", tags: ['users'], params: IdParams, body: users.UserPatchBody, response: { 200: users.UserResponse } } }, (req) =>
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

  app.post('/hr-pitch', { ...auth, schema: { summary: "Add a pitch section (admin)", description: "The last editor is recorded by the database.", tags: ['pitch'], body: pitch.PitchCreateBody, response: { 201: pitch.PitchSectionResponse } } }, async (req, reply) =>
    reply.status(201).send(await req.withActor((tx, actor) => pitch.createPitch(tx, actor, req.body))));

  app.patch('/hr-pitch/:id', { ...auth, schema: { summary: "Edit a pitch section (admin)", description: "Changes only the fields given.", tags: ['pitch'], params: IdParams, body: pitch.PitchPatchBody, response: { 200: pitch.PitchSectionResponse } } }, (req) =>
    req.withActor((tx, actor) => pitch.updatePitch(tx, actor, req.params.id, req.body)));

  app.delete('/hr-pitch/:id', { ...auth, schema: { summary: "Delete a pitch section (admin)", description: "204 with no body.", tags: ['pitch'], params: IdParams, response: { 204: z.null().describe('No content') } } }, async (req, reply) => {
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

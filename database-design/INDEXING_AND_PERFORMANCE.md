# HRDB — Indexing and Performance

## 1. Expected size

| Entity | Estimate | Basis |
|---|---|---|
| Teams | 6 | Q-1 decided: 6 teams, one ED each |
| Users | ≤ 92 active | 6 × (1 ED + 14 members) + 2 Admins (Q-18, revised 2026-12-12); inactive users accumulate slowly |
| Contacts | 3,000–50,000 | "Lists of a few thousand contacts" |
| Contact history | ~5–10 × contacts | Created + several status changes each |
| Upload rows | ≤ contacts × a few, purged | Staging only |
| Audit log | Thousands | Admin actions, exports |

This is **small** for PostgreSQL: the whole database fits in memory on the smallest Supabase instance. Performance work is therefore about (a) making RLS cheap, (b) indexing the few list/filter queries, and (c) not over-engineering.

Target from spec: a list of a few thousand contacts loads in < 2 s with pagination. Realistic target with this design: < 50 ms database time per page.

## 2. Making RLS cheap

RLS adds a filter to every query. Done naively (a per-row function that joins `users`), it is the #1 cause of slow Supabase apps. This design avoids that:

1. **Array membership, not a per-row join.** The contacts policy is `owner_id = ANY((SELECT app.visible_owner_ids()))`. The sub-select runs **once per statement** (an InitPlan) and returns at most ~15 ids; Postgres then uses the `owner_id` index. Member: 1 id. ED: their team's ids.
2. **Wrap helpers in `(SELECT …)`** so they're evaluated once, not per row.
3. **`STABLE` helpers** so the planner can cache them within a statement.
4. **No `team_id` on contacts is needed for speed**: owner lookup via a ≤15-element array is as fast as a team-id equality, and it keeps the spec's "never goes out of sync" guarantee.
5. **Admin branch is a plain `true`** — no filtering cost for the Admin's all-contacts view.

## 3. Index catalogue

### `contacts`

| Index | Columns / predicate | Serves |
|---|---|---|
| `contacts_pkey` | (id) | Detail page, FK lookups |
| `contacts_phone_normalized_uq` | UNIQUE (phone_normalized) WHERE deleted_at IS NULL | Duplicate rule (correctness), duplicate lookups in preview |
| `contacts_email_normalized_uq` | UNIQUE (email_normalized) WHERE email_normalized IS NOT NULL AND deleted_at IS NULL | Same, for email |
| `contacts_owner_updated_idx` | (owner_id, updated_at DESC, id) WHERE deleted_at IS NULL | Default list "my contacts / team contacts, newest first" + keyset pagination |
| `contacts_owner_status_idx` | (owner_id, status) WHERE deleted_at IS NULL | Status filter; status counts per owner (member graph, homepage) |
| `contacts_followup_idx` | (owner_id, follow_up_date) WHERE follow_up_date IS NOT NULL AND deleted_at IS NULL | Today's / overdue follow-ups |
| `contacts_status_idx` | (status) WHERE deleted_at IS NULL | Admin filter by status, blacklisted list |
| `contacts_updated_idx` | (updated_at DESC, id) WHERE deleted_at IS NULL | Admin all-contacts list |
| `contacts_hr_name_trgm` | GIN (hr_name gin_trgm_ops) | Search by name (`ILIKE '%…%'`) |
| `contacts_company_trgm` | GIN (company gin_trgm_ops) | Search by company; future duplicate finder |
| `contacts_phone_norm_trgm` | GIN (phone_normalized gin_trgm_ops) | Search by partial phone (search input normalized the same way) |
| `contacts_created_by_idx` | (created_by) | FK support |
| `contacts_deleted_by_idx` | (deleted_by) WHERE deleted_by IS NOT NULL | FK support; Admin "deleted contacts" view |

Search note: at a few thousand rows, a sequential scan for `ILIKE` is already ~ms; the trigram indexes are cheap insurance for growth (and `pg_trgm` is available on Supabase and in standard Postgres contrib). If you'd rather not add an extension in Phase 0, add them in Phase 4.

### `users`

| Index | Serves |
|---|---|
| `users_email_key` UNIQUE (email) | Sign-in allowlist check |
| `users_auth_user_id_key` UNIQUE (auth_user_id) | `app.current_user_id()` — runs on **every** request |
| `users_team_role_idx` (team_id, role) WHERE is_active | `visible_owner_ids()`, member lists, team capacity check |
| `users_one_active_ed_per_team` UNIQUE (team_id) WHERE role='ed' AND is_active | Integrity + "who is this team's ED" |
| *(replaced)* `users_one_active_admin`: never created. Q-18 is now two active Admins, enforced by migration 0007's deferred constraint triggers. Its check counts active admins at most once per committing transaction, over at most ~100 rows, so no index is needed | Integrity, Q-18 |

### `contact_history`

| Index | Serves |
|---|---|
| (contact_id, changed_at DESC, id DESC) | Contact detail timeline; RLS `EXISTS` join |
| (changed_at DESC, id DESC) | ED/Admin activity feed (joined to visible contacts) |
| (changed_by, changed_at DESC) | "My recent activity" on homepage |
| (transfer_id) WHERE NOT NULL | Transfer detail |
| (upload_id) WHERE NOT NULL | "Contacts created by this upload" |
| (from_owner_id) WHERE NOT NULL, (to_owner_id) WHERE NOT NULL | Ownership-over-time questions; FK support |
| **[R2]** (from_team_id) WHERE NOT NULL, (to_team_id) WHERE NOT NULL | Cross-team movement reports; FK support |

### Other tables

| Table | Index | Serves |
|---|---|---|
| `teams` | UNIQUE (lower(name)) | Unique team names |
| `uploads` | UNIQUE (idempotency_key) | Retry safety |
| `uploads` | (uploaded_by, created_at DESC) | "My uploads" history |
| `uploads` | (target_owner_id, created_at DESC) | ED sees uploads for their members |
| `uploads` | (expires_at) WHERE state IN ('staging','validated') | Expiry job |
| `upload_rows` | UNIQUE (upload_id, row_number) | Idempotent staging; preview ordering |
| `upload_rows` | (upload_id, validation_status) | Preview tabs (errors / duplicates / new) |
| `upload_rows` | (upload_id, phone_normalized), (upload_id, email_normalized) | In-file duplicate detection |
| `upload_rows` | UNIQUE (contact_id) WHERE NOT NULL | Integrity; contact → source row |
| `transfers` | (initiated_by, created_at DESC); (to_owner_id); (from_owner_id) | Transfer history; FK support |
| `audit_log` | (occurred_at DESC); (actor_id, occurred_at DESC); (entity_type, entity_id, occurred_at DESC) | Admin audit views |
| `hr_pitch_sections` | UNIQUE (display_order) DEFERRABLE | Ordered read; reorder |

**Every foreign key column has an index** (Postgres doesn't add them automatically). Unindexed FKs make parent-row locks and RESTRICT checks scan the child table.

## 4. Query patterns

| Screen | Query shape | Index path |
|---|---|---|
| Member "My contacts" | `contacts_view WHERE owner_id = me ORDER BY updated_at DESC, id LIMIT 50` | `contacts_owner_updated_idx` |
| ED team contacts, filter by member/status | `owner_id = ANY(team) [AND owner_id = $m] [AND status = $s]` | `contacts_owner_status_idx` / `owner_updated_idx` |
| Homepage counts | `SELECT status, count(*) … GROUP BY status` over visible contacts | `owner_status_idx` (index-only scan possible) |
| Member graph (ED) | `GROUP BY owner_id, status_group` over team | same |
| Team graph (Admin) | `GROUP BY team_id, status_group` (join users) over all | seq scan of contacts — fine at this size (< 10 ms for 50k rows) |
| Today's follow-ups | `owner_id = me AND follow_up_date <= today` | `contacts_followup_idx` |
| Search | `hr_name ILIKE $q OR company ILIKE $q OR phone_normalized LIKE $digits` within visible owners | trigram GIN + owner filter |
| Contact detail | `contacts WHERE id = $1` + history by contact | PKs + `contact_history_contact_idx` |

**Pagination:** prefer keyset (`WHERE (updated_at, id) < ($last_updated, $last_id)`) over `OFFSET` — stable when rows change between pages and constant-time at any depth. `OFFSET` is acceptable for the first phases given the size. Total counts (`count(*)`) for "page X of Y" are cheap at this size.

## 5. Aggregates: compute live, don't cache

No denormalized counters (`contacts_count` on users, `status_counts` tables) and no materialized views. Reasons:
- `GROUP BY` over ≤ 50k rows with an index is milliseconds.
- Cached counters drift (a failed trigger, a manual fix) and need their own consistency logic.
- Live aggregates automatically respect RLS when computed through `security_invoker` views.

Revisit only if a measured query exceeds ~200 ms.

## 6. Write-path performance

- Upload commit: one `INSERT … SELECT … ON CONFLICT DO NOTHING` for up to 5,000 rows + 5,000 trigger-written history rows ≈ well under a second. The per-row history trigger is the main cost; acceptable at this size. (If uploads ever reach 100k rows, switch the history write to a statement-level trigger with transition tables.)
- Bulk reassign: one UPDATE over ≤ a few hundred rows.
- Generated columns (`phone_normalized`, `email_normalized`) cost one function call per write — negligible.

## 7. Operational notes

- **Connection pooling:** use Supabase's pooler (transaction mode) for serverless (Vercel) functions. All per-request settings use `SET LOCAL` / `set_config(..., true)` so they're transaction-scoped and safe with pooling.
- **Statement timeout** for the `authenticated` role (e.g. 8 s) so a bad query can't hang the database.
- **Changing the normalization rule later:** generated columns don't auto-recompute when a function changes. Changing `app.normalize_phone` requires recomputing the column (PG 17: `ALTER TABLE … ALTER COLUMN … SET EXPRESSION`; older: drop and re-add the column) and re-checking uniqueness — which may surface new duplicates. Settle the rule (Q-7) before launch.
- **Monitoring:** enable `pg_stat_statements` (on by default in Supabase) and review the slowest queries after Phase 2 launch.
- **Backups:** nightly `pg_dump` to encrypted private storage, without relying on the host (Q-33 decided), plus manual dumps before every migration and before launch-day loading. Details in `BACKUP_AND_RECOVERY.md`. Schedule the dump around 02:30 IST; at this size it takes seconds.
- **Vacuum:** default autovacuum is sufficient; `contacts` sees frequent updates (status), but the volume is small.

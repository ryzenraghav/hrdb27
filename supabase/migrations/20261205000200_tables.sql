-- HRDB Phase 0 · 02 · Tables, constraints, indexes
-- Design: database-design/SCHEMA.md §1–§10, INDEXING_AND_PERFORMANCE.md §3
-- Creation order: contact_statuses -> teams -> users -> uploads -> transfers
--   -> contacts -> contact_history -> upload_rows -> hr_pitch_sections -> audit_log

-- ---------------------------------------------------------------------------
-- 1. contact_statuses (reference data; rows loaded by the reference-data migration)
-- ---------------------------------------------------------------------------
CREATE TABLE public.contact_statuses (
  code         text     PRIMARY KEY CHECK (code ~ '^[a-z_]+$'),
  label        text     NOT NULL UNIQUE,
  status_group text     NOT NULL CHECK (status_group IN
                 ('start', 'in_progress', 'success', 'declined', 'unreachable', 'do_not_contact')),
  sort_order   smallint NOT NULL UNIQUE,
  admin_only   boolean  NOT NULL DEFAULT false
);

-- ---------------------------------------------------------------------------
-- 2. teams (no ed_id: the ED is derived from users, Q-52)
-- ---------------------------------------------------------------------------
CREATE TABLE public.teams (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX teams_name_key ON public.teams (lower(name));

-- ---------------------------------------------------------------------------
-- 3. users (the allowed-users list)
-- ---------------------------------------------------------------------------
CREATE TABLE public.users (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id   uuid        UNIQUE,
  email          text        NOT NULL UNIQUE
                   CONSTRAINT users_email_normalized_ck CHECK (email = lower(btrim(email)))
                   CONSTRAINT users_email_format_ck CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  name           text        CHECK (char_length(name) <= 150),
  role           text        NOT NULL CHECK (role IN ('member', 'ed', 'admin')),
  team_id        uuid        REFERENCES public.teams (id) ON DELETE RESTRICT,
  is_active      boolean     NOT NULL DEFAULT true,
  deactivated_at timestamptz,
  first_login_at timestamptz,
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_role_team_ck CHECK (
    (role = 'admin' AND team_id IS NULL) OR (role IN ('member', 'ed') AND team_id IS NOT NULL)),
  CONSTRAINT users_active_ck CHECK (
    (is_active AND deactivated_at IS NULL) OR (NOT is_active AND deactivated_at IS NOT NULL))
);
-- At most one active ED per team (Q-1, Q-52); exactly one Admin (Q-18).
CREATE UNIQUE INDEX users_one_active_ed_per_team ON public.users (team_id)
  WHERE role = 'ed' AND is_active;
CREATE UNIQUE INDEX users_one_active_admin ON public.users ((true))
  WHERE role = 'admin' AND is_active;
CREATE INDEX users_team_role_idx ON public.users (team_id, role) WHERE is_active;

-- ---------------------------------------------------------------------------
-- 7. uploads (created before contacts because history references it)
-- ---------------------------------------------------------------------------
CREATE TABLE public.uploads (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key        uuid        NOT NULL UNIQUE,
  uploaded_by            uuid        NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  target_owner_id        uuid        NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  source_type            text        NOT NULL CHECK (source_type IN ('csv', 'xlsx', 'google_sheets')),
  file_name              text        CHECK (char_length(file_name) <= 255),
  source_url             text        CHECK (char_length(source_url) <= 2000),
  file_sha256            text        CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  column_mapping         jsonb,
  state                  text        NOT NULL DEFAULT 'staging' CHECK (state IN
                           ('staging', 'validated', 'committed', 'failed', 'cancelled', 'expired')),
  rows_total             integer     NOT NULL DEFAULT 0 CHECK (rows_total >= 0),
  rows_valid             integer     NOT NULL DEFAULT 0 CHECK (rows_valid >= 0),
  rows_invalid           integer     NOT NULL DEFAULT 0 CHECK (rows_invalid >= 0),
  rows_duplicate         integer     NOT NULL DEFAULT 0 CHECK (rows_duplicate >= 0),
  rows_duplicate_in_file integer     NOT NULL DEFAULT 0 CHECK (rows_duplicate_in_file >= 0),
  rows_added             integer     NOT NULL DEFAULT 0 CHECK (rows_added >= 0),
  rows_skipped           integer     NOT NULL DEFAULT 0 CHECK (rows_skipped >= 0),
  error_message          text        CHECK (char_length(error_message) <= 2000),
  cancelled_by           uuid        REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at             timestamptz NOT NULL DEFAULT now(),
  validated_at           timestamptz,
  committed_at           timestamptz,
  expires_at             timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uploads_source_ck CHECK (
    (source_type = 'google_sheets' AND source_url IS NOT NULL)
    OR (source_type IN ('csv', 'xlsx') AND file_name IS NOT NULL)),
  CONSTRAINT uploads_committed_ck CHECK (
    state <> 'committed' OR (committed_at IS NOT NULL AND rows_added + rows_skipped = rows_total)),
  CONSTRAINT uploads_failed_ck CHECK (state <> 'failed' OR error_message IS NOT NULL),
  CONSTRAINT uploads_cancelled_ck CHECK ((state = 'cancelled') = (cancelled_by IS NOT NULL)),
  CONSTRAINT uploads_counts_ck CHECK (
    state IN ('staging', 'failed', 'cancelled', 'expired')
    OR rows_valid + rows_invalid + rows_duplicate + rows_duplicate_in_file = rows_total)
);
CREATE INDEX uploads_uploaded_by_idx ON public.uploads (uploaded_by, created_at DESC);
CREATE INDEX uploads_target_owner_idx ON public.uploads (target_owner_id, created_at DESC);
CREATE INDEX uploads_open_idx ON public.uploads (expires_at) WHERE state IN ('staging', 'validated');
CREATE INDEX uploads_cancelled_by_idx ON public.uploads (cancelled_by) WHERE cancelled_by IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 6. transfers (one row per reassign / handover operation; no approvals, Q-12)
-- ---------------------------------------------------------------------------
CREATE TABLE public.transfers (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_type      text        NOT NULL CHECK (transfer_type IN ('reassign', 'handover')),
  is_cross_team      boolean     NOT NULL DEFAULT false,
  from_owner_id      uuid        REFERENCES public.users (id) ON DELETE RESTRICT,
  to_owner_id        uuid        NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  initiated_by       uuid        NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  reason             text        CHECK (char_length(reason) <= 500),
  contacts_requested integer     NOT NULL DEFAULT 0 CHECK (contacts_requested >= 0),
  contacts_moved     integer     NOT NULL DEFAULT 0 CHECK (contacts_moved >= 0),
  contacts_skipped   integer     NOT NULL DEFAULT 0 CHECK (contacts_skipped >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT transfers_counts_ck CHECK (contacts_moved + contacts_skipped = contacts_requested)
);
CREATE INDEX transfers_initiated_by_idx ON public.transfers (initiated_by, created_at DESC);
CREATE INDEX transfers_to_owner_idx ON public.transfers (to_owner_id);
CREATE INDEX transfers_from_owner_idx ON public.transfers (from_owner_id) WHERE from_owner_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. contacts
-- ---------------------------------------------------------------------------
CREATE TABLE public.contacts (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         uuid        NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  hr_name          text        NOT NULL CHECK (char_length(btrim(hr_name)) BETWEEN 1 AND 200),
  company          text        NOT NULL CHECK (char_length(btrim(company)) BETWEEN 1 AND 200),
  phone            text        NOT NULL CHECK (char_length(phone) BETWEEN 1 AND 40),
  phone_normalized text        GENERATED ALWAYS AS (app.normalize_phone(phone)) STORED,
  email            text        CHECK (char_length(email) <= 254),
  email_normalized text        GENERATED ALWAYS AS (app.normalize_email(email)) STORED,
  interview_mode   text        CHECK (interview_mode IN ('online', 'offline')),
  hr_count         integer     NOT NULL DEFAULT 1 CHECK (hr_count >= 1),
  transport        text        CHECK (transport IN ('none', 'own', 'required')),
  internship       boolean     NOT NULL DEFAULT false,
  address          text        CHECK (char_length(address) <= 1000),
  status           text        NOT NULL DEFAULT 'not_contacted'
                                 REFERENCES public.contact_statuses (code) ON DELETE RESTRICT,
  follow_up_date   date,
  notes            text        CHECK (char_length(notes) <= 2000),
  created_by       uuid        NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  version          integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  deleted_at       timestamptz,
  deleted_by       uuid        REFERENCES public.users (id) ON DELETE RESTRICT,
  delete_reason    text        CHECK (char_length(delete_reason) <= 500),
  CONSTRAINT contacts_phone_valid_ck CHECK (phone_normalized IS NOT NULL),
  CONSTRAINT contacts_email_valid_ck CHECK (
    email_normalized IS NULL OR email_normalized ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  CONSTRAINT contacts_email_blank_ck CHECK (email IS NULL OR btrim(email) <> ''),
  CONSTRAINT contacts_phone_blank_ck CHECK (btrim(phone) <> ''),
  CONSTRAINT contacts_deleted_ck CHECK (
    (deleted_at IS NULL AND deleted_by IS NULL AND delete_reason IS NULL)
    OR (deleted_at IS NOT NULL AND deleted_by IS NOT NULL
        AND delete_reason IS NOT NULL AND btrim(delete_reason) <> ''))
);
-- Global uniqueness of cleaned phone and email among non-deleted contacts (Q-44, Q-5, Q-9).
CREATE UNIQUE INDEX contacts_phone_normalized_uq ON public.contacts (phone_normalized)
  WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX contacts_email_normalized_uq ON public.contacts (email_normalized)
  WHERE email_normalized IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX contacts_owner_status_idx ON public.contacts (owner_id, status) WHERE deleted_at IS NULL;
CREATE INDEX contacts_owner_updated_idx ON public.contacts (owner_id, updated_at DESC, id) WHERE deleted_at IS NULL;
CREATE INDEX contacts_followup_idx ON public.contacts (owner_id, follow_up_date)
  WHERE follow_up_date IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX contacts_status_idx ON public.contacts (status) WHERE deleted_at IS NULL;
CREATE INDEX contacts_updated_idx ON public.contacts (updated_at DESC, id) WHERE deleted_at IS NULL;
CREATE INDEX contacts_hr_name_trgm ON public.contacts USING gin (hr_name extensions.gin_trgm_ops);
CREATE INDEX contacts_company_trgm ON public.contacts USING gin (company extensions.gin_trgm_ops);
CREATE INDEX contacts_phone_norm_trgm ON public.contacts USING gin (phone_normalized extensions.gin_trgm_ops);
CREATE INDEX contacts_created_by_idx ON public.contacts (created_by);
CREATE INDEX contacts_deleted_by_idx ON public.contacts (deleted_by) WHERE deleted_by IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. contact_history (append-only; spec: status_history)
-- ---------------------------------------------------------------------------
CREATE TABLE public.contact_history (
  id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contact_id     uuid        NOT NULL REFERENCES public.contacts (id) ON DELETE RESTRICT,
  event_type     text        NOT NULL CHECK (event_type IN
                   ('created', 'status_changed', 'reassigned', 'details_updated',
                    'note_added', 'deleted', 'restored')),
  old_status     text        REFERENCES public.contact_statuses (code) ON DELETE RESTRICT,
  new_status     text        REFERENCES public.contact_statuses (code) ON DELETE RESTRICT,
  from_owner_id  uuid        REFERENCES public.users (id) ON DELETE RESTRICT,
  to_owner_id    uuid        REFERENCES public.users (id) ON DELETE RESTRICT,
  changed_fields jsonb,
  note           text        CHECK (char_length(note) <= 1000),
  follow_up_date date,
  transfer_id    uuid        REFERENCES public.transfers (id) ON DELETE RESTRICT,
  upload_id      uuid        REFERENCES public.uploads (id) ON DELETE RESTRICT,
  from_team_id   uuid        REFERENCES public.teams (id) ON DELETE RESTRICT,
  to_team_id     uuid        REFERENCES public.teams (id) ON DELETE RESTRICT,
  changed_by     uuid        REFERENCES public.users (id) ON DELETE RESTRICT,
  system_actor   text        CHECK (char_length(system_actor) <= 200),
  changed_at     timestamptz NOT NULL DEFAULT now(),
  -- Shape per event type
  CONSTRAINT contact_history_created_ck CHECK (
    event_type <> 'created' OR (new_status IS NOT NULL AND to_owner_id IS NOT NULL)),
  CONSTRAINT contact_history_status_ck CHECK (
    event_type <> 'status_changed'
    OR (old_status IS NOT NULL AND new_status IS NOT NULL AND old_status <> new_status)),
  CONSTRAINT contact_history_reassigned_ck CHECK (
    event_type <> 'reassigned'
    OR (from_owner_id IS NOT NULL AND to_owner_id IS NOT NULL AND transfer_id IS NOT NULL
        AND from_owner_id <> to_owner_id)),
  CONSTRAINT contact_history_details_ck CHECK (
    event_type <> 'details_updated' OR changed_fields IS NOT NULL),
  CONSTRAINT contact_history_note_ck CHECK (
    event_type NOT IN ('note_added', 'deleted') OR note IS NOT NULL),
  CONSTRAINT contact_history_transfer_only_ck CHECK (
    event_type = 'reassigned' OR (transfer_id IS NULL AND from_team_id IS NULL AND to_team_id IS NULL)),
  CONSTRAINT contact_history_upload_only_ck CHECK (event_type = 'created' OR upload_id IS NULL),
  -- Attribution (Q-54): exactly one accountable actor
  CONSTRAINT contact_history_actor_ck CHECK (num_nonnulls(changed_by, system_actor) = 1)
);
CREATE INDEX contact_history_contact_idx ON public.contact_history (contact_id, changed_at DESC, id DESC);
CREATE INDEX contact_history_changed_at_idx ON public.contact_history (changed_at DESC, id DESC);
CREATE INDEX contact_history_changed_by_idx ON public.contact_history (changed_by, changed_at DESC);
CREATE INDEX contact_history_transfer_idx ON public.contact_history (transfer_id) WHERE transfer_id IS NOT NULL;
CREATE INDEX contact_history_upload_idx ON public.contact_history (upload_id) WHERE upload_id IS NOT NULL;
CREATE INDEX contact_history_from_owner_idx ON public.contact_history (from_owner_id) WHERE from_owner_id IS NOT NULL;
CREATE INDEX contact_history_to_owner_idx ON public.contact_history (to_owner_id) WHERE to_owner_id IS NOT NULL;
CREATE INDEX contact_history_from_team_idx ON public.contact_history (from_team_id) WHERE from_team_id IS NOT NULL;
CREATE INDEX contact_history_to_team_idx ON public.contact_history (to_team_id) WHERE to_team_id IS NOT NULL;
CREATE INDEX contact_history_old_status_idx ON public.contact_history (old_status) WHERE old_status IS NOT NULL;
CREATE INDEX contact_history_new_status_idx ON public.contact_history (new_status) WHERE new_status IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 8. upload_rows (staging; purged after the retention period, Q-22)
-- ---------------------------------------------------------------------------
CREATE TABLE public.upload_rows (
  id                bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  upload_id         uuid        NOT NULL REFERENCES public.uploads (id) ON DELETE CASCADE,
  row_number        integer     NOT NULL CHECK (row_number >= 1),
  raw_data          jsonb,
  mapped_data       jsonb,
  phone_normalized  text,
  email_normalized  text,
  validation_status text        NOT NULL DEFAULT 'pending' CHECK (validation_status IN
                      ('pending', 'valid', 'invalid', 'duplicate_in_hrdb', 'duplicate_in_file')),
  validation_errors jsonb,
  outcome           text        CHECK (outcome IN ('inserted', 'skipped_duplicate', 'skipped_invalid')),
  contact_id        uuid        REFERENCES public.contacts (id) ON DELETE RESTRICT,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT upload_rows_upload_row_key UNIQUE (upload_id, row_number),
  CONSTRAINT upload_rows_inserted_ck CHECK (outcome IS DISTINCT FROM 'inserted' OR contact_id IS NOT NULL)
);
CREATE INDEX upload_rows_upload_status_idx ON public.upload_rows (upload_id, validation_status);
CREATE INDEX upload_rows_upload_phone_idx ON public.upload_rows (upload_id, phone_normalized);
CREATE INDEX upload_rows_upload_email_idx ON public.upload_rows (upload_id, email_normalized);
CREATE UNIQUE INDEX upload_rows_contact_key ON public.upload_rows (contact_id) WHERE contact_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 9. hr_pitch_sections (spec: hr_pitch)
-- ---------------------------------------------------------------------------
CREATE TABLE public.hr_pitch_sections (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  section_title text        NOT NULL CHECK (char_length(btrim(section_title)) BETWEEN 1 AND 200),
  body          text        NOT NULL CHECK (char_length(body) <= 20000),
  display_order integer     NOT NULL CHECK (display_order >= 1),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid        REFERENCES public.users (id) ON DELETE RESTRICT,
  CONSTRAINT hr_pitch_sections_display_order_key UNIQUE (display_order) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX hr_pitch_sections_updated_by_idx ON public.hr_pitch_sections (updated_by) WHERE updated_by IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 10. audit_log (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE public.audit_log (
  id           bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor_id     uuid        REFERENCES public.users (id) ON DELETE RESTRICT,
  system_actor text        CHECK (char_length(system_actor) <= 200),
  action       text        NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
  entity_type  text        NOT NULL CHECK (entity_type IN
                 ('user', 'team', 'hr_pitch_section', 'export', 'auth', 'system')),
  entity_id    uuid,
  team_id      uuid        REFERENCES public.teams (id) ON DELETE RESTRICT,
  old_data     jsonb,
  new_data     jsonb,
  metadata     jsonb,
  -- Attribution (Q-54); a denied sign-in has no HRDB user and no system actor.
  CONSTRAINT audit_log_actor_ck CHECK (
    num_nonnulls(actor_id, system_actor) = 1
    OR (action = 'auth.login_denied' AND actor_id IS NULL AND system_actor IS NULL))
);
CREATE INDEX audit_log_occurred_idx ON public.audit_log (occurred_at DESC);
CREATE INDEX audit_log_actor_idx ON public.audit_log (actor_id, occurred_at DESC);
CREATE INDEX audit_log_entity_idx ON public.audit_log (entity_type, entity_id, occurred_at DESC);
CREATE INDEX audit_log_team_idx ON public.audit_log (team_id) WHERE team_id IS NOT NULL;

# HRDB — Entity-Relationship Diagram

Renders on GitHub, VS Code (Markdown Preview Mermaid Support) and most Markdown viewers.

**Revision 2:** adds the team snapshot on reassignments, `system_actor` attribution and `uploads.cancelled_by` (marked "R2"). The approval workflow is shown separately at the end as an **option that is not adopted** (the spec has no approvals).

**Revision 3 (operational decisions Q-1, Q-33, Q-38, Q-41):** checked, **no change to entities or relationships.** Six teams, CSV seeding, clean-start seasons and `pg_dump` backups all fit the existing model. The only R3 change is a trigger rule inside `users` (Q-59), which doesn't show on an ER diagram.

## Full diagram

```mermaid
erDiagram
    teams ||--o{ users : "has members (team_id)"

    users ||--o{ contacts : "owns (owner_id)"
    users ||--o{ contacts : "created (created_by)"
    users |o--o{ contacts : "deleted (deleted_by)"

    contact_statuses ||--o{ contacts : "current status"
    contact_statuses |o--o{ contact_history : "old_status / new_status"

    contacts ||--o{ contact_history : "timeline"
    users |o--o{ contact_history : "changed_by"
    users |o--o{ contact_history : "from_owner / to_owner"

    transfers |o--o{ contact_history : "groups reassigned rows"
    users ||--o{ transfers : "initiated_by"
    users ||--o{ transfers : "to_owner"
    users |o--o{ transfers : "from_owner"

    users ||--o{ uploads : "uploaded_by"
    users ||--o{ uploads : "target_owner"
    uploads ||--o{ upload_rows : "staged rows"
    uploads |o--o{ contact_history : "created via upload"
    upload_rows |o--o| contacts : "created contact"

    users |o--o{ hr_pitch_sections : "updated_by"
    users |o--o{ audit_log : "actor"
    teams |o--o{ audit_log : "concerns team"

    teams |o--o{ contact_history : "from_team / to_team snapshot (R2)"
    users |o--o{ uploads : "cancelled_by (R2)"

    teams {
        uuid id PK
        text name UK "unique lower(name)"
        timestamptz created_at
        timestamptz updated_at
    }

    users {
        uuid id PK
        uuid auth_user_id UK "null until first login"
        text email UK "Google email, lowercase"
        text name
        text role "member | ed | admin"
        uuid team_id FK "null only for admin"
        boolean is_active
        timestamptz deactivated_at
        timestamptz first_login_at
        timestamptz last_login_at
        timestamptz created_at
        timestamptz updated_at
    }

    contact_statuses {
        text code PK
        text label UK
        text status_group
        smallint sort_order UK
        boolean admin_only
    }

    contacts {
        uuid id PK
        uuid owner_id FK "exactly one owner"
        text hr_name
        text company
        text phone
        text phone_normalized UK "generated, unique among non-deleted"
        text email
        text email_normalized UK "generated, unique among non-deleted"
        text interview_mode "online | offline"
        int hr_count "default 1"
        text transport "none | own | required"
        boolean internship "default false"
        text address
        text status FK "default not_contacted"
        date follow_up_date
        text notes
        uuid created_by FK
        timestamptz created_at
        timestamptz updated_at
        int version "optimistic lock"
        timestamptz deleted_at "soft delete"
        uuid deleted_by FK
        text delete_reason
    }

    contact_history {
        bigint id PK
        uuid contact_id FK
        text event_type
        text old_status FK
        text new_status FK
        uuid from_owner_id FK
        uuid to_owner_id FK
        jsonb changed_fields
        text note
        date follow_up_date
        uuid transfer_id FK
        uuid upload_id FK
        uuid from_team_id FK "R2 team at time of move"
        uuid to_team_id FK "R2 team at time of move"
        uuid changed_by FK "or system_actor"
        text system_actor "R2 exactly one actor"
        timestamptz changed_at
    }

    transfers {
        uuid id PK
        text transfer_type "reassign | handover"
        boolean is_cross_team
        uuid from_owner_id FK
        uuid to_owner_id FK
        uuid initiated_by FK
        text reason
        int contacts_requested
        int contacts_moved
        int contacts_skipped
        timestamptz created_at
    }

    uploads {
        uuid id PK
        uuid idempotency_key UK
        uuid uploaded_by FK
        uuid target_owner_id FK
        text source_type "csv | xlsx | google_sheets"
        text file_name
        text source_url
        text file_sha256
        jsonb column_mapping
        text state
        int rows_total
        int rows_valid
        int rows_invalid
        int rows_duplicate
        int rows_duplicate_in_file
        int rows_added
        int rows_skipped
        text error_message
        uuid cancelled_by FK "R2"
        timestamptz created_at
        timestamptz validated_at
        timestamptz committed_at
        timestamptz expires_at
        timestamptz updated_at
    }

    upload_rows {
        bigint id PK
        uuid upload_id FK
        int row_number "unique per upload"
        jsonb raw_data
        jsonb mapped_data
        text phone_normalized
        text email_normalized
        text validation_status
        jsonb validation_errors
        text outcome
        uuid contact_id FK
        timestamptz created_at
    }

    hr_pitch_sections {
        uuid id PK
        text section_title
        text body
        int display_order UK "deferrable"
        timestamptz created_at
        timestamptz updated_at
        uuid updated_by FK
    }

    audit_log {
        bigint id PK
        timestamptz occurred_at
        uuid actor_id FK "or system_actor"
        text system_actor "R2"
        text action
        text entity_type
        uuid entity_id
        uuid team_id FK
        jsonb old_data
        jsonb new_data
        jsonb metadata
    }
```

## Core ownership model (simplified)

The relationships every access rule is built on:

```mermaid
erDiagram
    teams ||--o{ users : "team_id"
    users ||--o{ contacts : "owner_id"
    contacts ||--o{ contact_history : "contact_id"
```

- **Contact → team** is `contacts.owner_id → users.team_id → teams`. Never stored on the contact.
- **Team → ED** is "the active user in this team with `role = 'ed'`". Never stored on the team.
- **Contact → incharge (ED)** is therefore `contacts.owner_id → users.team_id → (users where role='ed')`.

## Derived (not stored) relationships

| Relationship | How it is found |
|---|---|
| Contact's team | `users.team_id` of `contacts.owner_id` |
| Team's ED | `users` row with that `team_id`, `role = 'ed'`, `is_active` (at most one, by unique index) |
| Contact's ED ("incharge") | ED of the contact's team |
| ED's members | `users` with the ED's `team_id` and `role = 'member'` |
| Contacts in a transfer | `contact_history` rows with that `transfer_id` |
| Contacts created by an upload | `upload_rows.contact_id` for that `upload_id` (or `contact_history.upload_id` for `created` events) |
| Status group of a contact | `contact_statuses.status_group` of `contacts.status` |

## Option not adopted: transfer approval workflow

The spec has no approval step (EDs and the Admin reassign directly). If Q-12 ever chooses approvals, these would be the **additional** structures. Nothing below exists in the current design.

```mermaid
erDiagram
    transfers ||--o{ transfer_items : "requested contacts"
    contacts ||--o{ transfer_items : "is requested in"
    users ||--o{ transfers : "requested_by"
    users |o--o{ transfers : "decided_by"

    transfers {
        uuid id PK
        text state "pending | approved | rejected | cancelled | expired | completed"
        uuid requested_by FK
        uuid decided_by FK
        timestamptz decided_at
        text decision_note
        timestamptz expires_at
    }

    transfer_items {
        uuid transfer_id PK
        uuid contact_id PK
        uuid from_owner_id FK "owner when requested"
        text outcome "moved | skipped | stale"
    }
```

Plus a partial unique index on `transfer_items(contact_id)` restricted to pending transfers, so one contact can't be in two open requests. On approval, the normal reassign transaction runs and writes `contact_history` rows exactly as today.

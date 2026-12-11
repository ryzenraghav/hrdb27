-- HRDB Phase 0 · 07 · Reference data (B-12)
-- Design: SCHEMA.md §1 — 10 statuses in 6 groups (Q-2); Blacklisted is Admin-only (Q-3).
-- Reference data is part of the schema, so it ships as a migration, not as seed data.

INSERT INTO public.contact_statuses (code, label, status_group, sort_order, admin_only) VALUES
  ('not_contacted',     'Not contacted',     'start',          1,  false),
  ('email_sent',        'Email sent',        'in_progress',    2,  false),
  ('awaiting_response', 'Awaiting response', 'in_progress',    3,  false),
  ('call_postponed',    'Call postponed',    'in_progress',    4,  false),
  ('accepted_invite',   'Accepted invite',   'success',        5,  false),
  ('called_declined',   'Called declined',   'declined',       6,  false),
  ('emailed_declined',  'Emailed declined',  'declined',       7,  false),
  ('wrong_number',      'Wrong number',      'unreachable',    8,  false),
  ('not_reachable',     'Not reachable',     'unreachable',    9,  false),
  ('blacklisted',       'Blacklisted',       'do_not_contact', 10, true);

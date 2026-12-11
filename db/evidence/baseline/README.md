# Approved database baseline (tracked reference copies)

This folder holds the approved **post-0005/0006 baseline** of the live database `hrdb27`, and the query needed to reproduce it. These are byte-identical **copies**. The originals stay in `audit-output/`, which is git-ignored and holds the complete evidence. Neither copy replaces the other, and `db/README.md` and `db/plans/` keep referring to the originals.

| File | Original (do not delete) | SHA-256 |
|---|---|---|
| `fingerprint-post-0005-0006.txt` | `audit-output/fingerprint-post-0005-0006.txt` | `cbdb8df59a3b2d5de1abf597b75460e3bf87ff01c9e9330bc04cff7a770e7708` |
| `inventory.sql` | `audit-output/window-0005-0006/inventory.sql` | `b34dc09d09cb98c51e3631aff5fdcb8dce832c31d23a1f59195b6e2532e2b00f` |

**What the baseline is.** The fingerprint was taken right after migrations 0005 and 0006 were applied, on 2026-12-11 (steps 6 and 7 of `db/plans/20261211_apply_0005_0006.md`), and has been re-checked unchanged after every later backend stage. It has 37 lines:
- an MD5 per category: roles, columns, enums, constraints, indexes, triggers, functions, table and column privileges, schema privileges, extensions and all policies;
- an MD5 per policy;
- row counts, open transactions and locks;
- an inventory line from `inventory.sql`: schemas, objects outside `public`, linked Google accounts, sessions.

It names no host, credential or person.

**Reproduce and compare.** Run from the repository root, in a read-only session. The password comes from the PostgreSQL password file and is never typed.

```bash
PGOPTIONS='-c default_transaction_read_only=on' psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 -At \
  -f scripts/db/schema_fingerprint.sql -f db/evidence/baseline/inventory.sql > fingerprint-now.txt
diff db/evidence/baseline/fingerprint-post-0005-0006.txt fingerprint-now.txt
```

No output from `diff` means the schema, policies, privileges, functions, triggers and row counts are unchanged. Keep `fingerprint-now.txt` out of the repository, for example in `audit-output/`.

**When the baseline changes.** Only an approved migration may change it. A new baseline goes into `audit-output/` with that migration's evidence, and is then copied here under a new name. The old file stays.

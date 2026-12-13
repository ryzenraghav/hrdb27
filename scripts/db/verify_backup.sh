#!/usr/bin/env bash
# HRDB: verify a pg_dump custom-format backup COMPLETELY, on a throwaway cluster. Never touches the
# live server and never restores into it.
#
#   BACKUP=<file.dump> EXPECT=<fingerprint+digest file> [PORT=5497] bash scripts/db/verify_backup.sh
#
# BACKUP must have a <file.dump>.sha256 beside it (sha256sum format, written when the backup was
# taken). EXPECT is the read-only output, taken from the source database right after the dump, of
#   scripts/db/schema_fingerprint.sql + db/evidence/baseline/inventory.sql + scripts/db/data_digest.sql
# (one file, in that order). The plan (db/plans/20261212_initial_user_seed.md, step 3) gives the commands.
#
# Steps, each must pass:
#   1. SHA-256 of the file equals the recorded value (checked again right before any restore).
#   2. pg_restore -l reads the table of contents, and pg_restore -f - reads EVERY data block of the
#      archive (decompressing it) - not just the table of contents.
#   3. A new throwaway cluster (SCRAM, UTF8, the live locale) receives the archive with
#      pg_restore --single-transaction --exit-on-error; then its schema fingerprint, inventory and
#      per-table data digests are compared with EXPECT. Allowed differences: ALLOWED (default
#      "constraints database_acl roles": the throwaway's roles have other passwords, restored
#      constraint definitions are known to print differently, and pg_restore without -C does not
#      restore database-level grants); everything else must be identical.
# The throwaway cluster and its folder are deleted afterwards (KEEP=1 keeps them).
set -u
REPO=$(cd "$(dirname "$0")/../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5497}
WORK=${WORK:-$(mktemp -d)}
ALLOWED=${ALLOWED:-"constraints database_acl roles"}
DB=hrdb27_verify
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
die() { echo "VERIFY|STOP|$*"; exit 2; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"

[ -n "${BACKUP:-}" ] && [ -f "$BACKUP" ] || die "set BACKUP to the .dump file"
[ -f "$BACKUP.sha256" ] || die "no $BACKUP.sha256 beside the backup"
[ -n "${EXPECT:-}" ] && [ -f "$EXPECT" ] || die "set EXPECT to the source fingerprint+digest file"
sha_ok() { [ "$(sha256sum "$BACKUP" | cut -d' ' -f1)" = "$(cut -d' ' -f1 "$BACKUP.sha256")" ]; }

sha_ok || die "SHA-256 of the backup differs from $BACKUP.sha256"
echo "VERIFY|1|SHA-256 matches the recorded value"
"$PGBIN/pg_restore" -l "$BACKUP" >/dev/null 2>&1 || die "pg_restore cannot read the table of contents"
"$PGBIN/pg_restore" -f - "$BACKUP" 2>/dev/null >/dev/null || die "pg_restore cannot read every data block"
echo "VERIFY|2|the table of contents and every data block are readable"

tc_guard
tc_init
trap tc_cleanup EXIT
tc_start
pg() { "$PGBIN/psql" -X -w -q -h 127.0.0.1 -p "$PORT" -U postgres -v ON_ERROR_STOP=1 "$@"; }
# Roles the archive grants to must exist; they get no password and cannot log in.
pg -d postgres -c "CREATE ROLE hrdb_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" \
   -c "CREATE DATABASE $DB" || die "could not prepare the throwaway database"
# From migration 0011 the archive also grants to the sign-in role hrdb_login (Stage 8: a 0011 backup
# does not restore without it, because pg_dump does not include roles). The same applies to any real
# recovery: create hrdb_app and hrdb_login on the target cluster before pg_restore.
if "$PGBIN/pg_restore" -s -f - "$BACKUP" 2>/dev/null | grep -qE '(TO|FROM) hrdb_login\b'; then
  pg -d postgres -c "CREATE ROLE hrdb_login NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" \
    || die "could not create hrdb_login on the throwaway"
fi
sha_ok || die "SHA-256 changed before the restore"
"$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB" --single-transaction --exit-on-error "$BACKUP" \
  >"$WORK/restore.log" 2>&1 || die "the restore into the throwaway failed (see $WORK/restore.log with KEEP=1)"
PGOPTIONS='-c default_transaction_read_only=on' pg -d "$DB" -At -f "$REPO/scripts/db/schema_fingerprint.sql" \
  -f "$REPO/db/evidence/baseline/inventory.sql" -f "$REPO/scripts/db/data_digest.sql" > "$WORK/restored.txt" \
  || die "could not fingerprint the restore"
norm() { tr -d '\r' < "$1" | grep -v '^SET$'; }   # psql without -q also prints "SET"
DIFF=$(diff <(norm "$EXPECT") <(norm "$WORK/restored.txt") | grep '^[<>]' | cut -c3- | cut -d'|' -f1-2 \
       | sed 's/^data|/data:/' | cut -d'|' -f1 | sort -u | tr '\n' ' ')
UNEXPECTED=""
for c in $DIFF; do case " $ALLOWED " in *" $c "*) ;; *) UNEXPECTED="$UNEXPECTED $c";; esac; done
echo "VERIFY|3|restored into a throwaway; differences from the source: [ $DIFF] (allowed: $ALLOWED)"
[ -z "$UNEXPECTED" ] || die "unexpected differences:$UNEXPECTED"
echo "VERIFY|OK|the backup is complete and restores to the same schema, grants and data"

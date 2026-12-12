# HRDB: shared helpers for THROWAWAY PostgreSQL clusters (source it from a Git Bash test script).
# Never touches the live server: every cluster is new, private, on 127.0.0.1, and never on 5433.
#
# The caller sets REPO, PGBIN, PORT and WORK, defines die(), then:
#   tc_guard            refuses unsafe settings (see below) - call before creating anything
#   tc_init             initdb like live hrdb27: UTF8, libc locale English_India.1252, SCRAM
#                       password sign-in for every connection (random superuser password)
#   tc_start            starts the cluster; tc_stop stops it
#   tc_set_password R   gives role R a random password, stored only in the cluster's private
#                       password file ($WORK/pgpass, used through PGPASSFILE)
#   tc_forget_password R  deletes role R's line from that password file
#   tc_cleanup          stops the cluster and deletes $WORK (which tc_guard required to be new or
#                       empty, so only this run's files are deleted); KEEP=1 keeps it
#   tc_log_hits         counts lines of the server log that match a pattern (for PII checks)
# Guards (tc_guard): PORT must be a number 1024-65535 other than 5433 and not already in use;
# WORK must be absent or an empty directory and outside the repository (compared ignoring case,
# as Windows paths are). The live database's settings were read (read-only) on 2026-12-12:
# UTF8, libc, English_India.1252 for collate, ctype and messages; logging defaults
# (log_min_error_statement=error, log_error_verbosity=default).

LIVE_LOCALE="English_India.1252"

tc_lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

tc_guard() {
  case "$PORT" in ''|*[!0-9]*) die "PORT must be a number (got '$PORT')";; esac
  [ "$PORT" -ge 1024 ] && [ "$PORT" -le 65535 ] || die "PORT must be between 1024 and 65535"
  [ "$PORT" -ne 5433 ] || die "port 5433 is the live hrdb27 server"
  if netstat -ano 2>/dev/null | grep LISTENING | grep -qE "[:.]$PORT\s"; then die "port $PORT is already in use"; fi
  [ -n "$WORK" ] || die "WORK is empty"
  if [ -e "$WORK" ]; then
    [ -d "$WORK" ] || die "WORK exists and is not a directory"
    [ -z "$(ls -A "$WORK" 2>/dev/null)" ] || die "WORK ($WORK) is not empty; give a new or empty folder"
  fi
  local w r
  w=$(tc_lower "$(cygpath -m "$WORK")"); r=$(tc_lower "$(cygpath -m "$REPO")")
  case "$w/" in "$r"/*) die "WORK must be outside the repository";; esac
  case "$w" in *onedrive*) die "WORK must not be inside OneDrive (it would be synced)";; esac
}

tc_random() { python -c "import secrets; print(secrets.token_urlsafe(24))"; }

tc_init() {
  mkdir -p "$WORK" || die "cannot create $WORK"
  WORK=$(cygpath -m "$WORK")
  export PGPASSFILE="$WORK/pgpass"
  local pw; pw=$(tc_random)
  ( umask 077; printf '%s\n' "$pw" > "$WORK/initdb.pw"; printf '127.0.0.1:%s:*:postgres:%s\n' "$PORT" "$pw" > "$PGPASSFILE" )
  "$PGBIN/initdb" -D "$WORK/data" -U postgres --auth=scram-sha-256 --pwfile="$WORK/initdb.pw" \
     -E UTF8 --locale-provider=libc --locale="$LIVE_LOCALE" >"$WORK/initdb.log" 2>&1
  local rc=$?
  rm -f "$WORK/initdb.pw"
  [ $rc -eq 0 ] || die "initdb failed (see $WORK/initdb.log)"
  unset pw
}

tc_start() {
  "$PGBIN/pg_ctl" -D "$WORK/data" -l "$WORK/server.log" -o "-p $PORT -c listen_addresses=127.0.0.1" -w start >/dev/null \
    || die "cluster did not start"
}
tc_stop() { "$PGBIN/pg_ctl" -D "$WORK/data" -m fast -w stop >/dev/null 2>&1; }

tc_set_password() {   # tc_set_password <role>; the password never appears on a command line
  local pw; pw=$(tc_random)
  printf "SET log_statement = 'none';\nSET log_min_error_statement = 'panic';\nALTER ROLE %s PASSWORD '%s';\n" "$1" "$pw" \
    | "$PGBIN/psql" -X -w -q -h 127.0.0.1 -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 >/dev/null \
    || die "could not set a password for $1"
  tc_forget_password "$1"   # libpq uses the FIRST matching line, so an old one must go
  printf '127.0.0.1:%s:*:%s:%s\n' "$PORT" "$1" "$pw" >> "$PGPASSFILE"
  unset pw
}

tc_forget_password() { sed -i "/^127\.0\.0\.1:$PORT:\*:$1:/d" "$PGPASSFILE"; }

tc_log_hits() { grep -ciE "$1" "$WORK/server.log" 2>/dev/null || true; }

tc_cleanup() {
  if [ "${KEEP:-0}" = 1 ]; then echo "KEPT|cluster on 127.0.0.1:$PORT, files in $WORK"; return; fi
  tc_stop
  rm -rf "$WORK"
  echo "CLEANUP|cluster stopped; $WORK deleted"
}

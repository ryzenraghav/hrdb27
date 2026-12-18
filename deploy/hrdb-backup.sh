#!/usr/bin/env bash
# HRDB pilot: nightly backup on the server (run by hrdb-backup.timer as the postgres OS user).
#  1. pg_dump -Fc of hrdb27 in a read-only session, SHA-256 beside it, table of contents checked;
#  2. kept locally for KEEP_DAYS (default 14) in /var/backups/hrdb (folder 0700, files 0600);
#  3. Stage 8.1: an ENCRYPTED copy for off-host storage in /var/backups/hrdb/offsite, made with `age`
#     to the public key(s) in /etc/hrdb/backup-age-recipients. The server holds only public keys, so
#     neither it nor the off-host store can decrypt; the private key stays offline with the owner.
#     The off-host copy is PULLED by another machine (deploy/README.md section 5): this script never
#     sends data anywhere.
#  4. 16 Dec 2026: the off-host PULL needs read access to the encrypted copies only. If the group
#     HRDB_PULL_GROUP (default hrdbpull) exists and the postgres OS user is in it, the folder can be
#     entered (0710, not listed) and offsite/ is readable by that group (0750, files 0640). The plain
#     dumps stay 0600 and unreadable to it. Without the group nothing changes (0700/0600).
# Restore test (weekly, on another machine): decrypt, `sha256sum -c`, then scripts/db/verify_backup.sh
# (create hrdb_app and hrdb_login first; verify_backup.sh does that on its throwaway).
set -euo pipefail
DIR=${HRDB_BACKUP_DIR:-/var/backups/hrdb}
OFFSITE="$DIR/offsite"
RECIPIENTS=${HRDB_BACKUP_RECIPIENTS:-/etc/hrdb/backup-age-recipients}
KEEP_DAYS=${KEEP_DAYS:-14}
PULL_GROUP=${HRDB_PULL_GROUP:-hrdbpull}
umask 077
mkdir -p "$DIR" "$OFFSITE"
chmod 0700 "$DIR" "$OFFSITE"
PULL=""
if getent group "$PULL_GROUP" >/dev/null 2>&1 && id -nG | tr ' ' '\n' | grep -qx "$PULL_GROUP"; then
  PULL=$PULL_GROUP
  chgrp "$PULL" "$DIR" "$OFFSITE"
  chmod 0710 "$DIR"; chmod 0750 "$OFFSITE"
fi
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
NAME="hrdb27-$STAMP.dump"
F="$DIR/$NAME"
PGOPTIONS='-c default_transaction_read_only=on' pg_dump -Fc -d hrdb27 -f "$F.partial"
mv "$F.partial" "$F"
( cd "$DIR" && sha256sum "$NAME" > "$NAME.sha256" )
pg_restore -l "$F" > /dev/null   # the table of contents must be readable
if [ -s "$RECIPIENTS" ]; then
  age -R "$RECIPIENTS" -o "$OFFSITE/$NAME.age.partial" "$F"
  mv "$OFFSITE/$NAME.age.partial" "$OFFSITE/$NAME.age"
  cp "$F.sha256" "$OFFSITE/$NAME.sha256"                              # hash of the PLAIN dump: check after decrypting
  ( cd "$OFFSITE" && sha256sum "$NAME.age" > "$NAME.age.sha256" )   # transfer check
  if [ -n "$PULL" ]; then
    chgrp "$PULL" "$OFFSITE/$NAME.age" "$OFFSITE/$NAME.sha256" "$OFFSITE/$NAME.age.sha256"
    chmod 0640 "$OFFSITE/$NAME.age" "$OFFSITE/$NAME.sha256" "$OFFSITE/$NAME.age.sha256"
  fi
  find "$OFFSITE" -maxdepth 1 -name 'hrdb27-*' -mtime +"$KEEP_DAYS" -delete
else
  echo "WARNING: $RECIPIENTS is missing or empty: no encrypted off-host copy was made" >&2
fi
find "$DIR" -maxdepth 1 -name 'hrdb27-*.dump*' -mtime +"$KEEP_DAYS" -delete
echo "backup ok: $NAME $(cut -d' ' -f1 "$F.sha256")"

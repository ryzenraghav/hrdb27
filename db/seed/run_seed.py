"""HRDB initial seed runner: the ONLY supported way to run db/seed/seed_initial_users.psql.

  python db/seed/run_seed.py check   --users U.csv --teams T.txt
  python db/seed/run_seed.py dry-run --users U.csv --teams T.txt --host localhost --port 5433 --dbname hrdb27
  python db/seed/run_seed.py live    --users U.csv --teams T.txt --host localhost --port 5433 --dbname hrdb27 \
                                     --confirm-target hrdb27@5433 --confirm-sysid <id> --users-sha256 <hex> --teams-sha256 <hex>

What it does, in order (design: db/seed/README.md):
  1. Reads both files as bytes (at most 1 MiB each) and computes their SHA-256.
  2. Checks their STRUCTURE before anything reaches PostgreSQL: strict UTF-8 (a BOM only at the very
     start), one line-ending style (LF or CRLF, no bare CR), no NUL, no blank line, no "\\." line,
     strict RFC 4180 quoting (a quote only around a whole field, doubled inside; so no quoted field
     can span lines), exactly 4 fields per users record with the header email,name,role,team (any
     order), exactly 1 field per team-list line. (Counts and content rules - 92 users, 6 teams,
     emails, names, roles - are checked by the database script, which reports them in detail.) Every problem is reported by
     line number and kind only: no field value, email or name is ever printed.
     Why: a structurally broken row would make COPY fail, and PostgreSQL then quotes that row in
     its error context, which also goes to the server log.
  3. Live only: refuses unless --users-sha256 and --teams-sha256 equal the hashes the dry run
     printed, so the live run uses exactly the files that passed the dry run.
  4. Copies exactly the checked bytes into a new private temporary folder, runs psql as hrdb_seed
     (-X -w: no psqlrc, password only from the password file; PGPASSWORD is removed from psql's
     environment) on those copies, then deletes the folder, whatever happened.
After bootstrap (2026-12-20): when db/seed/run_bootstrap_admins.py has already added the two approved
admins, add --after-bootstrap --approved-admins-sha256 <pin> to dry-run and live. The file is still the
full 92-user roster; the database script then requires exactly the two bootstrapped admins (equal to
the file's admin rows and to the approved pair), keeps them unchanged and adds the EDs, teams and
members. Without --after-bootstrap nothing changes (an empty database is required), and
--approved-admins-sha256 alone is refused.
Exit status: 0 success; 2 refused before psql ran; otherwise psql's own status.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

MAX_BYTES = 1024 * 1024
MAX_RECORDS = 1000
HEADER = {"email", "name", "role", "team"}
# --host and --dbname must be plain names: no connection string (host=..., postgresql://...), no
# host list, no service. The database script still confirms the server it actually reached.
HOST_NAME = re.compile(r"[A-Za-z0-9.:-]{1,253}")
DB_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,62}")
SCRIPT = Path(__file__).resolve().with_name("seed_initial_users.psql")
DEFAULT_PSQL = Path("C:/Program Files/PostgreSQL/19/bin/psql.exe")
HEX64 = re.compile(r"^[0-9a-f]{64}$")


class FieldError(Exception):
    """A line that is not strict RFC 4180 CSV. The message never contains the line's text."""


def parse_line(line: str) -> list[str]:
    """Split one physical line into fields, accepting only strict RFC 4180 quoting.

    Accepted: unquoted fields without any double quote; quoted fields "..." with "" for a quote,
    followed directly by a comma or the end of the line. Every accepted line is parsed identically
    by PostgreSQL's COPY ... (FORMAT csv). Anything else is refused rather than guessed.
    """
    fields: list[str] = []
    i, n = 0, len(line)
    while True:
        if i < n and line[i] == '"':
            i += 1
            buf: list[str] = []
            while True:
                if i >= n:
                    raise FieldError("a quoted field is not closed on this line (fields may not span lines)")
                c = line[i]
                if c == '"':
                    if i + 1 < n and line[i + 1] == '"':
                        buf.append('"')
                        i += 2
                        continue
                    i += 1
                    break
                buf.append(c)
                i += 1
            fields.append("".join(buf))
            if i == n:
                return fields
            if line[i] != ",":
                raise FieldError("text follows a closing quote")
            i += 1
            if i == n:
                fields.append("")
                return fields
        else:
            j = line.find(",", i)
            segment = line[i:] if j < 0 else line[i:j]
            if '"' in segment:
                raise FieldError("a double quote inside a field that does not start with a quote")
            fields.append(segment)
            if j < 0:
                return fields
            i = j + 1
            if i == n:
                fields.append("")
                return fields


def split_lines(data: bytes, label: str, errors: list[str]) -> list[str] | None:
    """Decode and split a file; record structural errors. Returns the lines, or None if unusable."""
    if len(data) == 0:
        errors.append(f"{label}: the file is empty")
        return None
    if len(data) > MAX_BYTES:
        errors.append(f"{label}: the file is larger than {MAX_BYTES} bytes")
        return None
    if data.startswith(b"\xef\xbb\xbf"):
        data = data[3:]
    try:
        text = data.decode("utf-8", errors="strict")
    except UnicodeDecodeError as e:
        errors.append(f"{label} line {data[:e.start].count(b'\n') + 1}: not valid UTF-8")
        return None
    if "\x00" in text:
        errors.append(f"{label} line {text[:text.index(chr(0))].count(chr(10)) + 1}: contains a NUL character")
        return None
    if "\ufeff" in text:
        errors.append(f"{label} line {text[:text.index(chr(0xFEFF))].count(chr(10)) + 1}: byte order mark inside the file")
        return None
    bare_cr = re.search(r"\r(?!\n)", text)
    if bare_cr:
        errors.append(f"{label} line {text[:bare_cr.start()].count(chr(10)) + 1}: carriage return without line feed")
        return None
    crlf = "\r\n" in text
    lf_only = re.search(r"(?<!\r)\n", text)
    if crlf and lf_only:
        errors.append(f"{label} line {text[:lf_only.start()].count(chr(10)) + 1}: mixed line endings (LF and CRLF)")
        return None
    term = "\r\n" if crlf else "\n"
    if text.endswith(term):
        text = text[: -len(term)]
    return text.split(term)


def check_file(data: bytes, label: str, kind: str) -> tuple[list[str], int]:
    """Structural check of one file. Returns (errors, number of records after the header)."""
    errors: list[str] = []
    lines = split_lines(data, label, errors)
    if lines is None:
        return errors, 0
    expected_fields = 4 if kind == "users" else 1
    for no, line in enumerate(lines, start=1):
        if line == "":
            errors.append(f"{label} line {no}: blank line")
            continue
        if line == "\\.":
            errors.append(f"{label} line {no}: a line consisting of \\. is not allowed")
            continue
        try:
            fields = parse_line(line)
        except FieldError as e:
            errors.append(f"{label} line {no}: {e}")
            continue
        if len(fields) != expected_fields:
            errors.append(f"{label} line {no}: {len(fields)} field(s), expected {expected_fields}")
            continue
        if kind == "users" and no == 1 and {f.strip().lower() for f in fields} != HEADER:
            errors.append(f"{label} line 1: the header must be email,name,role,team (any order, any case)")
    # The exact counts (92 users, 6 teams, per role and per team) are checked by the database script,
    # which reports them in detail; here only a sanity limit.
    records = len(lines) - (1 if kind == "users" else 0)
    if records > MAX_RECORDS:
        errors.append(f"{label}: {records} records; more than {MAX_RECORDS} is not a plausible seed file")
    return errors, records


def prevalidate(users: bytes, teams: bytes) -> list[str]:
    return check_file(users, "users file", "users")[0] + check_file(teams, "team list", "teams")[0]


def read_input(path: str) -> bytes:
    p = Path(path)
    if not p.is_file():
        raise SystemExit(f"PREVALIDATE|REFUSED|not a file: {p.name}")
    with p.open("rb") as f:
        data = f.read(MAX_BYTES + 1)
    return data


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def psql_env() -> dict[str, str]:
    env = dict(os.environ)
    # PGHOSTADDR would override -h; PGSERVICEFILE and PGSYSCONFDIR choose connection-service files.
    for var in ("PGPASSWORD", "PGOPTIONS", "PGUSER", "PGDATABASE", "PGHOST", "PGPORT", "PGSERVICE", "PSQLRC",
                "PGHOSTADDR", "PGSERVICEFILE", "PGSYSCONFDIR"):
        env.pop(var, None)
    return env


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="HRDB initial seed runner (see the module docstring).")
    ap.add_argument("mode", choices=["check", "dry-run", "live"])
    ap.add_argument("--users", required=True)
    ap.add_argument("--teams", required=True)
    ap.add_argument("--host")
    ap.add_argument("--port", type=int)
    ap.add_argument("--dbname")
    ap.add_argument("--psql", default=str(DEFAULT_PSQL) if DEFAULT_PSQL.exists() else "psql")
    ap.add_argument("--confirm-target", default="")
    ap.add_argument("--confirm-sysid", default="")
    ap.add_argument("--users-sha256", default="")
    ap.add_argument("--teams-sha256", default="")
    ap.add_argument("--after-bootstrap", action="store_true")
    ap.add_argument("--approved-admins-sha256", default="")
    a = ap.parse_args(argv)

    users, teams = read_input(a.users), read_input(a.teams)
    hu, ht = sha256(users), sha256(teams)
    errors = prevalidate(users, teams)
    for e in errors:
        print(f"PREVALIDATE|ERROR|{e}")
    if errors:
        print(f"PREVALIDATE|INVALID|{len(errors)} structural error(s); nothing was sent to the database")
        return 2
    print("PREVALIDATE|OK|both files are well-formed UTF-8 CSV (counts and rules are checked by the database script)")
    print(f"PREVALIDATE|SHA256|users {hu}|teams {ht}")
    if a.mode == "check":
        return 0

    if not a.host or a.port is None or not a.dbname:
        print("RUNNER|REFUSED|give --host, --port and --dbname")
        return 2
    if not 1 <= a.port <= 65535:
        print("RUNNER|REFUSED|--port must be 1-65535")
        return 2
    if not HOST_NAME.fullmatch(a.host) or not DB_NAME.fullmatch(a.dbname):
        print("RUNNER|REFUSED|--host and --dbname must be a plain host name or address and a plain database name (no connection string)")
        return 2
    extra: list[str] = []
    pin = a.approved_admins_sha256.strip().lower()
    if a.after_bootstrap:
        if not HEX64.match(pin):
            print("RUNNER|REFUSED|--after-bootstrap needs --approved-admins-sha256 from the written approval of the two admins")
            return 2
        extra = ["-v", "after_bootstrap=yes", "-v", f"approved_admins_sha256={pin}"]
    elif pin:
        print("RUNNER|REFUSED|--approved-admins-sha256 is only used with --after-bootstrap")
        return 2
    if a.mode == "live":
        want_u, want_t = a.users_sha256.strip().lower(), a.teams_sha256.strip().lower()
        if not HEX64.match(want_u) or not HEX64.match(want_t):
            print("RUNNER|REFUSED|a live run needs --users-sha256 and --teams-sha256 from the dry run")
            return 2
        if want_u != hu or want_t != ht:
            print("RUNNER|REFUSED|the input files changed since the dry run (SHA-256 differs); dry-run them again")
            return 2
        if not a.confirm_target or not a.confirm_sysid.isdigit():
            print("RUNNER|REFUSED|a live run needs --confirm-target <database>@<port> and --confirm-sysid <system identifier>")
            return 2
        extra += ["-v", "dry_run=false", "-v", f"confirm_target={a.confirm_target}", "-v", f"confirm_sysid={a.confirm_sysid}"]

    workdir = Path(tempfile.mkdtemp(prefix="hrdb-seed-"))
    try:
        users_copy, teams_copy = workdir / "users.csv", workdir / "teams.txt"
        users_copy.write_bytes(users)
        teams_copy.write_bytes(teams)
        if sha256(users_copy.read_bytes()) != hu or sha256(teams_copy.read_bytes()) != ht:
            print("RUNNER|REFUSED|the private copy does not match the checked bytes")
            return 2
        cmd = [
            a.psql, "-X", "-w", "-h", a.host, "-p", str(a.port), "-U", "hrdb_seed", "-d", a.dbname,
            "-v", f"users_file={users_copy.as_posix()}", "-v", f"teams_file={teams_copy.as_posix()}",
            "-v", f"users_sha256={hu}", "-v", f"teams_sha256={ht}", "-v", "prevalidated=yes",
            *extra, "-f", SCRIPT.as_posix(),
        ]
        sys.stdout.flush()
        return subprocess.run(cmd, env=psql_env(), check=False).returncode
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())

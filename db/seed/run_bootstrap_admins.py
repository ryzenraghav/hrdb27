"""HRDB production admin bootstrap runner: the ONLY supported way to run db/seed/bootstrap_admins.psql.

  python -I db/seed/run_bootstrap_admins.py pin     < two approved emails, one per line, on stdin
  python -I db/seed/run_bootstrap_admins.py check   --users A.csv
  python -I db/seed/run_bootstrap_admins.py dry-run --users A.csv --host H --port P --dbname hrdb27 \
                                                   --approved-admins-sha256 <pin>
  python -I db/seed/run_bootstrap_admins.py live    --users A.csv --host H --port P --dbname hrdb27 \
                                                   --approved-admins-sha256 <pin> --users-sha256 <hex> \
                                                   --confirm-target hrdb27@P --confirm-sysid <id>

It adds the two approved admins to an EMPTY hrdb27 so they can sign in before the rest of the roster
exists; the 6 teams, 6 EDs and 84 members follow with run_seed.py --after-bootstrap. It is separate
from the local-testing two-admin mode (run_admin_seed.py), whose port and marker rules do not apply.

The pin (--approved-admins-sha256) is the SHA-256 of the two approved admin emails, lowercased and
trimmed, sorted bytewise and joined by one newline (no final newline). It is an identity-pair
CONSISTENCY CHECK, not a secret and not an authentication or authorisation mechanism: anyone who knows
the two emails can compute it. It only ties a run to the pair the owner approved; the database script
recomputes it from the file and refuses any other pair. Access control is the superuser-provisioned
seed role, the server's sign-in and the target confirmation. `pin` computes it from stdin, so the
emails never appear on a command line. Record it with the owner's written approval, outside Git, only
because it is derived from two email addresses (personal data).

It reuses run_seed.py's functions unchanged (loaded from the file next to this one): reading at most
1 MiB, the structural check of the users file (strict UTF-8, one line-ending style, no NUL, no blank
line, strict RFC 4180 quoting, exactly 4 fields, header email,name,role,team), SHA-256, and the
cleaned psql environment (PGPASSWORD, PGOPTIONS and the other PG* variables removed). A live run must
give the dry run's SHA-256 and confirm the target and system identifier; psql runs as hrdb_seed
(-X -w) on a private copy of exactly the checked bytes. The database script makes every other check.
Exit status: 0 success; 2 refused before psql ran; otherwise psql's own status.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "bootstrap_admins.psql"
EMAIL = re.compile(r"[a-z0-9._%+-]+@svce\.ac\.in")


def _load_run_seed():
    # Loaded by path: with python -I the script's folder is not on sys.path. No __pycache__ is
    # written into the repository.
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("hrdb_run_seed", HERE / "run_seed.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


rs = _load_run_seed()


def admins_pin(emails: list[str]) -> str:
    """The pin of a pair of emails, exactly as bootstrap_admins.psql computes it (boot_fingerprint)."""
    norm = sorted(e.strip(" ").lower() for e in emails)   # btrim() trims spaces; sorted() is bytewise for ASCII
    return hashlib.sha256("\n".join(norm).encode("utf-8")).hexdigest()


def pin_from_stdin() -> int:
    lines = [ln.strip(" \r\n") for ln in sys.stdin.read().split("\n")]
    emails = [ln.lower() for ln in lines if ln != ""]
    if len(emails) != 2:
        print(f"PIN|REFUSED|give exactly 2 emails, one per line (found {len(emails)})")
        return 2
    if not all(EMAIL.fullmatch(e) and len(e) <= 255 for e in emails):
        print("PIN|REFUSED|each email must be letters, digits and . _ % + - ending exactly in @svce.ac.in")
        return 2
    if emails[0] == emails[1]:
        print("PIN|REFUSED|the two emails must differ")
        return 2
    print(f"PIN|APPROVED-ADMINS-SHA256|{admins_pin(emails)}")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="HRDB production admin bootstrap runner (see the module docstring).")
    ap.add_argument("mode", choices=["pin", "check", "dry-run", "live"])
    ap.add_argument("--users")
    ap.add_argument("--host")
    ap.add_argument("--port", type=int)
    ap.add_argument("--dbname")
    ap.add_argument("--psql", default=str(rs.DEFAULT_PSQL) if rs.DEFAULT_PSQL.exists() else "psql")
    ap.add_argument("--approved-admins-sha256", default="")
    ap.add_argument("--confirm-target", default="")
    ap.add_argument("--confirm-sysid", default="")
    ap.add_argument("--users-sha256", default="")
    a = ap.parse_args(argv)

    if a.mode == "pin":
        return pin_from_stdin()
    if not a.users:
        print("RUNNER|REFUSED|give --users")
        return 2

    users = rs.read_input(a.users)
    hu = rs.sha256(users)
    errors = rs.check_file(users, "users file", "users")[0]
    for e in errors:
        print(f"PREVALIDATE|ERROR|{e}")
    if errors:
        print(f"PREVALIDATE|INVALID|{len(errors)} structural error(s); nothing was sent to the database")
        return 2
    print("PREVALIDATE|OK|the users file is well-formed UTF-8 CSV (counts, rules and the approved pair are checked by the database script)")
    print(f"PREVALIDATE|SHA256|users {hu}")
    if a.mode == "check":
        return 0

    if not a.host or a.port is None or not a.dbname:
        print("RUNNER|REFUSED|give --host, --port and --dbname")
        return 2
    if not 1 <= a.port <= 65535:
        print("RUNNER|REFUSED|--port must be 1-65535")
        return 2
    if not rs.HOST_NAME.fullmatch(a.host) or not rs.DB_NAME.fullmatch(a.dbname):
        print("RUNNER|REFUSED|--host and --dbname must be a plain host name or address and a plain database name (no connection string)")
        return 2
    pin = a.approved_admins_sha256.strip().lower()
    if not rs.HEX64.match(pin):
        print("RUNNER|REFUSED|give --approved-admins-sha256, the identity-pair check recorded with the approval of the two admins (see the pin mode)")
        return 2
    extra: list[str] = []
    if a.mode == "live":
        want_u = a.users_sha256.strip().lower()
        if not rs.HEX64.match(want_u):
            print("RUNNER|REFUSED|a live run needs --users-sha256 from the dry run")
            return 2
        if want_u != hu:
            print("RUNNER|REFUSED|the input file changed since the dry run (SHA-256 differs); dry-run it again")
            return 2
        if not a.confirm_target or not a.confirm_sysid.isdigit():
            print("RUNNER|REFUSED|a live run needs --confirm-target <database>@<port> and --confirm-sysid <system identifier>")
            return 2
        extra = ["-v", "dry_run=false", "-v", f"confirm_target={a.confirm_target}", "-v", f"confirm_sysid={a.confirm_sysid}"]

    workdir = Path(tempfile.mkdtemp(prefix="hrdb-bootstrap-"))
    try:
        users_copy = workdir / "users.csv"
        users_copy.write_bytes(users)
        if rs.sha256(users_copy.read_bytes()) != hu:
            print("RUNNER|REFUSED|the private copy does not match the checked bytes")
            return 2
        cmd = [
            a.psql, "-X", "-w", "-h", a.host, "-p", str(a.port), "-U", "hrdb_seed", "-d", a.dbname,
            "-v", f"users_file={users_copy.as_posix()}", "-v", f"users_sha256={hu}", "-v", "prevalidated=yes",
            "-v", f"approved_admins_sha256={pin}", *extra, "-f", SCRIPT.as_posix(),
        ]
        sys.stdout.flush()
        return subprocess.run(cmd, env=rs.psql_env(), check=False).returncode
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())

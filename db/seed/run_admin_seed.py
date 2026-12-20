"""HRDB two-admin seed runner for a LOCAL TESTING copy of hrdb27: the ONLY supported way to run
db/seed/seed_admins_only.psql. Never for production: production uses run_seed.py (92 users, 6 teams).

  python db/seed/run_admin_seed.py check   --users U.csv
  python db/seed/run_admin_seed.py dry-run --users U.csv --host localhost --port 5433 --dbname hrdb27
  python db/seed/run_admin_seed.py live    --users U.csv --host localhost --port 5433 --dbname hrdb27 \
                                           --confirm-target hrdb27@5433 --confirm-sysid <id> --users-sha256 <hex>

It reuses run_seed.py's own functions unchanged (loaded from the file next to this one): reading at
most 1 MiB, the structural check of the users file (strict UTF-8, one line-ending style, no NUL,
no blank line, strict RFC 4180 quoting, exactly 4 fields, header email,name,role,team), SHA-256,
and the cleaned psql environment (PGPASSWORD, PGOPTIONS and the other PG* variables removed).
Then, as run_seed.py does: a live run must give the dry run's SHA-256 and confirm the target and
system identifier; psql runs as hrdb_seed (-X -w) on a private copy of exactly the checked bytes.
Additionally it refuses port 5432 (the production port) before connecting. The database script
makes every other check (marker, invariant, audit, counts, roles, names, emails).
Exit status: 0 success; 2 refused before psql ran; otherwise psql's own status.
"""
from __future__ import annotations

import argparse
import importlib.util
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "seed_admins_only.psql"
PRODUCTION_PORT = 5432


def _load_run_seed():
    # Loaded by path: with python -I the script's folder is not on sys.path. No __pycache__ is
    # written into the repository.
    sys.dont_write_bytecode = True
    spec = importlib.util.spec_from_file_location("hrdb_run_seed", HERE / "run_seed.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


rs = _load_run_seed()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="HRDB two-admin seed runner, local testing only (see the module docstring).")
    ap.add_argument("mode", choices=["check", "dry-run", "live"])
    ap.add_argument("--users", required=True)
    ap.add_argument("--host")
    ap.add_argument("--port", type=int)
    ap.add_argument("--dbname")
    ap.add_argument("--psql", default=str(rs.DEFAULT_PSQL) if rs.DEFAULT_PSQL.exists() else "psql")
    ap.add_argument("--confirm-target", default="")
    ap.add_argument("--confirm-sysid", default="")
    ap.add_argument("--users-sha256", default="")
    a = ap.parse_args(argv)

    users = rs.read_input(a.users)
    hu = rs.sha256(users)
    errors = rs.check_file(users, "users file", "users")[0]
    for e in errors:
        print(f"PREVALIDATE|ERROR|{e}")
    if errors:
        print(f"PREVALIDATE|INVALID|{len(errors)} structural error(s); nothing was sent to the database")
        return 2
    print("PREVALIDATE|OK|the users file is well-formed UTF-8 CSV (counts and rules are checked by the database script)")
    print(f"PREVALIDATE|SHA256|users {hu}")
    if a.mode == "check":
        return 0

    if not a.host or a.port is None or not a.dbname:
        print("RUNNER|REFUSED|give --host, --port and --dbname")
        return 2
    if not 1 <= a.port <= 65535:
        print("RUNNER|REFUSED|--port must be 1-65535")
        return 2
    if a.port == PRODUCTION_PORT:
        print(f"RUNNER|REFUSED|port {PRODUCTION_PORT} is the production port; the two-admin seed is for a local testing database only")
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

    workdir = Path(tempfile.mkdtemp(prefix="hrdb-admin-seed-"))
    try:
        users_copy = workdir / "users.csv"
        users_copy.write_bytes(users)
        if rs.sha256(users_copy.read_bytes()) != hu:
            print("RUNNER|REFUSED|the private copy does not match the checked bytes")
            return 2
        cmd = [
            a.psql, "-X", "-w", "-h", a.host, "-p", str(a.port), "-U", "hrdb_seed", "-d", a.dbname,
            "-v", f"users_file={users_copy.as_posix()}", "-v", f"users_sha256={hu}", "-v", "prevalidated=yes",
            *extra, "-f", SCRIPT.as_posix(),
        ]
        sys.stdout.flush()
        return subprocess.run(cmd, env=rs.psql_env(), check=False).returncode
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())

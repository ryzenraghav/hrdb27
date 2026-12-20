"""Generate SYNTHETIC inputs for the two-admin seed test (tests/db/seed/run_admin_seed_test.sh).

Every person here is fake (seedtest.*@svce.ac.in, "Synthetic Admin ..."), used only in a throwaway
database. Real seed files are never generated or committed.

Usage: python make_admin_seed_inputs.py <output directory: new or empty, outside the repository>
Writes one users CSV per test case.
"""
import csv
import sys
from pathlib import Path

HEADER = ("email", "name", "role", "team")
ZWSP, NBSP = "\u200b", "\u00a0"
A1 = {"email": "seedtest.admin1@svce.ac.in", "name": "Synthetic Admin One", "role": "admin", "team": ""}
A2 = {"email": "seedtest.admin2@svce.ac.in", "name": "Synthetic Admin Two", "role": "admin", "team": ""}


def write_csv(path, rows, out_header=HEADER, eol="\n", bom=False):
    with open(path, "w", encoding="utf-8-sig" if bom else "utf-8", newline="") as f:
        w = csv.writer(f, lineterminator=eol)
        w.writerow(out_header)
        for r in rows:
            w.writerow([r[c] for c in HEADER])


def with_(base, **kw):
    r = dict(base)
    r.update(kw)
    return r


def main(out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    cases = {
        # Valid: plain, and with a BOM, CRLF, NBSP in a name, mixed case and spaces in an email,
        # and the columns in another order.
        "valid.csv": [A1, A2],
        "valid_crlf.csv": [A1, A2],
        # Rejections.
        "one_admin.csv": [A1],
        "three_admins.csv": [A1, A2, with_(A1, email="seedtest.admin3@svce.ac.in", name="Synthetic Admin Three")],
        "extra_ed.csv": [A1, A2, {"email": "seedtest.t1.ed@svce.ac.in", "name": "Synthetic ED T1", "role": "ed", "team": "Synthetic Team 1"}],
        "dup_email.csv": [A1, with_(A2, email="  SeedTest.Admin1@SVCE.ac.in ")],
        "role_ed.csv": [A1, with_(A2, role="ed")],
        "role_member.csv": [A1, with_(A2, role="member")],
        "role_blank.csv": [A1, with_(A2, role="")],
        "admin_with_team.csv": [A1, with_(A2, team="Synthetic Team 1")],
        "team_zero_width.csv": [A1, with_(A2, team=ZWSP)],
        "name_missing.csv": [A1, with_(A2, name="")],
        "name_blank_spaces.csv": [A1, with_(A2, name=f"  {NBSP} ")],
        "name_zero_width.csv": [A1, with_(A2, name=f"Synthetic{ZWSP}Admin Two")],
        "name_too_long.csv": [A1, with_(A2, name="Synthetic " + "x" * 150)],
        "email_missing.csv": [A1, with_(A2, email="")],
        "bad_domain.csv": [A1, with_(A2, email="seedtest.admin2@gmail.com")],
        "domain_suffix.csv": [A1, with_(A2, email="seedtest.admin2@svce.ac.in.example.com")],
    }
    for name, rows in cases.items():
        write_csv(out / name, rows, eol="\r\n" if name == "valid_crlf.csv" else "\n")
    # Valid variants that exercise the normalisation shared with the full seed.
    write_csv(out / "valid_variants.csv",
              [with_(A1, email="  SeedTest.Admin1@SVCE.ac.in ", name=f"Synthetic{NBSP}Admin   One"), A2],
              bom=True)
    with open(out / "valid_reordered.csv", "w", encoding="utf-8", newline="") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(("Role", "TEAM", "Name", "Email"))
        for r in (A1, A2):
            w.writerow((r["role"], r["team"], r["name"], r["email"]))
    # Structural rejections: stopped by the runner before PostgreSQL.
    with open(out / "bad_header.csv", "w", encoding="utf-8", newline="") as f:
        f.write("email,name,role,group\n" + "\n".join(f"{r['email']},{r['name']},admin," for r in (A1, A2)) + "\n")
    with open(out / "five_fields.csv", "w", encoding="utf-8", newline="") as f:
        f.write("email,name,role,team\n" + f"{A1['email']},{A1['name']},admin,,\n{A2['email']},{A2['name']},admin,\n")
    with open(out / "blank_line.csv", "w", encoding="utf-8", newline="") as f:
        f.write("email,name,role,team\n" + f"{A1['email']},{A1['name']},admin,\n\n{A2['email']},{A2['name']},admin,\n")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: make_admin_seed_inputs.py <output directory>")
    main(Path(sys.argv[1]))

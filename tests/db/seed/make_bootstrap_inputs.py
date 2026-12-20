"""Generate SYNTHETIC inputs for the production admin bootstrap test (tests/db/seed/run_bootstrap_test.sh).

Every team and person here is fake ("Synthetic Team N", seedtest.*@svce.ac.in) and exists only in a
throwaway database. Real seed files are never generated or committed. The 92-user roster is the full
seed rehearsal's own (make_seed_inputs.base_rows), so the bootstrap admins are its two admin rows.

Usage: python -I make_bootstrap_inputs.py <output directory: new or empty, outside the repository>
Writes boot_*.csv (bootstrap cases), roster_*.csv (full-roster continuation cases) and teams.txt.
"""
import importlib.util
import sys
from pathlib import Path

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("hrdb_make_seed_inputs", Path(__file__).resolve().with_name("make_seed_inputs.py"))
msi = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(msi)

NBSP, ZWSP = "\u00a0", "\u200b"
HEADER = ("email", "name", "role", "team")


def admins():
    return [dict(r) for r in msi.base_rows() if r["role"] == "admin"]


def with_(row, **kw):
    r = dict(row)
    r.update(kw)
    return r


def main(out):
    p = Path(out)
    if p.exists() and (not p.is_dir() or any(p.iterdir())):
        sys.exit(f"refusing: {p.name} exists and is not an empty directory")
    p.mkdir(parents=True, exist_ok=True)
    o = lambda name: str(p / name)
    a1, a2 = admins()
    other1 = with_(a1, email="seedtest.other1@svce.ac.in", name="Synthetic Other One")
    other2 = with_(a2, email="seedtest.other2@svce.ac.in", name="Synthetic Other Two")

    # ---- Bootstrap: valid --------------------------------------------------------------------
    msi.write_csv(o("boot_valid.csv"), [a1, a2], header=HEADER)
    # BOM, header in another order and case, an email with capitals and spaces, NBSP and repeated
    # spaces in a name, rows in the other order: normalises to exactly boot_valid.csv.
    msi.write_csv(o("boot_variants.csv"),
                  [with_(a2, name=f"  Synthetic{NBSP}Admin   Two "), with_(a1, email="  SeedTest.Admin1@SVCE.ac.in ")],
                  header=("role", "team", "name", "email"), bom=True, out_header=("ROLE", "Team", " name ", "Email"))

    # ---- Bootstrap: invalid identities -------------------------------------------------------
    cases = {
        "boot_unapproved_pair": [other1, other2],        # valid shape, not the approved pair
        "boot_one_unapproved": [a1, other2],             # one approved, one not
        "boot_one": [a1],
        "boot_three": [a1, a2, other1],
        "boot_role_ed": [a1, with_(a2, role="ed")],
        "boot_role_member": [a1, with_(a2, role="member")],
        "boot_team": [a1, with_(a2, team="Synthetic Team 1")],
        "boot_name_missing": [a1, with_(a2, name="")],
        "boot_name_zero_width": [a1, with_(a2, name=f"Synthetic{ZWSP}Admin Two")],
        "boot_bad_domain": [a1, with_(a2, email="seedtest.admin2@gmail.com")],
        "boot_domain_suffix": [a1, with_(a2, email="seedtest.admin2@svce.ac.in.example.com")],
        "boot_dup": [a1, with_(a1, email=" SEEDTEST.ADMIN1@svce.ac.in")],
    }
    for name, rows in cases.items():
        msi.write_csv(o(f"{name}.csv"), rows, header=HEADER)

    # ---- Full roster (continuation) ------------------------------------------------------------
    msi.write_teams(o("teams.txt"), msi.TEAMS)
    roster = msi.base_rows()
    msi.write_csv(o("roster_valid.csv"), roster, header=HEADER)

    def roster_case(name, mutate):
        rs = [dict(r) for r in msi.base_rows()]
        mutate(rs)
        msi.write_csv(o(f"{name}.csv"), rs, header=HEADER)

    roster_case("roster_admin_name_differs", lambda rs: msi.find(rs, "seedtest.admin2@svce.ac.in").update(name="Synthetic Admin Renamed"))
    roster_case("roster_admin_email_differs", lambda rs: msi.find(rs, "seedtest.admin2@svce.ac.in").update(email="seedtest.other2@svce.ac.in"))
    roster_case("roster_91", lambda rs: rs.remove(msi.find(rs, "seedtest.t6.m14@svce.ac.in")))
    roster_case("roster_admin_as_member", lambda rs: msi.find(rs, "seedtest.admin2@svce.ac.in").update(role="member", team=msi.TEAMS[0]))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])

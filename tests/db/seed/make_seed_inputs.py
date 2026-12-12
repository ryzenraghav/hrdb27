"""Generate SYNTHETIC inputs for the seed rehearsal (tests/db/seed/run_seed_rehearsal.sh).

Every team and person here is fake ("Synthetic Team N", seedtest.*@svce.ac.in) and exists only in a
throwaway database. Real seed files come from the organisers and are never generated or committed.

Usage: python make_seed_inputs.py <output directory: new or empty, outside the repository>
Writes teams*.txt, one users CSV per test case, and expected_roster.txt (what a correct seed of
valid.csv or valid_crlf.csv must produce: team|role|email|name).
"""
import csv
import sys
from pathlib import Path

TEAMS = [f"Synthetic Team {i}" for i in range(1, 6)] + ["Synthetic Team 6 (சோதனை)"]  # Tamil: "test"
NBSP, ZWSP, RLO, SHY = " ", "​", "‮", "­"


def base_rows():
    rows = [
        {"email": "seedtest.admin1@svce.ac.in", "name": "Synthetic Admin One", "role": "admin", "team": ""},
        {"email": "seedtest.admin2@svce.ac.in", "name": "Synthetic Admin Two", "role": "admin", "team": ""},
    ]
    for t, team in enumerate(TEAMS, 1):
        rows.append({"email": f"seedtest.t{t}.ed@svce.ac.in", "name": f"Synthetic ED T{t}", "role": "ed", "team": team})
        for m in range(1, 15):
            rows.append({"email": f"seedtest.t{t}.m{m:02d}@svce.ac.in", "name": f"Synthetic Member T{t}-{m:02d}",
                         "role": "member", "team": team})
    return rows


def find(rows, email):
    return next(r for r in rows if r["email"] == email)


def write_csv(path, rows, header=("email", "name", "role", "team"), bom=False, out_header=None, eol="\n"):
    with open(path, "w", encoding="utf-8-sig" if bom else "utf-8", newline="") as f:
        w = csv.writer(f, lineterminator=eol)   # QUOTE_MINIMAL: quotes fields with commas, quotes or newlines
        w.writerow(out_header or header)
        for r in rows:
            w.writerow([r[c] for c in header])


def write_teams(path, names, eol="\n"):
    with open(path, "w", encoding="utf-8", newline="") as f:
        for n in names:
            f.write(n + eol)


def write_bytes(path, data: bytes):
    with open(path, "wb") as f:
        f.write(data)


def main(out):
    p = Path(out)
    if p.exists() and (not p.is_dir() or any(p.iterdir())):
        sys.exit(f"refusing: {p.name} exists and is not an empty directory")
    p.mkdir(parents=True, exist_ok=True)
    o = lambda name: str(p / name)

    write_teams(o("teams.txt"), TEAMS)
    write_teams(o("teams_crlf.txt"), TEAMS, eol="\r\n")
    write_teams(o("teams_five.txt"), TEAMS[:5])
    write_teams(o("teams_dup_case.txt"), TEAMS[:5] + ["SYNTHETIC TEAM 1"])
    write_teams(o("teams_long.txt"), TEAMS[:5] + ["Synthetic Team " + "x" * 90])
    write_teams(o("teams_bidi.txt"), TEAMS[:5] + [f"Synthetic Team {RLO}6"])
    write_teams(o("teams_blank_line.txt"), TEAMS[:3] + [""] + TEAMS[3:5])

    # ---- Valid input, deliberately untidy where the rules allow it ---------------------------
    # UTF-8 BOM, header in another order and case, an email with capitals and spaces, a name with
    # repeated spaces, a team in lower case, a quoted comma, a doubled quote, a Tamil name, no-break
    # spaces, an email with + in it, a Tamil team name.
    rows = base_rows()
    expected = [dict(r) for r in rows]

    def both(key, **change):        # change the input; "expect_*" values change the expected result
        find(rows, key).update({k: v for k, v in change.items() if not k.startswith("expect_")})
        find(expected, key).update({k[7:]: v for k, v in change.items() if k.startswith("expect_")})

    both("seedtest.t3.m05@svce.ac.in", email="  SeedTest.T3.M05@SVCE.ac.in ")
    both("seedtest.t2.m07@svce.ac.in", name="  Synthetic   Member  T2-07 ")
    both("seedtest.t4.m01@svce.ac.in", team="synthetic team 4")
    both("seedtest.t1.m03@svce.ac.in", name="Member, Synthetic T1-03", expect_name="Member, Synthetic T1-03")
    both("seedtest.t1.m04@svce.ac.in", name='Synthetic "Quoted" T1-04', expect_name='Synthetic "Quoted" T1-04')
    tamil = "செயற்கை T1-05"
    both("seedtest.t1.m05@svce.ac.in", name=tamil, expect_name=tamil)
    both("seedtest.t1.m06@svce.ac.in", name=f"Synthetic{NBSP}Member{NBSP}{NBSP}T1-06", expect_name="Synthetic Member T1-06")
    both("seedtest.t1.m08@svce.ac.in", email="seedtest.t1.m08+hr@svce.ac.in", expect_email="seedtest.t1.m08+hr@svce.ac.in")
    hdr, out_hdr = ("team", "email", "name", "role"), ("Team", "EMAIL", " name ", "Role")
    write_csv(o("valid.csv"), rows, header=hdr, bom=True, out_header=out_hdr)
    write_csv(o("valid_crlf.csv"), rows, header=hdr, bom=True, out_header=out_hdr, eol="\r\n")
    with open(o("expected_roster.txt"), "w", encoding="utf-8", newline="") as f:
        for r in expected:
            f.write(f"{r['team']}|{r['role']}|{r['email']}|{r['name']}\n")

    # ---- Invalid: rejected by the database script's validation (structure is fine) -----------
    def case(name, mutate):
        rs = [dict(r) for r in base_rows()]
        rs = mutate(rs) or rs
        write_csv(o(f"{name}.csv"), rs)

    case("dup_email", lambda rs: find(rs, "seedtest.t1.m02@svce.ac.in").update(email="SEEDTEST.T1.M01@svce.ac.in "))
    case("bad_domain", lambda rs: find(rs, "seedtest.t2.m03@svce.ac.in").update(email="seedtest.t2.m03@gmail.com"))
    case("domain_suffix", lambda rs: find(rs, "seedtest.t2.m04@svce.ac.in").update(email="seedtest.t2.m04@svce.ac.in.example.com"))
    case("email_non_ascii", lambda rs: find(rs, "seedtest.t2.m05@svce.ac.in").update(email="seedtest.t2.mé05@svce.ac.in"))
    case("email_space", lambda rs: find(rs, "seedtest.t2.m06@svce.ac.in").update(email="seedtest t2.m06@svce.ac.in"))
    case("email_two_at", lambda rs: find(rs, "seedtest.t2.m08@svce.ac.in").update(email="a@b@svce.ac.in"))
    case("unknown_team", lambda rs: find(rs, "seedtest.t3.m04@svce.ac.in").update(team="Synthetic Team 9"))
    case("dup_ed", lambda rs: find(rs, "seedtest.t2.ed@svce.ac.in").update(team="Synthetic Team 1"))
    case("fifteen_members", lambda rs: rs + [{"email": "seedtest.t1.m15@svce.ac.in", "name": "Synthetic Member T1-15",
                                              "role": "member", "team": "Synthetic Team 1"}])
    case("admin_with_team", lambda rs: find(rs, "seedtest.admin2@svce.ac.in").update(team="Synthetic Team 1"))
    case("missing_name", lambda rs: find(rs, "seedtest.t5.m01@svce.ac.in").update(name="   "))
    case("long_name", lambda rs: find(rs, "seedtest.t5.m02@svce.ac.in").update(name="N" * 151))
    case("zero_width_name", lambda rs: find(rs, "seedtest.t5.m03@svce.ac.in").update(name=f"Synthetic{ZWSP}Member T5-03"))
    case("bidi_name", lambda rs: find(rs, "seedtest.t5.m04@svce.ac.in").update(name=f"Synthetic {RLO}Member T5-04"))
    case("tab_name", lambda rs: find(rs, "seedtest.t5.m05@svce.ac.in").update(name="Synthetic\tMember T5-05"))
    case("soft_hyphen_name", lambda rs: find(rs, "seedtest.t5.m06@svce.ac.in").update(name=f"Synthetic Mem{SHY}ber T5-06"))
    case("zero_width_team", lambda rs: find(rs, "seedtest.t5.m07@svce.ac.in").update(team=f"Synthetic Team{ZWSP} 5"))
    case("bad_role", lambda rs: find(rs, "seedtest.t6.m01@svce.ac.in").update(role="manager"))
    case("three_admins", lambda rs: find(rs, "seedtest.t6.m14@svce.ac.in").update(role="admin", team=""))
    write_csv(o("bad_header.csv"), base_rows(), out_header=("email", "name", "role", "group"))

    # ---- Invalid: rejected by run_seed.py before anything reaches PostgreSQL -----------------
    plain = ["email,name,role,team"] + [f"{r['email']},{r['name']},{r['role']},{r['team']}" for r in base_rows()]
    lf = lambda lines: ("\n".join(lines) + "\n").encode()
    write_bytes(o("empty.csv"), b"")
    write_bytes(o("malformed_fields.csv"), lf(plain[:10] + [plain[10] + ",extra"] + plain[11:]))
    write_bytes(o("malformed_three_fields.csv"), lf(plain[:12] + [plain[12].rsplit(",", 1)[0]] + plain[13:]))
    write_bytes(o("malformed_blank_line.csv"), lf(plain[:20] + [""] + plain[20:]))
    write_bytes(o("trailing_blank_line.csv"), lf(plain) + b"\n")
    write_bytes(o("invalid_utf8.csv"), lf(plain[:5]) + b"seedtest.bad@svce.ac.in,Bad \xff Name,member,Synthetic Team 1\n" + lf(plain[6:]))
    quoted_nl = plain[:15] + ['seedtest.t1.m14@svce.ac.in,"Synthetic', 'Member T1-14",member,Synthetic Team 1'] + plain[16:]
    write_bytes(o("quoted_newline.csv"), lf(quoted_nl))
    write_bytes(o("mixed_endings.csv"), ("\r\n".join(plain[:30]) + "\r\n" + "\n".join(plain[30:]) + "\n").encode())
    write_bytes(o("bare_cr.csv"), lf(plain[:7] + [plain[7].replace(",Synthetic", ",Synth\retic")] + plain[8:]))
    write_bytes(o("bom_inside.csv"), lf(plain[:9] + ["﻿" + plain[9]] + plain[10:]))
    write_bytes(o("backslash_dot.csv"), lf(plain[:40] + ["\\."] + plain[40:]))
    write_bytes(o("stray_quote.csv"), lf(plain[:5] + [plain[5].replace("Synthetic", 'Synth"etic', 1)] + plain[6:]))
    write_bytes(o("text_after_quote.csv"), lf(plain[:3] + [plain[3].replace(",Synthetic ED T1,", ',"Synthetic ED" T1,')] + plain[4:]))
    write_bytes(o("nul_byte.csv"), lf(plain[:6]) + b"seedtest.nul@svce.ac.in,Nul\x00Name,member,Synthetic Team 1\n" + lf(plain[7:]))
    assert sum(1 for _ in open(o("valid.csv"), encoding="utf-8-sig")) == 93


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: make_seed_inputs.py <output directory>")
    main(sys.argv[1])

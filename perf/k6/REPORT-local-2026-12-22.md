# HRDB k6 suite: local build and validation report (2026-12-22)

**Status: the suite is complete and validated locally. Nothing was run against production, no Azure
resource was created, and no production code, schema or data was changed.**

All runs used a throwaway PostgreSQL 19 cluster on `127.0.0.1:5471` and a production build of the
backend on `127.0.0.1:3971`. The settings matched production: `NODE_ENV=production`,
`DB_POOL_MAX=10`, 10 s statement timeout, 5 s lock timeout, secure cookies, and an Origin allow-list.

The data was synthetic: 2 Admins, 6 EDs and 84 members (`seedtest.*@svce.ac.in`), and about 3,400
contacts loaded through the real API. Sessions were minted directly in the throwaway database.
Migrations 0007–0013 were applied on top of the verified empty-schema dump, and `verify_release`
passed.

Read the timings as **laptop numbers** (AMD Ryzen 5 7235HS, 4 cores / 8 threads). They show how the
code behaves and where it bends. They are **not** the capacity of the production VM (2 burstable
vCPUs, about 836 MiB RAM, no swap, PostgreSQL + Node + Caddy on one host). The rehearsal VM run, which
still needs approval, gives those.

## 1. Results

Two rounds were run.

- **Round 1:** another program kept the laptop CPU at 91–100% for the whole run. The backend itself
  used only 15–25% of one core during peak, so the latency came from the processor being shared.
- **Round 2:** the machine was mostly idle (system load 43–70%).

Round 1 is kept because it is the closest stand-in available for a CPU-starved, credit-exhausted
burstable VM.

### Round 2: quieter machine (the reference numbers)

| Test | Profile | Thresholds | Requests | Req/s | Failed | p95 | p99 | Max | Notes |
|---|---|---|---:|---:|---:|---:|---:|---:|---|
| smoke | short | PASS | 92 | 19.2 | 0% | 30 ms | 47 ms | 85 ms | health, 401s, every role's journey once |
| load (≈20 users) | short | PASS | 1,769 | 8.3 | 0% | 18 ms | 64 ms | 193 ms | the realistic working-day rate is about 8 req/s |
| peak (90 users at once) | short | PASS | 15,283 | 57.4 | 0.02% | 15 ms | 42 ms | 510 ms | backend averaged 13% of one core; the 3 failures were the expected edit race (§2.8), now counted separately |
| stress (10 → 150 req/s) | short | PASS | 27,609 | 76.4 | 0.01% | 92 ms | 278 ms | 1,037 ms | it did not break; p95 at 150 req/s was 116 ms; 39 dropped iterations |
| spike (5 → 90 users in 10 s) | short | PASS | 7,856 | 37.7 | 0% | 27 ms | 62 ms | 286 ms | p95 15 ms at baseline, 28 ms in the spike, 17 ms in recovery |
| auth | short | PASS | 2,455 | 49.1 | 0% | 6 ms | 8 ms | 15 ms | valid, forged and malformed sessions; Origin and CSRF refusals; malformed Google credential; logout |
| rate-limit-import | full | PASS | 49 | – | 0% | 22 ms | 35 ms | 46 ms | exactly 30 previews accepted, then 429 with Retry-After; another user unaffected |
| csv-import | short | PASS | 37 | – | 0% | 1.5 s | 2.5 s | 2.5 s | details below |
| db-writes | short | PASS | 46,575 | 383 | 0% | 48 ms | 99 ms | 1,858 ms | 0 deadlocks, 0 lock timeouts (503), 0 5xx; 65% version conflicts on the deliberately contended rows |
| prod-smoke (validated locally) | full | PASS | 16 | 0.8 | 0% | 20 ms | 21 ms | 21 ms | GET only, 1 VU, signed in with a local synthetic session |

### Round 1: CPU-saturated machine

| Test | Thresholds | Req/s | Failed | p95 | p99 | What bent |
|---|---|---:|---:|---:|---:|---|
| peak | **FAIL** | 49.1 | 0% | 812 ms | 1,804 ms | read p95 over 800 ms; `/auth/session` p95 489 ms (limit 300 ms) |
| stress | **FAIL** | 47.1 | 0.6% | 5,143 ms | 8,752 ms | bent at 75 req/s (p95 1.8 s) and broke at 125 req/s (p95 9 s, 6% failed) |
| spike | PASS | 32.0 | 0% | 619 ms | 857 ms | p95 640 ms in the spike, 195 ms in recovery |
| soak (short, 9.5 min) | PASS | 12.9 | 0% | 64 ms | 223 ms | no drift: late p95 55 ms against early 66 ms (ratio 0.83) |
| db-writes | PASS | 91.9 | 0% | 319 ms | 614 ms | – |
| csv-import | **FAIL** | – | 2.7% | 7.1 s | 9.6 s | half of the 5,000-row previews hit the 10 s statement timeout (503) |

During stress, the 78 failures were **HTTP 500** `timeout exceeded when trying to connect` (pool
exhaustion), plus 2 × 503 statement timeouts (§2.2).

The stress result above is from round 1, which ran before the status check was added to `stress.js`.
That is why its check rate shows as 0% in the raw summary.

### CSV import previews (the slowest operation in HRDB)

| Rows | Quiet p95 | Saturated p95 | Share of the 10 s statement timeout (quiet) |
|---:|---:|---:|---:|
| 100 | 136 ms | 674 ms | 1% |
| 1,000 | 566 ms | 2.4 s | 6% |
| 2,500 | 1.3 s | 6.7 s | 13% |
| 5,000 (the documented maximum) | 2.5 s | 10.3 s, **50% failed** | 25% |

On the quiet machine, previews processed about 1,800 rows/s and a 1,000-row commit took 0.5 s. With
the CPU saturated, throughput fell to about 500 rows/s.

## 2. Bottlenecks and risks found

Nothing here was fixed. Each fix would change production code, and that needs your approval.

1. **CPU is the limit, and the production VM has less of it.** The same code went from p95 15 ms to
   812 ms at peak, purely because the CPU was shared. The Azure B2ats_v2 is burstable: once its CPU
   credits run out it drops to a fraction of 2 vCPUs, and PostgreSQL, Node and Caddy share them. The
   round 1 numbers are a realistic preview of that state. Watch `CPU Credits Remaining` (§4).
2. **A 5,000-row CSV preview can hit the statement timeout.** The preview is one statement that runs
   per-row triggers and RLS checks, at about 0.5 ms per row on a free core. With the CPU saturated it
   ran 4× slower and crossed the 10 s timeout. The user then gets a 503 and nothing is imported. A
   throttled 2-vCPU VM could see the same. Options to decide on after the rehearsal VM measurement:
   - lower the documented maximum (for example to 2,000 rows);
   - preview in chunks;
   - give the import routes a longer statement timeout.
3. **Pool exhaustion returns 500, not 503.** When all 10 pool connections are busy for 5 s, `pg`
   raises `timeout exceeded when trying to connect`. The error handler maps that to a generic 500,
   with no `Retry-After` and no `database_busy` code. Users see an unexplained error, and 5xx alerts
   can't tell "overloaded" from "broken". Suggested fix: map it to 503 `database_busy`.
4. **Each authenticated request takes 2 pool checkouts and 4 database round trips.** These are
   `resolve_session`, `BEGIN`, `begin_request` and the identity check, before the route's own SQL.
   This is what fills the 10-connection pool under stress. It is fine at pilot scale; it is the first
   thing to optimise if load grows.
5. **Cold connections cost 200–300 ms each.** The pool closes idle connections after 30 s, and every
   new connection pays for SCRAM authentication plus a backend start. After a quiet period, the first
   few users wait longer. The smoke test only passed its health threshold once a warm-up was added.
   Option: a longer idle timeout, or keeping a minimum number of connections open.
6. **The ED team-filtered contact list is about 10× slower than the unfiltered list.** In the
   database it averaged 39–72 ms, against 5–8 ms for an admin's list. The filter uses
   `EXISTS (SELECT … FROM users …)` for each contact, and `users` was sequentially scanned more than
   400,000 times during the 9.5-minute soak. With 92 users this is cheap. Run an `EXPLAIN (ANALYZE)` as an ED
   before the roster or contact count grows a lot.
7. **CSV import commits are serialised by one global advisory lock** (`hrdb:upload_commit`). Under
   contention, waits of 1–1.5 s were seen. With 6 EDs this is acceptable; it would not be with many
   concurrent importers.
8. **An edit can race with an ED's reassignment (correct behaviour, worth a UI check).** If an ED
   reassigns or transfers a contact while a member has it open, the member's save is refused with 403
   `forbidden`. This happened to 3 of 606 member edits at peak. The suite now counts it separately as
   `edit_lost_to_reassignment`. It's worth checking that the frontend explains this clearly rather
   than showing a generic permission error; that was **not checked**.
9. **There is no rate limit on sign-in or on unauthenticated requests.** The only rate limit in HRDB
   is on CSV import. Each forged session cookie costs one database lookup (p95 6 ms), so a flood of
   them would compete with real users for the 3-connection login pool and the main pool. Consider a
   Caddy-level rate limit on `/auth/*` and `/api/*`.
10. **Contention on hot rows behaves correctly.** Many writers on the same 5 contacts produced 65%
    version conflicts (409, by design), row-lock waits of at most 213 ms, and no deadlocks, lock
    timeouts or 5xx.
11. **No degradation over time** in the short soak (drift ratio 0.83). Backend memory stayed at
    96–103 MB during peak. The 2-hour soak has not been run (§5).

There is also a note about the throwaway environment itself. Its PostgreSQL logs statements slower
than 1 s with their parameters, which contain synthetic data. The log stays inside the throwaway
folder and `local-env.ps1 down` deletes it. Production logging was not touched.

## 3. Safety verification

`perf/k6/tools/verify-guards.ps1` (final run, after the teardown): **33 of 33 refused, each for its
specific expected reason**, 0 not refused, 1 skipped.

Correction to the first version of this report, which said 31 of 31: in that run the 24 `k6 inspect`
cases received no environment variables, because `k6 inspect` does not pass the system environment
to the script. They were all refused, but for the same reason (no state file), so they did not test
their own guards. The verifier now passes variables with `-e`, and every case checks its exact
refusal message. The 7 run-time and tool cases were valid in both runs. R2 (the backend refuses
sessions it does not know) passed against the live environment on 2026-12-22, and is skipped in the
final run because that environment has been deleted.

What is refused:

- **Every scenario** (load, peak, stress, spike, soak, smoke, db-writes, csv-import, auth,
  rate-limit-import) refuses `TARGET=prod-smoke`. The suite also refuses `TARGET=production` and
  unknown targets.
- **URL and host checks.** Refused: a missing state file; a `BASE_URL` override; forged state files
  pointing at the production host name, the production IP, `*.svce.ac.in` or `127.0.0.1:3000` (an
  SSH tunnel); a port other than this environment's backend; and a sessions file from another
  environment.
- **Rehearsal checks.** Refused: a rehearsal target without `HRDB_REHEARSAL_APPROVED=yes`, a local
  state file used as a rehearsal target, and an
  approved rehearsal whose host is production.
- **prod-smoke.js** refuses plain http, unknown targets and `TARGET=local` without a state file, and its `setup()` aborts when `--vus` or
  `--duration` override its limit of 1 VU.
- **Run-time checks** abort before any load when `/health/ready` isn't 200 (production answers 404),
  or when the synthetic sessions aren't recognised.
- **Tools.** Session minting refuses PostgreSQL 5432, and seeding refuses `127.0.0.1:3000`.
  `local-env up` refuses ports 5433 and 3000 and any folder inside the repository or OneDrive.
- **No request to production.** Every case naming a production host was checked with `k6 inspect`,
  which never sends a request.

Privacy checks:

- Every results file passed `scan-results.mjs`: no tokens, cookies, CSRF values, e-mail addresses,
  phone numbers, record ids or connection strings.
- I found one false positive in the scanner (k6 request rates such as `9851.94…` looked like phone
  numbers) and fixed it.
- The backend's logs contain no session tokens, cookies or e-mail addresses.
- `perf/k6/results/` is git-ignored. Sessions and passwords live outside the repository and
  OneDrive, under `C:\Users\Raghav\hrdb-perf\`.

## 4. Monitoring

`perf/k6/README.md` ("Monitoring during a test") gives the exact commands:

- **Local:** `local-env.ps1 monitor` writes a CSV of DB connection states, lock waits, backend
  memory, backend CPU and machine CPU. `local-env.ps1 db-stats` shows deadlocks, the slowest
  statements and scan counts.
- **Azure VM:**
  - SSH: `vmstat 5`, `free -m`, `top` on the backend, a filtered `journalctl -u hrdb-backend`,
    `pg_stat_activity` and lock-wait watches, and status counts from the Caddy access log.
  - From the laptop: `az monitor metrics list` for Percentage CPU, Available Memory Bytes and CPU
    Credits Remaining/Consumed.

**Run any other program that loads the CPU heavily alongside a test, and you measure the laptop, not
HRDB.** Round 1 shows by how much.

## 5. PowerShell commands

Run these from the repository root.

```powershell
$env:HRDB_PERF_ROOT = 'C:\Users\Raghav\hrdb-perf\local-20261222'
```

Smoke test:

```powershell
.\perf\k6\run.ps1 smoke
```

Normal working day:

```powershell
.\perf\k6\run.ps1 load -Profile full
```

Expected peak:

```powershell
.\perf\k6\run.ps1 peak -Profile full
```

Stress (stops itself once it breaks):

```powershell
.\perf\k6\run.ps1 stress -Profile full
```

Spike:

```powershell
.\perf\k6\run.ps1 spike -Profile full
```

Soak:

```powershell
.\perf\k6\run.ps1 soak -Profile full -SoakHours 2
```

Auth:

```powershell
.\perf\k6\run.ps1 auth -Profile full
```

Import rate limit:

```powershell
.\perf\k6\run.ps1 rate-limit-import
```

CSV import:

```powershell
.\perf\k6\run.ps1 csv-import -Profile full
```

Concurrent DB writes:

```powershell
.\perf\k6\run.ps1 db-writes -Profile full
```

Production smoke script, against the local environment:

```powershell
.\perf\k6\run.ps1 prod-smoke-local
```

Overview, guard check and DB statistics:

```powershell
node perf\k6\tools\make-report.mjs perf\k6\results local
```

```powershell
.\perf\k6\tools\verify-guards.ps1
```

```powershell
.\perf\k6\local-env.ps1 db-stats
```

Environment lifecycle (create, restart after a reboot, delete):

```powershell
.\perf\k6\local-env.ps1 up -Root C:\Users\Raghav\hrdb-perf\local2
```

```powershell
.\perf\k6\local-env.ps1 start
```

```powershell
.\perf\k6\local-env.ps1 down
```

**Needs approval, not run:**

```powershell
.\perf\k6\run-prod-smoke.ps1 -BaseUrl https://<production host>
```

```powershell
.\perf\k6\run-prod-smoke.ps1 -BaseUrl https://<production host> -SignedIn
```

`-Profile short` runs every test in a few minutes; it is how this report's numbers were produced.

## 6. Done, and what still needs approval

**Done:**

- The suite under `perf/k6/`: 6 load scenarios, 4 focused tests, a read-only production smoke, a
  throwaway environment tool, session minting, a data seeder, a results scanner, a report builder,
  a guard verifier, a README and this report.
- One line added to `.gitignore`.
- Every scenario validated locally on the short profile, plus the full profile for smoke and
  rate-limit; prod-smoke was validated locally.
- The guards were verified: 33 of 33 refused for their specific reasons (R2 verified earlier against
  the live environment).
- Every result was scanned and is clean.

**Not done, and each needs your approval:**

1. **A disposable rehearsal VM** (B2ats_v2, synthetic data only, deleted afterwards). This is the
   only way to get real capacity numbers, and the only way to settle the risks in §2.1, §2.2 and
   §2.5. First I'd write a `rehearsal-env` tool and validate the `TARGET=rehearsal` path, which
   exists but hasn't been run.
2. **The read-only production smoke** (`run-prod-smoke.ps1`): 1 VU, about 20 GET requests, using
   your own session.
3. **Any fixes from §2.** Each one changes production code: pool timeouts to 503, CSV size and
   timeout headroom, connection idle timeout, the sign-in rate limit, the ED list query, and the
   race-message UI check.

**Optional, needing no approval:** full-profile local runs (about 3.5 hours in total, mostly soak),
on an otherwise idle machine; and the k6 MSI install, which needs an administrator prompt (the
portable `k6.exe` in `%USERPROFILE%\tools\k6` works today).

**Environment state:** the throwaway environment was shut down with `local-env.ps1 down` after
validation. Its cluster, backend, data, sessions and passwords are deleted, and nothing listens on
ports 5471 or 3971.

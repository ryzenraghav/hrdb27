# HRDB k6 performance and load-testing suite

Grafana k6 tests for the HRDB backend (Fastify, PostgreSQL 19). They are built from the real routes
in `backend/src/modules/api.routes.ts`, `auth.routes.ts` and `health.routes.ts`, and the request
shapes the frontend sends (`frontend/src/api/*.ts`). Every test that writes data or generates load
runs **only** against a throwaway local environment holding synthetic data. The one exception is
`scenarios/prod-smoke.js`: it is read-only, uses 1 virtual user and needs the owner's approval for
each run.

The latest validation report is in [REPORT-local-2026-12-22.md](REPORT-local-2026-12-22.md).

## Contents

| Path | What it is |
|---|---|
| `scenarios/smoke.js` | Every role's workflow once, plus the health endpoints and the 401 checks |
| `scenarios/load.js` | Normal working day: about 20 people at once (16 members, 3 EDs, 1 Admin), 3–8 s think time |
| `scenarios/peak.js` | Expected peak: all 90 workload accounts at once (82 members, 6 EDs, 2 Admins), 2–5 s think time |
| `scenarios/stress.js` | The production request mix at a rising arrival rate (10 to 150 requests/s); stops itself once it breaks |
| `scenarios/spike.js` | 5 users jump to 90 within 10 s, hold, then drop back; checks recovery within 60 s |
| `scenarios/soak.js` | 30 users for 2 h (adjustable); compares latency in the first and last 15 min |
| `scenarios/prod-smoke.js` | Production only, read-only: 1 VU, GET requests only, about 20 requests in total |
| `focused/auth.js` | Session checks, forged and malformed cookies, Origin and CSRF refusals, the malformed Google credential path, logout and logout-all |
| `focused/rate-limit-import.js` | The import rate limit (30 per 10 min per user, then 429), which is HRDB's only rate limit |
| `focused/csv-import.js` | CSV import previews of 100, 1,000, 2,500 and 5,000 rows, a commit, a replay, a key conflict and parallel imports |
| `focused/db-writes.js` | Concurrent writes: contended edits of the same contacts (optimistic locking), member edits, creates, reassignments, transfers, delete and restore, pitch edits, exports |
| `lib/` | Target guard (`config.js`), request builder (`http.js`), role workflows, thresholds, synthetic data and the summary writer |
| `tools/local-env.sh` | Creates, starts, inspects, monitors and deletes the throwaway environment |
| `tools/mint-sessions.mjs` | Creates synthetic sessions in the throwaway database only |
| `tools/seed-data.mjs` | Loads about 3,400 synthetic contacts through the real API |
| `tools/scan-results.mjs` | Fails if a result file contains anything that looks like a token, e-mail address, phone number, id or password |
| `tools/make-report.mjs` | Writes a one-page overview of the newest result of each scenario |
| `tools/verify-guards.ps1` | Proves the production guards refuse every unsafe combination |
| `local-env.ps1`, `run.ps1`, `run-prod-smoke.ps1` | PowerShell entry points |
| `config/production-hosts.json` | Hosts that the load and write scripts must never target; add the final domain here before go-live |

## Safety

The scripts refuse to run against production in four independent ways:

1. **Allowed targets.** Every script except `prod-smoke.js` accepts `TARGET=local` only. It also
   accepts `rehearsal`, but only with `HRDB_REHEARSAL_APPROVED=yes`, and that path hasn't been validated
   yet. `TARGET=prod-smoke` or `production` is refused at start-up.
2. **The URL comes from the environment's own state file**, which `local-env.sh up` writes, never
   from the command line. A `BASE_URL` that differs from it is refused. A local URL must be
   `http://127.0.0.1:<that environment's port>`. Port 3000 is always refused, because
   `127.0.0.1:3000` could be an SSH tunnel to the production backend.
3. **A list of production hosts** (`config/production-hosts.json`: the Azure name and IP, and
   `*.svce.ac.in`). Those hosts are refused for every script except `prod-smoke.js`.
4. **Run-time checks in `setup()`, before any load starts.** `/health/ready` must answer 200; Caddy
   in production answers 404 there. Three synthetic sessions must resolve to `seedtest.*@svce.ac.in`
   users. Those sessions exist only in the throwaway database, so a mis-aimed run can't even sign in.

Also:

- `tools/mint-sessions.mjs` refuses ports 5432 and 5433, any backend but this run's own, and any
  roster that isn't synthetic.
- `local-env.sh` refuses ports 5432, 5433 and 3000, and any folder inside the repository or OneDrive.

`tools/verify-guards.ps1` checks all of the above: **33 of 33 refused, each for its specific
expected reason**. Cases that name a production host use `k6 inspect`, which sends no request at
all; their variables are passed with `-e`, because `k6 inspect` does not pass the system
environment to the script. It needs no environment; `-Root <live environment>` also runs R2 (the
backend refuses unknown sessions).

What `prod-smoke.js` can and can't do:

- It runs at most 1 VU and 2 iterations. `setup()` aborts if `--vus`, `--duration` or `--iterations`
  were used to override that.
- It sends GET requests only; the request builder throws on any other method.
- It never calls export, import or transfer endpoints, because those write audit or rate-limit rows.
- Signed-in checks use **your own** browser session, typed at a hidden prompt and kept in memory for
  that process only.

Privacy:

- Response bodies are discarded unless a workflow needs an id or version from them; they are never
  written anywhere.
- Metrics are tagged with route names such as `GET /api/contacts/:id`, never with URLs.
- Summaries leave out `setup()` data.
- k6's anonymous usage report is switched off (`--no-usage-report`).
- Results go to `perf/k6/results/`, which git ignores. Every run ends with `scan-results.mjs`.
- Sessions and database passwords live in `HRDB_PERF_ROOT`, outside the repository and OneDrive,
  and `local-env.ps1 down` deletes them.

## One-time setup

1. **k6.** Either install it with `winget install --id GrafanaLabs.k6 -e` (this needs an administrator
   prompt), or put the official portable `k6.exe` (the `k6-v2.4.0-windows-amd64.zip` release asset,
   checked against the release's `k6-v2.4.0-checksums.txt`) in `%USERPROFILE%\tools\k6\`. The scripts
   look in both places, or use `$env:K6_EXE`.
2. You also need PostgreSQL 19 in `C:\Program Files\PostgreSQL\19`, Git Bash, Node 22, Python, and
   the verified empty-schema base dump in `%USERPROFILE%\hrdb27-backups\`. These are the same
   requirements as `tests/rehearsal`.

## Commands (PowerShell, from the repository root)

Create the environment. It takes about 10 minutes: new cluster on 127.0.0.1:5471, migrations
0007–0013, synthetic roster of 2 Admins, 6 EDs and 84 members, backend build on 127.0.0.1:3971,
sessions, and about 3,400 contacts.

```powershell
.\perf\k6\local-env.ps1 up -Root C:\Users\Raghav\hrdb-perf\local1
```

```powershell
$env:HRDB_PERF_ROOT = 'C:\Users\Raghav\hrdb-perf\local1'
```

Run the tests. `-Profile short` takes a few minutes per test (good for checking the scripts);
`-Profile full` is the real measurement. The default is `full`.

```powershell
.\perf\k6\run.ps1 smoke
```

```powershell
.\perf\k6\run.ps1 load -Profile full
```

```powershell
.\perf\k6\run.ps1 peak -Profile full
```

```powershell
.\perf\k6\run.ps1 stress -Profile full
```

```powershell
.\perf\k6\run.ps1 spike -Profile full
```

```powershell
.\perf\k6\run.ps1 soak -Profile full -SoakHours 2
```

```powershell
.\perf\k6\run.ps1 auth -Profile full
```

```powershell
.\perf\k6\run.ps1 rate-limit-import
```

```powershell
.\perf\k6\run.ps1 csv-import -Profile full
```

```powershell
.\perf\k6\run.ps1 db-writes -Profile full
```

To run the load scenarios without writes, add `-NoWrites`. To validate the production smoke script
against the local environment:

```powershell
.\perf\k6\run.ps1 prod-smoke-local
```

Durations, full profile (short profile in brackets):

| Test | Duration |
|---|---|
| smoke | about 10 s |
| load | 19 min (3.3 min) |
| peak | 26 min (4.5 min) |
| stress | up to 19 min (6.5 min); it stops itself once it breaks |
| spike | 8.5 min (3.3 min) |
| soak | 2 h 3 min (9.5 min) |
| auth | 3.3 min (1 min) |
| rate-limit-import | under 10 s |
| csv-import | about 1–2 min |
| db-writes | 10 min (2 min) |

Housekeeping:

Start the cluster and backend again after a reboot:

```powershell
.\perf\k6\local-env.ps1 start
```

Check that the cluster and backend are up:

```powershell
.\perf\k6\local-env.ps1 status
```

Mint fresh sessions (they expire after 2 h idle). `run.ps1 auth` does this itself:

```powershell
.\perf\k6\local-env.ps1 mint
```

Show connections, deadlocks, the slowest statements and table scans:

```powershell
.\perf\k6\local-env.ps1 db-stats
```

Reset the statistics, so the next `db-stats` covers one test only:

```powershell
.\perf\k6\local-env.ps1 db-reset-stats
```

Write a one-page overview of the newest results:

```powershell
node perf\k6\tools\make-report.mjs perf\k6\results local
```

Re-check the production guards (add `-Root` to include the live-backend case R2):

```powershell
.\perf\k6\tools\verify-guards.ps1
```

Stop everything and delete the environment, including its sessions and passwords:

```powershell
.\perf\k6\local-env.ps1 down
```

**Needs approval, not run:**

The read-only production smoke test:

```powershell
.\perf\k6\run-prod-smoke.ps1 -BaseUrl https://<production host>
```

```powershell
.\perf\k6\run-prod-smoke.ps1 -BaseUrl https://<production host> -SignedIn
```

## Profiles and load model

The model is 92 people: 84 members, 6 EDs and 2 Admins. Two members (`seedtest.t6.m13` and
`seedtest.t6.m14`) are reserved for the auth and rate-limit tests, so the workload pools hold 82
members, 6 EDs and 2 Admins.

- **Normal load.** About a fifth of the people active at once, each doing the full journey with 3–8 s
  between steps. This comes to about 8 requests/s.
- **Expected peak.** Everyone active at once with 2–5 s between steps. On a quiet machine this would
  be about 50–60 requests/s, far above anything a 92-person pilot will really produce; it is the
  headroom check.
- **Stress.** Request rate rather than users. 50 requests/s is already more than the realistic peak.
- **Write share.** About 40% of member journeys end in a status update, 5% add a contact, and EDs
  reassign, transfer and export now and then, as described in `lib/workflows.js`.

## Thresholds

The numbers are for a 92-person pilot on a 2-vCPU Azure VM. They are what a user would feel as
responsive, not what the hardware could at best achieve.

| Scope | Smoke | Load | Peak | Soak |
|---|---|---|---|---|
| Failed requests | 0% | < 1% | < 1% | < 0.5% |
| Checks passed | 100% | > 99% | > 99% | > 99.5% |
| Reads p95 / p99 | < 500 ms | < 500 / 1500 ms | < 800 / 2000 ms | < 500 / 1500 ms |
| Writes p95 / p99 | < 800 ms | < 800 / 2000 ms | < 1000 / 2500 ms | < 800 / 2000 ms |
| Dashboard p95 | – | < 800 ms | < 1000 ms | < 800 ms |
| Contact list p95 | – | < 600 ms | < 900 ms | < 600 ms |
| `/auth/session` p95 | – | < 300 ms | < 300 ms | < 300 ms |
| Throughput | – | > 1.5 requests/s | > 10 requests/s | > 1.5 requests/s |
| Drift (late p95 / early p95) | – | – | – | ≤ 1.2, reported in the summary |

Other thresholds:

- **Stress:** stops itself when more than 10% of requests fail or read p95 exceeds 5 s for 30 s. It
  reports p95 and failures for each arrival-rate step.
- **Spike:** under 5% failures during the spike. In the recovery phase (from 60 s after the drop),
  p95 under 800 ms and under 1% failures.
- **Auth:**
  - valid sessions and forged tokens: p95 under 250 ms
  - cases refused before any database work: p95 under 50 ms
  - malformed Google credential: p95 under 100 ms
- **CSV import previews (p95):**

  | Rows | p95 |
  |---:|---|
  | 100 | < 1.5 s |
  | 1,000 | < 5 s |
  | 2,500 | < 8 s |
  | 5,000 | < 15 s, and they must not fail |

  A 1,000-row commit must finish in under 8 s.
- **DB writes:**
  - writes p95 under 1 s
  - no 503 `database_busy`
  - no 5xx
  - 409 `version_conflict` is expected on contended rows

## Monitoring during a test

**Local environment.** In a second PowerShell window, sample every 5 s and write a CSV to the
results folder:

```powershell
.\perf\k6\local-env.ps1 monitor
```

The CSV columns:

- database connections: active, idle, idle in transaction, waiting on a lock
- backend working set (MB)
- backend cumulative CPU seconds (+5 per 5 s means one core is saturated; the backend runs
  JavaScript on one thread)
- whole-machine CPU load

After the test, look at `db-stats`. Close other heavy programs first. A busy laptop measures the
laptop, not HRDB (see the report).

**Azure VM (a rehearsal VM, or production during the approved smoke test only).** Run these
read-only commands over SSH while the test runs, each in its own terminal:

```bash
vmstat 5                       # CPU (us/sy/id/wa/st: st > 0 means the burstable VM is being throttled), memory, swap
free -m                        # 836 MiB usable on B2ats_v2 and no swap: watch "available"
top -d 5 -p "$(pgrep -d, -f 'node dist/server.js')"    # the backend: %CPU near 100 = its single thread is saturated
sudo journalctl -u hrdb-backend -f -o cat | grep -E '"level":(40|50|60)|"statusCode":5'   # warnings, errors, 5xx only
watch -n 5 "sudo -u postgres psql -d hrdb27 -At -c \"SELECT state, count(*) FROM pg_stat_activity WHERE datname = 'hrdb27' GROUP BY 1\""
watch -n 5 "sudo -u postgres psql -d hrdb27 -At -c \"SELECT count(*) FILTER (WHERE wait_event_type = 'Lock') AS lock_waits, (SELECT deadlocks FROM pg_stat_database WHERE datname = 'hrdb27') AS deadlocks FROM pg_stat_activity\""
sudo tail -f /var/log/caddy/hrdb-access.log | grep -o '"status":[0-9]*' | sort | uniq -c   # status counts from the proxy
```

From the laptop, read the VM's Azure metrics. This is read-only; burstable VMs throttle once their
CPU credits run out:

```powershell
$id = az vm show -g hrdb-vm -n <vm name> --query id -o tsv
```

```powershell
az monitor metrics list --resource $id --metric "Percentage CPU" "Available Memory Bytes" "CPU Credits Remaining" "CPU Credits Consumed" --interval PT1M --offset 2h -o table
```

What to watch for:

- **Backend CPU near 100% of one core.** The Node process is the limit.
- **PostgreSQL connections stuck at 10 active with 500s in the journal** (`timeout exceeded when
  trying to connect`). The connection pool (`DB_POOL_MAX=10`) is the limit.
- **Available memory under about 100 MiB.** Risk of the kernel's out-of-memory killer, because there
  is no swap.
- **CPU credits falling towards 0.** The VM will be throttled to its baseline.
- **Lock waits or deadlocks above 0** outside the contended-edit test.

## Results

Each run writes `results/<scenario>-<target>-<profile>-<time>.json` (machine-readable: thresholds,
metric statistics, check counts, notes) and a `.md` page of the same results for people.
`make-report.mjs` combines the newest of each into `results/SUMMARY-local.md`. All of it is
git-ignored and scanned for sensitive content.

## Not done yet (each needs the owner's approval)

- **The disposable rehearsal VM.** A B2ats_v2 in the allowed region with synthetic data, the same
  release, systemd and Caddy, deleted afterwards. That is where the full-profile numbers that count
  come from. It needs a `rehearsal-env` tool, which writes the `hrdb-perf-rehearsal-v1` state file,
  and the `TARGET=rehearsal` path validated against it.
- **The read-only production smoke** (`run-prod-smoke.ps1`).

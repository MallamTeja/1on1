# Peer 2 (9c) wave 9 report: truth cleanup (docs, scripts, CI)

Orchestrator: `1on1-a3`. Nothing is staged or committed; the orch commits.

## Done

| # | Item | File(s) | Check |
|---|---|---|---|
| 1 | server.js header said "no database / prod runs the in-memory store" | `backend/src/server.js` (top-of-file header only) | Rewritten against the code. It now covers: Express 5; `loadEnv.js` / `process.loadEnvFile` (no dotenv); every mounted router; `USER_REPOSITORY` pg vs memory; prod = pg on PG 19 since 2026-12-01; open prod items pointed to docs 16/17 rather than restated. `node --check` OK. |
| 2 | Hosting ADR said Express 4 | `docs/decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md` | A dated "partly superseded 2026-12-01" status note: Node 26, Express 5 (`be6232b`), PG 19 (box upgrade). The body is untouched; its "Express 4" / "PostgreSQL 16/17" lines remain as history and the note says so. |
| 3 | TLS ADR status "proposed" | `docs/decisions/2026-09-09-tls-between-vercel-and-lightsail.md` | Status now reads: accepted 2026-12-01, option 1; registrar TBD (Route 53 chosen against the ADR's advice, +$0.50/mo); runbook 17. The original status is quoted. The body is untouched. |
| 4 | deployment README said RDS was chosen | `docs/deployment/README.md` | Says Lightsail co-located PG (2026-09-08), with RDS superseded and never provisioned. The stale "STALE AS OF" and "only AWS resource" lines are fixed, and the index line for **17** is added. |
| 5 | Hardening plan status | `docs/deployment/16-production-hardening-plan.md` | Status header gives the current prod picture. The §3 table is updated with dates: #1 password rotated and verified, #5 PG 19, #7 manual snapshots (the auto schedule is still off), #8 `USER_REPOSITORY=pg`, #10 decided and waiting on the domain, #9 `NODE_ENV` unblocked but **not re-verified**. Item 12: Node 24 → 26. These are as reported by the orch; this doc did not re-measure prod. |
| 7 | MongoDB wording in system design | `docs/03-system-design.md` | The DB note is rewritten: co-located PG 19, RDS superseded, live since 2026-12-01; no "MongoDB" left. "Follow collection" → "Follow table"; the two RDS lines are fixed. |
| 8 | setup-lightsail-server.sh | `scripts/setup-lightsail-server.sh` | Uses Node **26**: it installs when the installed major is older, not just when Node is absent. NodeSource `setup_26.x` returned HTTP 200. pnpm **12.25.1** via npm (registry 200), no corepack. **ufw 5000 opens only when Caddy is not installed**, so a re-run can't undo the TLS lockdown. The header's run instructions now download and then run as a file, not `curl \| bash`. All apt calls get `</dev/null`. `bash -n` clean. |
| 9 | ci-cd.yml | `.github/workflows/ci-cd.yml` | `git pull --ff-only origin main`. Upgraded `actions/checkout@v4→v7`, `actions/setup-node@v4→v7`, `pnpm/action-setup@v4→v6`. Each major tag was checked as existing via the GitHub API, all three run on node24, and the release notes have no breaking change that affects us. Parsed with PyYAML. `.npmrc` untouched. Not bumped (outside the ask, and they are not Node 20 JS actions): `appleboy/ssh-action@v1.0.3` (latest v1.2.5) and `amondnet/vercel-action@v25` (latest v42.3.0). |

## Not done (parked before reaching it)

- **#6 `docs/code/**` dotenv cleanup**: not started. Recon found dotenv / "Express 4" / "React 18" claims in `03-backend.md`, `07-ci-and-security.md` (named in the brief) and also in `00-index.md`, `01-repo-anatomy.md`, `02-root-config.md`, `04-frontend.md`, `06-dependencies.md` and `08-gaps-and-findings.md`. Facts to write:
  - `backend/src/config/loadEnv.js` uses `process.loadEnvFile` (Node ≥ 21.7), and there is no dotenv dependency.
  - `backend/.env.example` exists (9.5 KB, peer 1's file).
  - Runtime deps are bcryptjs, cookie-parser, cors, express ^5.3, jose, pg, socket.io 4.8.4.
  - **Plan:** fix 03 and 07 inline. Give the other six a dated "snapshot of 2026-09; superseded facts: …" banner rather than rewriting 1,300-line snapshot docs, so they are clearly historical.
- **The DONE-when grep has not been re-run** across the partition after the fixes. Remaining hits are expected only in `docs/code/**` (above) and in historical ADR bodies / `09-stack-correction-2026-09-05.md`, which is itself a historical record.

## For the orch (outside my partition)

- **Security, peer 1, `backend/src/routes/bookings.js:337-344`.** `start` and `complete` set `startedAt`/`endedAt` with no time gate. A party could mark a session COMPLETED before it ever happened, which skews no-show and refund logic. I confirmed this by reading the code and made no edit. Fix: 409 if `start` comes more than about 10 min before `scheduledStartAt`, and 409 if `complete` comes before `scheduledStartAt`, or require a minimum time since `startedAt`.

## PARKED at 22:52 IST, 2026-12-01

Parked on the orch's instruction (machine out of CPU/RAM). There are no half-written files. No processes of mine are running: ports 5098/3098/55433/9333/9334 are free, and the `:55433` cluster was already stopped after wave 6.

**Files touched in wave 9:**
- `backend/src/server.js` (header only)
- `docs/decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md` (status note)
- `docs/decisions/2026-09-09-tls-between-vercel-and-lightsail.md` (status)
- `docs/deployment/README.md`
- `docs/deployment/16-production-hardening-plan.md`
- `docs/03-system-design.md`
- `scripts/setup-lightsail-server.sh`
- `.github/workflows/ci-cd.yml`
- this report

**Resume wave 9 at:** item #6 (`docs/code/**`, plan above), then re-run the DONE grep:

```
grep -rnE "Express 4|React 18|RDS was chosen|MongoDB|dotenv" scripts/setup-lightsail-server.sh .github/workflows/ci-cd.yml docs/deployment docs/decisions docs/code docs/03-system-design.md
```

Then send the ≤8-line report.

**Queued wave 10 (all peer 2's files; gates as in wave 5: hermetic + pg on :55433 + build + the two-context browser check):**

1. **Meeting ENDED status.** Nothing sets `meeting.status = 'ENDED'`. Add an end path: the last participant leaves plus a grace period, and/or an explicit "end" by a participant. Persist `ended_at`. This later feeds no-show evidence.
2. **TURN credentials.** `turn:` URLs in `MEETING_ICE_SERVERS` are useless without username/credential. Either support `{urls, username, credential}` end to end, or reject `turn:` entries loudly at boot; never drop them silently.
3. **Socket transport.** The client is websocket-only, but peer 1's `vite.config.js` comment says it "falls back to polling". The orch recommends allowing the polling transport in the client, because corporate proxies kill WebSockets. Otherwise, give the orch corrected comment text to route to peer 1.
4. **`usersApi.ts` logout comment** says "revokes family", but the server revokes ALL of the user's tokens. Fix the comment; logout semantics are unchanged (peer 1 adds family revocation on replay in wave 11).
5. **`Search.tsx` comment** still points at Spring's `application.yml`. Remove or correct it.
6. **LIKE-escape unit test.** `search.test.js` runs on the memory double, so `likeContains` escaping is only exercised under pg. Add a hermetic unit test of the escaping function itself (`%`, `_`, `\` become literal).

Report for wave 10: `docs/handoff/2026-12-01-peer-2-wave10-report.md`.

# Orchestrator handoff — 2026-12-02 00:05 IST

Session stopped on Teja's request (machine out of CPU/RAM). Read this first.
Previous handoff: `2026-09-07-orchestrator-handoff.md` (now historical).
Wave rules + ownership table: `2026-12-01-peer-rules.md`. Peer reports: `2026-12-01-peer-*-report.md`.

## 1. State at stop

| Thing | State |
|---|---|
| `origin/main` | **`70f819c`** — everything committed through waves 1–10 docs |
| Vercel (`1on1.m`, open1on1.vercel.app) | production READY at `70f819c` |
| Lightsail box `oneonone-node-prod` 3.111.117.195 | runs `70f819c`, Node 26.14.0, pnpm 12.25.1, **PostgreSQL 19.0**, `USER_REPOSITORY=pg`, pm2 saved |
| Prod migrations applied | 0001, 0002, 0010, 0020, 0030, 0040, 0050, 0060, 0070 |
| Live check (Playwright, 2026-12-01 23:55) | register 201, login 200, /sessions /offerings /notifications /messages APIs all 200; `wss://…/socket.io` 404 (expected — no TLS) |
| Working tree | **wave 11 uncommitted** (see §2) — nothing else |
| Peers | peer 1 (c7) told to park; peer 2 (9c) parked 22:52 (resume file: `2026-12-01-peer-2-wave9-report.md`) |
| Background | no subagents, no local clusters, no dev ports |

## 2. Uncommitted — wave 11 (peer 1, auth hardening) — NOT VERIFIED

Files: `backend/src/repositories/userRepository.{memory,pg}.js`, `backend/src/routes/googleAuth.js`,
`backend/tests/auth.test.js`, `backend/tests/refreshRotation.test.js`, `docs/architecture/01-data-model.md`,
`frontend/src/pages/Login.tsx`, `Register.tsx`, report `2026-12-01-peer-1-wave11-report.md`.

What it does: refresh-token **family revocation on replay** (third `reuse` arm in the one-statement
rotate CTE), stale auth comments fixed, Login/Register use their own AuthResponse (no extra
rotation) and navigate to `/dashboard`.

Gate status (orchestrator re-run):
- hermetic `node --test` **211/211 pass**; frontend typecheck/lint/build/check:api **exit 0**.
- **pg run FAILED: 169 pass, 2 fail, 59 cancelled** on a throwaway PG18 cluster (:55434).
  Failures took ~15 s each (`bookings over HTTP`, `no-show after the grace window`,
  `GET /api/auth/google/callback`, `posts: create, like, comment, delete`) — matches the
  test-server **15 s boot timeout under CPU load** (peer 2 saw the same flake). Peer 1 reported
  230 pass on its own run. **Unconfirmed** — re-run on an idle machine before committing.

Peer 1 ran green at `--test-concurrency=2` (memory 211, pg 230); the orch run used the default
(higher) concurrency on a CPU-starved machine. **Re-run with `--test-concurrency=2`.**

Resume: on an idle machine, throwaway cluster → `node-pg-migrate up` → `USER_REPOSITORY=pg node --test`
with explicit `DATABASE_URL`/`TEST_DATABASE_URL` → if green, commit as
`fix(auth): revoke refresh family on replay, skip extra rotation on sign-in` → push → deploy box
(code-only, no migration) **with Teja's approval** (auto mode gates prod deploys).

## 3. Open decisions / blocked on Teja

1. **Domain for TLS** — decided: domain + Caddy. Any registrar (the ADR advises against Route 53 on
   cost). Then run `docs/deployment/17-tls-caddy-runbook.md`; apply its env.js/server.js/vercel.json
   diffs (§4/§5, option a: rewrite REST to https://DOMAIN, `VITE_REALTIME_URL` for sockets). Until then:
   Vercel→box leg is **plain HTTP** (logins cross in cleartext) and prod realtime is down (polling works).
2. **GitHub secrets** `VERCEL_TOKEN` / `LIGHTSAIL_SSH_KEY` absent → CI deploys skip; deploys are manual.
   CI should be green from `0eb17d3` (`.npmrc` list form) — **not yet confirmed on Actions**.
3. Delete the PG 16 cluster (stopped, port 5433) after a day healthy: `sudo pg_dropcluster 16 main && sudo apt-get purge -y postgresql-16`.
4. Test account `e2e-20261201-2240@example.com` exists in prod — delete when done testing.
5. Gemini keys in local root `.env` were printed into the session transcript (not git/external);
   optional rotation; rename to `GEMINI_API_KEY_n`.

## 4. Queued work

- **Peer 2 wave 9 remainder:** item 6 — `docs/code/03-backend.md`, `07-ci-and-security.md` dotenv claims.
- **Peer 2 wave 10:** meeting `status=ENDED` + `ended_at`; TURN `{urls,username,credential}` or reject at
  boot; Socket.IO polling transport fallback (vite comment is wrong); `usersApi.ts` logout comment;
  `Search.tsx` Spring comment; hermetic unit test of `likeContains` escaping; `NEW_REVIEW` notification
  type; memory profile `ratingAvg` hard-coded null.
- **Next product waves (PRD order):** wire `noShowEvidence()` to meeting attendance; group sessions
  (GROUP offerings return 409); S3 media uploads; rich profile (skills/links/experience, unaccent
  search); AI meeting notes (Gemini, backend-only, decided).

## 5. How this session worked (reuse it)

- Orchestrator + 2 peers, **write-ownership table** in the rules file; peers never commit; orch
  re-runs every gate itself, commits with explicit pathspecs, Conventional Commits, no attribution.
- **Commit at every fan-in before re-assigning the same files** — breaking this forced waves 4–7 into
  one interleaved commit.
- Cross-peer review caught 4 security bugs before merge: feed visibility IDOR, no-show refund bypass,
  reschedule cancel-fee bypass, early start/complete; docs writers caught the missing refresh-family
  revocation.
- Prod safety: snapshot or `pg_dump` before change; scripts run as files with `</dev/null`
  (apt swallowed a piped script); test-DB guard blocks 5432/15432.

## 6. Code guide

`docs/guide/00-index.md` → 01–09 (~60 Mermaid diagrams). Line refs in 05/06 drift as code moves.

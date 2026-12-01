# Peer 1 (c7) report — wave 2: upgrade to latest, 2026-12-01

I made no changes on the production box and staged or committed nothing. The throwaway PG cluster (port 55432) is
stopped, and so are my servers on :3000 and :5000.

## Gates

| # | Gate | Result |
|---|---|---|
| 1 | `pnpm install` (pnpm 12.25.1) | Clean: no peer-dependency warnings, and `--frozen-lockfile` passes pnpm 12's release-age gate with **zero exemptions** (see finding 5) |
| 2a | Backend tests, in-memory, Node 26.14.0 | **141/141 pass.** This was the last run; the count grows as peer 2 adds tests |
| 2b | Backend tests against PG on the throwaway cluster, via `pnpm run test:pg` with explicit URLs | **153 pass, 0 fail, 1 skip.** `migrate:test` ran clean |
| 3 | Frontend typecheck / lint (`--max-warnings 0`) / build | **All exit 0 on my parcel** (verified twice, the second time after the vendor split). **Currently red** because of peer 2's new feed files; see "Blocker" below |
| 3+ | `check:api` (new) | exit 0 |
| 3+ | Build: no chunk-size warning, every chunk under 500 kB | Yes. The chunk table is below |
| 4 | Headless Chrome smoke over CDP: `/` → `/login` → register → full reload of `/dashboard` | Pass on the **Vite dev server and on the built bundle** (`vite preview`), with zero page errors and the user's name rendered |

### Blocker — the current typecheck and build fail in peer 2's in-flight files, not in the upgrade
At 20:08 these appeared, untracked: `frontend/src/features/feed/**`,
`frontend/src/pages/Feed.tsx`, `feed.css` and `lib/feedApi.ts`. That was after my gates went
green. All 21 `tsc` errors are in those files, and none are anywhere else:
- `features/feed/api.ts` imports `get`, `del` and `post` from `lib/api`. `get` and `del` do not exist,
  and `post` exists but is module-private.
- Several files import `FeedPost`, `PageResponse`, `UserSummary`, `initialsOf`,
  `shortAge` and `safeHttpUrl` from `lib/types`. None of these exist.
- `Feed.tsx` imports `fetchFeed` from `lib/api`, which does not exist, and has 4 implicit-any
  errors that follow from those missing types.

Both `lib/api.ts` and `lib/types.ts` are mine, so this needs a contract decision from the orch. My
recommendation: feed code calls `apiRequest(method, path, body)`, which is already exported and gets the
401 retry, rather than reviving `get`/`post`/`del` wrappers. Feed types and
helpers go in `features/feed/types.ts`, following the same rule that puts users types in `usersApi.ts`.
If you want the wrappers anyway, it is a five-line addition and I can make it.

## Versions, before → after

| Package | Before | After | Note |
|---|---|---|---|
| Node (dev, via pnpm `devEngines.runtime`) | 24.14.0 (system) | **26.14.0** | pnpm downloads the pinned runtime per repo; the system Node is untouched |
| Node (CI) | 22 (frontend) / 24 (backend) | **26** | The two jobs had been testing different runtimes |
| `engines.node` (all 3 manifests) | none | **`26.x`** | The form Vercel documents for choosing its build Node |
| pnpm | 11.25.0 | **12.25.1** | `packageManager` and `devEngines.packageManager` agree |
| express | 4.22.2 | **5.3.0** | |
| jose | 6.2.11 | **6.2.18** | 6.2.19 is quarantined (finding 5) |
| pg | 8.23.0 | **8.23.1** | |
| cors | 2.8.5 | **2.8.6** | |
| dotenv | 16.6.1 | **removed** | Finding 3 |
| nodemon | ^3.0.1 | **3.1.14** | |
| concurrently | 8.2.2 | **10.0.7** | |
| react / react-dom | 18.3.1 | **19.3.1** | |
| @types/react / @types/react-dom | 18.3.31 / 18.3.7 | **19.3.3 / 19.3.0** | |
| react-router-dom | 7.18.3 | **7.18.7** | |
| vite | 6.4.3 | **8.4.0** | Builds with Rolldown |
| @vitejs/plugin-react | 4.7.0 | **6.3.0** | |
| typescript | 5.9.3 | **6.0.3, not 7.0.2** | Finding 1 |
| eslint | 10.10.0 | **10.16.0** | |
| typescript-eslint | 8.69.0 | **8.74.0** | |
| @types/node | 22.20.1 | **26.6.11** | |
| globals | 17.12.0 | **17.14.0** | 17.15.0 is quarantined (finding 5) |
| eslint-plugin-react-refresh | 0.5.6 | **0.5.8** | |
| @eslint/js 10.0.1, eslint-plugin-react-hooks 7.1.1, bcryptjs 3.0.3, cookie-parser 1.4.7, node-pg-migrate 9.0.0 | — | unchanged | Each was already the latest |
| PostgreSQL | local tests on 18.6; prod about 16 | prod → **19.0** | Runbook only (below) |

## Findings: the known risks, and which ones hit

1. **(a) TypeScript 7: HIT.** typescript-eslint 8.74.0 declares a peer range of `typescript >=4.8.4 <6.1.0`.
   Its experimental `@typescript/native` support covers only 7.1 dev and beta builds.
   TS 7.0 is the Go compiler and does not ship the JS compiler API that typescript-estree
   parses with. So I pinned **`typescript: ~6.0.3`**. The tilde keeps it below 6.1, matching
   typescript-eslint's ceiling. Lint stays a real gate.
   **Revisit when** typescript-eslint widens its peer range to include 7.x.
2. **(b) Express 5: no breakage.** None of the backend routes uses `*`, `?` or regex paths, and nothing
   assigns to `req.query` or `req.body`. Rejected async promises are already wrapped by
   `asyncHandler`, which Express 5 now makes redundant but harmless. Removing it would touch peer 2's
   `users.js`, so I left it; it can go in a separate parcel.
3. **(c) dotenv: deleted.** Its only user was `src/config/loadEnv.js`, which now calls
   `process.loadEnvFile()` in a try/catch that swallows only `ENOENT`.
   I verified the behaviour: a variable the shell already set wins over the file, and a missing file
   raises `ENOENT`. That matches dotenv's semantics. I also fixed two comments that still described
   dotenv, in `loadEnv.js` and `env.js:24`. `env.js` is unowned; I took it as part of the upgrade.
4. **(d) Vite 8 / Rolldown: no breakage.** It still writes to `dist/`, and `vercel.json` sets no
   `outputDirectory`, so the Vercel preset still matches. The rewrites are untouched.
5. **pnpm 12 quarantines new releases (an extra risk you did not list).** By default it enforces
   `minimumReleaseAge`, a 24-hour quarantine against freshly hijacked releases.
   When I installed, pnpm **wrote its own exemptions** into `pnpm-workspace.yaml` for
   `jose@6.2.19` (20 hours old) and `globals@17.15.0` (42 minutes old).
   `jose` is our JWT library, the most sensitive package to wave through. The release notes for 6.2.19
   say "Refactor: reject boxed audience options", which is not a security fix. So waiting a day costs
   nothing. I removed the exemptions and resolved `jose@6.2.18` and `globals@17.14.0`. The manifests
   say `^6.2.18` and `^17.14.0`, so the next `pnpm update` picks up the new versions once they pass
   the 24 hours. `pnpm-workspace.yaml` is unchanged from HEAD.
6. **Corepack is gone in Node 25+.** CI's `corepack enable` would fail on Node 26.
   Both jobs now use `pnpm/action-setup@v4`, which reads the version from `packageManager`.
7. **esbuild has left the lockfile.** Vite 8 no longer depends on it, so `allowBuilds: { esbuild: true }`
   and `.npmrc only-built-dependencies=["esbuild"]` allowlist nothing. I left both in place, because
   the empty allowlist still blocks builds and native addons, which is the property CLAUDE.md relies on.
   CLAUDE.md's wording ("esbuild") is stale; the orch owns that file.

## Asked-for features

### The 401 refresh-retry (`frontend/src/lib/api.ts`)
**Exports:**
- `apiRequest(method: HttpMethod, path: string, body?: unknown): Promise<unknown>`
- `type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"`
- `setSessionListener(fn | null)`
- `refreshSession()`, now single-flight
- `ApiError`, `NetworkError` and `getAccessToken` are unchanged

**Behaviour:**
- **The refresh is single-flight.** Every concurrent caller gets the same promise: AuthProvider's
  mount refresh and any number of 401 retries. The single-use cookie therefore rotates once, not N times.
- **401 handling.** A 401 from a non-`/api/auth/*` path triggers one shared refresh and then
  exactly one retry. A 401 on an auth path is passed through untouched, because there it means
  wrong password or no session.
- **When refresh is refused.** The caller gets the original 401. The access token is cleared, and
  AuthProvider is told the user is signed out through the listener.
- **When the network blips.** Nobody is signed out.

AuthProvider (`lib/auth.tsx`) registers the listener. The `started` ref is kept as the StrictMode guard.

**For peer 2:** `usersApi.request()` can become
`return apiRequest(method, path, body)`. It is a one-line change in their file, and it removes the
duplicated fetch, error mapping and token header.

**Runnable check:** `pnpm --filter 1on1-frontend run check:api` runs `frontend/scripts/check-api.mts`.
It imports the **real** `api.ts` (Node 26 strips the types) and asserts:
- 3 concurrent 401s plus 1 explicit refresh cause exactly 1 refresh call, and all retries succeed;
- auth paths never refresh;
- a refused refresh surfaces the original 401, clears the token, and notifies the listener with null.

It is wired into CI. The only change to `api.ts` it needed was `import.meta.env?.`
(`import.meta.env` exists only under Vite).

### The vendor chunk split (`frontend/vite.config.js`)
The API is verified against rolldown's manual-code-splitting docs, and Vite 8's own warning names
the mount point: `build.rolldownOptions.output.codeSplitting.groups`.
- `vendor-react`: `/node_modules[\\/](react|react-dom|scheduler)[\\/]/`, priority 20.
- `vendor-router`: `/node_modules[\\/](react-router|react-router-dom)[\\/]/`, priority 10.
- The regexes are anchored on `node_modules/<pkg>/`, so `react` cannot swallow `react-router`.
  pnpm's `.pnpm/x/node_modules/<pkg>/` paths end the same way.
- `chunkSizeWarningLimit` was **not** raised.

| Chunk | Size | gzip |
|---|---|---|
| vendor-react | 425.30 kB | 129.41 kB |
| index (entry) | 47.80 kB | 11.17 kB |
| vendor-router | 39.51 kB | 14.18 kB |
| Profile | 20.72 kB | 4.26 kB |
| Search | 9.23 kB | 2.57 kB |
| AppShell | 6.53 kB | 2.30 kB |
| Login | 5.95 kB | 2.09 kB |
| Register | 5.02 kB | 1.97 kB |
| validate | 4.39 kB | 1.33 kB |
| Dashboard | 3.21 kB | 0.82 kB |
| OAuthCallback | 1.42 kB | 0.65 kB |
| rolldown-runtime | 0.59 kB | 0.35 kB |

The entry chunk went from 564 kB to 48 kB. `vendor-react` is almost all react-dom 19 and cannot be
split further without splitting React itself. It is now the largest chunk, at 85% of the limit.

### The `.env` trap
- **Root `.env`:** both tunnel URLs now use **127.0.0.1:15432**, and the tunnel command in the comment
  is `ssh -L 15432:localhost:5432 …`. I added the reason as a comment. Only the ports changed; the
  passwords are untouched and were never printed.
- **`backend/scripts/guard-test-db.mjs`** (new) runs first, with the same `--env-file-if-exists`, in
  `test:pg`, `migrate:test` and `migrate:test:down`. It refuses to continue if `TEST_DATABASE_URL` or
  `DATABASE_URL` has a non-local host, or uses port **5432** (the local service) or port **15432**
  (the prod tunnel). Port 15432 is blocked because a host check alone would let the tunnel through:
  it looks like localhost but is production.
  - Override: `ALLOW_NONLOCAL_TEST_DB=1`.
  - Verified: against the old `.env` it exits 1, naming both variables. With the explicit
    55432 URLs it passes.
- **`backend/.env.example`:** documents the guard and the tunnel port, and the example test URL is
  now `localhost:55432`.

## Files changed (all in my partition)
- `package.json`, `backend/package.json`, `frontend/package.json`, `pnpm-lock.yaml`
- `frontend/vite.config.js`, `frontend/src/lib/api.ts`, `frontend/src/lib/auth.tsx`,
  `frontend/scripts/check-api.mts` (new)
- `backend/src/config/loadEnv.js`, `backend/src/config/env.js` (comment only),
  `backend/scripts/guard-test-db.mjs` (new), `backend/.env.example`, root `.env`
- `.github/workflows/ci-cd.yml`
- JSON manifests cannot carry comments, so the reasons for each manifest change are in this report.

I did not edit `userRepository.memory.js`, as you asked. The upgrade did not need any change there.

## Before you push: the CI deploy job will hit the un-upgraded box
`deploy-lightsail` runs `pnpm install --frozen-lockfile` and `migrate:up` **on the box**, where the
system has Node 22 and pnpm 11. What I expect, but have not tested:
- pnpm 11 reads `devEngines` and self-switches to pnpm 12.
- It downloads Node 26 into the repo for scripts, so `migrate:up` runs on 26.
- pm2 keeps running `server.js` on the system Node 22. The code itself works on 22:
  `process.loadEnvFile`, Express 5, jose and pg all support it.
- `engines: 26.x` is advisory unless `engine-strict` is on.

**Recommendation:** run the runbook below (with Teja's approval) **before** pushing this wave.
The alternative is to push and then watch the deploy job.

## Runbook — prod box upgrade (do not run without Teja's approval)

The box is Ubuntu 24.04 (noble). As of 2026-12-01, the package indexes show `nodejs 26.14.0-1nodesource1`
in NodeSource's `node_26.x`, and `postgresql-19 19.0-2.pgdg24.04+1` in PGDG `noble-pgdg main`.
**I could not run read-only version checks**: no Lightsail key exists on this machine, and fetching the
private key from AWS would go beyond a read-only check. So the step 0 preflight is part of the runbook.

**PG 19.0 is a `.0` release.** The DB is nearly empty and a snapshot is a cheap rollback, so the
risk is acceptable. **Waiting for 19.1 is also reasonable**; that is Teja's call. Also note that the
tests ran against PG 18.6 locally. Ideally, run the PG suite on 19 before upgrading the box.

```bash
# 0. Preflight (read-only): record what is there, so you know what you are rolling back to.
ssh -i <key> ubuntu@3.111.117.195 '
  node -v; pnpm -v; pm2 -v; lsb_release -ds
  pg_lsclusters
  sudo -u postgres psql -Atc "select version()"
  sudo -u postgres psql -d oneonone_prod -Atc "select name from pgmigrations order by id"
  sudo -u postgres psql -d oneonone_prod -Atc "select count(*) from app_user"
  ss -ltnp | grep 5432'

# 1. Snapshot first; it is the real rollback for everything below.
aws lightsail create-instance-snapshot --instance-name <instance> \
  --instance-snapshot-name 1on1-pre-node26-pg19-$(date +%Y%m%d) --region ap-south-1
aws lightsail get-instance-snapshot --instance-snapshot-name <name> --region ap-south-1 \
  --query 'instanceSnapshot.state'          # wait for "available"

# 2. Logical backup too, kept off-box. It is a seconds-scale restore path without a full snapshot restore.
ssh ... 'sudo -u postgres pg_dumpall > ~/pg16-dumpall-$(date +%F).sql'
scp -i <key> ubuntu@3.111.117.195:~/pg16-dumpall-*.sql ./      # keep a local copy

# 3. Node 26 via NodeSource (replaces the NodeSource 22 repo).
ssh ... '
  curl -fsSL https://deb.nodesource.com/setup_26.x | sudo -E bash -
  sudo apt-get install -y nodejs
  node -v                                    # expect v26.14.0
  # Node 26 has no corepack, so install pnpm 12 globally with npm (outside the repo).
  sudo npm i -g pnpm@12.25.1 pm2@latest
  pnpm -v                                    # expect 12.25.1
  pm2 update                                 # restarts the pm2 daemon under the new Node'

# 4. PostgreSQL 16 -> 19. pg_upgradecluster -m dump is the dump/restore path. It keeps the old
#    cluster, stopped, on another port, and gives the new one 5432 with the same config and roles.
ssh ... '
  sudo install -d /usr/share/postgresql-common/pgdg
  sudo curl -fsSo /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
       https://www.postgresql.org/media/keys/ACCC4CF8.asc
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt noble-pgdg main" \
       | sudo tee /etc/apt/sources.list.d/pgdg.list
  sudo apt-get update && sudo apt-get install -y postgresql-19
  # apt auto-creates an empty 19/main cluster; drop it so upgradecluster can create its own.
  sudo pg_dropcluster 19 main --stop
  pm2 stop 1on1-backend                      # no writes during the dump
  sudo pg_upgradecluster -v 19 -m dump 16 main
  pg_lsclusters                              # expect: 19 main 5432 online; 16 main 543x down
  sudo -u postgres psql -Atc "select version()"
  sudo -u postgres psql -d oneonone_prod -Atc "select extname from pg_extension"   # btree_gist, pg_trgm, unaccent
  sudo -u postgres psql -d oneonone_prod -Atc "select count(*) from app_user"      # same as preflight'

# 5. Redeploy the app on the new runtimes and verify.
ssh ... '
  cd /home/ubuntu/1on1 && git pull origin main
  pnpm install --frozen-lockfile
  pnpm --filter 1on1-backend run migrate:up
  pm2 restart 1on1-backend --update-env
  sleep 5 && curl -fsS --retry 5 --retry-connrefused http://localhost:5000/api/health'
# Then, from a browser: register a new account, log in, and reload /dashboard.

# 6. Clean up only after a day of healthy traffic.
ssh ... 'sudo pg_dropcluster 16 main && sudo apt-get purge -y postgresql-16'
```

**Rollback:**
- **Anything wrong before step 6:** restore the step 1 snapshot to a new instance, then move the static
  IP to it. That restores everything, Node and PG alike.
- **PG only, keeping Node 26:**
  ```bash
  pm2 stop 1on1-backend
  sudo pg_ctlcluster 19 main stop
  sudo sed -i "s/^port = .*/port = 5433/" /etc/postgresql/19/main/postgresql.conf
  sudo sed -i "s/^port = .*/port = 5432/" /etc/postgresql/16/main/postgresql.conf
  sudo pg_ctlcluster 16 main start
  pm2 start 1on1-backend
  ```
  The 16 cluster is untouched by `pg_upgradecluster -m dump`.
- **Node only:**
  ```bash
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y --allow-downgrades nodejs
  sudo npm i -g pnpm@11.25.0 pm2
  pm2 update
  ```
  On Node 22, the app runs, but the repo's `devEngines` will download Node 26 for scripts.

## Open questions for the orch
1. The feed contract (Blocker above): should feed code use `apiRequest`, or should I add `get/post/del`
   wrappers to `api.ts`?
2. The timing of the push relative to the runbook (see the deploy-job section).
3. PG 19.0 now, or wait for 19.1.
4. CLAUDE.md is stale: it says "Node v24", "React 18", "pnpm 11", and describes the esbuild allowlist.
   The orch owns that file.

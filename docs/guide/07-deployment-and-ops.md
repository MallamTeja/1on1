# 07 — Deployment and operations

> **Scope:** how the `1on1` keeper repo reaches production, and how to run it once it is there.
> Nothing here applies to the legacy `1on1_sb` repo.
>
> **State as of 2026-12-01.** Deeper history lives in
> [16-production-hardening-plan.md](../deployment/16-production-hardening-plan.md) (the audit),
> [the TLS ADR](../decisions/2026-09-09-tls-between-vercel-and-lightsail.md) and
> [the hosting ADR](../decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md). This
> guide links to them instead of copying them. Section 9 lists the parts that are stale.
>
> **This page contains no secrets, and it must never contain any.** Variable names only.

---

## 1. What runs where

| Piece | Where | Identity | Notes |
|---|---|---|---|
| Frontend (static SPA) | Vercel | `open1on1.vercel.app` | Built from `frontend/`. [vercel.json](../../frontend/vercel.json) rewrites `/api/*` to the box. |
| Backend API | AWS Lightsail, `ap-south-1` | instance `oneonone-node-prod`, static IP `3.111.117.195` | Ubuntu 24.04, pm2 process `1on1-backend` on port 5000 |
| Database | Same Lightsail box | PostgreSQL 19, `localhost` only | Never exposed. Reach it over an SSH tunnel whose local end is 15432. |
| Firewall | Lightsail | open: 22, 80, 443, 5000 | 5000 closes after the TLS work |
| Cost | | about ₹470/mo | inside the ₹800/mo ceiling |
| External APIs | Google OAuth, Gemini | | Called by the app. Not hosting, so the AWS-only rule still holds. |

**Why co-locate Node and Postgres?** Price and simplicity. One box, one bill, and Postgres never
needs a public port, because the API talks to it over `localhost`. The cost is a single point
of failure, so **snapshots are the backup**. That is why the runbook starts with one.

---

## 2. Topology: today vs target

### Today

```mermaid
flowchart LR
    B["Browser"] -->|"HTTPS + HSTS"| V["Vercel edge<br/>open1on1.vercel.app"]
    V -->|"HTTP :5000 - CLEARTEXT"| E["Express 5<br/>pm2 1on1-backend"]
    B -.->|"wss blocked"| X["no WebSocket path"]
    subgraph BOX["Lightsail 3.111.117.195"]
        E --> P[("Postgres 19<br/>localhost:5432")]
    end
    I["Internet"] -->|":5000 open"| E
    I -->|":22 SSH"| BOX
```

Two problems are visible:

1. **The Vercel-to-box leg is plain HTTP.** Login passwords, the 30-day refresh cookie and every
   bearer token cross the public internet unencrypted. The browser shows a padlock, because its
   own leg to Vercel is TLS. That padlock is misleading.
2. **WebSockets cannot work.** Vercel rewrites do not proxy the upgrade, and an `https://` page
   cannot open `ws://` to a bare IP. Meeting signalling therefore runs only locally.

### Target (decided, waiting on the domain purchase)

```mermaid
flowchart LR
    B["Browser"] -->|HTTPS| V["Vercel edge"]
    V -->|"HTTPS :443"| C["Caddy<br/>auto-TLS"]
    B -->|"wss :443"| C
    subgraph BOX["Lightsail"]
        C -->|"localhost:5000"| E["Express 5"]
        E --> P[("Postgres 19<br/>localhost")]
    end
    D["Route 53<br/>api domain"] -.->|"A record"| C
    I["Internet"] -.->|":5000 CLOSED"| BOX
```

Steps, in order. Each one depends on the one before it.

1. Buy a domain in Route 53, then point an A record at `3.111.117.195`.
2. Install Caddy on the box. It gets and renews a Let's Encrypt certificate on its own.
3. Change [vercel.json](../../frontend/vercel.json) to `https://<api-domain>/api/:match*`.
4. Close port 5000 in the Lightsail firewall. Express then answers only through Caddy.
5. Point the Socket.IO client at `wss://<api-domain>` directly, because Vercel cannot proxy it.

**Why Caddy, not nginx plus certbot?** Caddy does certificate issuance and renewal in its own
process, with a three-line config. The box has no monitoring, so an option whose failure is a
**silent** certificate expiry is worse here than it would be with paging. The full option list,
including why Cloudflare Tunnel and a self-signed certificate were rejected, is in
[the TLS ADR](../decisions/2026-09-09-tls-between-vercel-and-lightsail.md).

**Things the TLS work will touch that are easy to miss:**

- `GOOGLE_OAUTH_REDIRECT_URI` and the Google console entry must change to the https URL, byte
  for byte.
- If the API moves to its own site, `COOKIE_SAMESITE` must become `none`, which also needs
  `COOKIE_SECURE=true`.
- `CORS_ALLOWED_ORIGINS` must list the frontend origin that calls the API directly over `wss`.

---

## 3. The deploy, step by step

CI is defined in [.github/workflows/ci-cd.yml](../../.github/workflows/ci-cd.yml). It always runs
the frontend and backend checks. The two deploy jobs **fail closed**: each one skips unless its
secret exists (`VERCEL_TOKEN` or `LIGHTSAIL_SSH_KEY`). **Neither secret is set today, so every
production deploy is manual.**

```mermaid
flowchart LR
    PUSH["push to main"] --> TF["test-frontend<br/>typecheck, lint,<br/>links, api, build"]
    PUSH --> TB["test-backend<br/>node --test"]
    TF --> DV{"VERCEL_TOKEN<br/>set?"}
    TB --> DV
    TF --> DA{"LIGHTSAIL_SSH_KEY<br/>set?"}
    TB --> DA
    DV -->|no - today| SKIP1["skip, stay green"]
    DV -->|yes| VD["vercel --prod"]
    DA -->|no - today| SKIP2["skip, stay green"]
    DA -->|yes| SSH["SSH deploy script"]
```

The manual backend deploy, as Teja runs it:

```mermaid
sequenceDiagram
    autonumber
    actor T as Teja - laptop
    participant LS as Lightsail console
    participant BOX as oneonone-node-prod
    participant PG as PostgreSQL 19
    participant PM as pm2 1on1-backend

    T->>LS: take a snapshot - risky change?
    LS-->>T: snapshot available
    T->>BOX: ssh, cd /home/ubuntu/1on1
    T->>BOX: git pull --ff-only
    alt history diverged
        BOX-->>T: refuses - stop and investigate
    end
    T->>BOX: pnpm install --frozen-lockfile
    alt lockfile out of date
        BOX-->>T: fails - fix locally, push, retry
    end
    T->>BOX: pnpm --filter 1on1-backend run migrate:up
    BOX->>PG: apply new migrations in order
    PG-->>BOX: ok, or error and stop
    T->>PM: pm2 restart 1on1-backend --update-env
    PM-->>T: restarted
    T->>BOX: curl -fsS http://127.0.0.1:5000/api/health
    alt 200 status ok
        BOX-->>T: done - pm2 save
    else connection refused or 5xx
        BOX-->>T: pm2 logs, fix or roll back
    end
```

The commands, verbatim:

```bash
cd /home/ubuntu/1on1
git pull --ff-only
pnpm install --frozen-lockfile
pnpm --filter 1on1-backend run migrate:up
pm2 restart 1on1-backend --update-env
curl -fsS --retry 5 --retry-delay 2 --retry-connrefused http://127.0.0.1:5000/api/health
pm2 save
```

The frontend deploys through Vercel's own Git integration or `vercel --prod` from `frontend/`.
It needs no box access.

---

## 4. Why each safety step exists

Every step above guards against a failure that already happened in this repo, or one the audit
found. Learn the failure, and the step stops looking like ceremony.

| Step | The failure it prevents | Pattern |
|---|---|---|
| **Snapshot first** | One box holds code **and** data. A bad migration or a failed OS upgrade has no other undo. | Gate an irreversible step behind a restore point. |
| **`git pull --ff-only`** | A plain `git pull` can make a merge commit on the box, so production runs code that exists in no reviewed branch. `--ff-only` refuses instead. | Fail on surprise, never improvise. |
| **`--frozen-lockfile`** | Without it pnpm may resolve newer versions on the box than the ones CI tested. | Reproducible builds: prod runs what CI ran. |
| **`migrate:up` before restart** | New code that expects a new column crashes on the old schema. Migrating first means the restart meets the schema it needs. | Expand the schema, then switch the code. |
| **`pm2 restart --update-env`** | A plain `pm2 restart` reuses the environment captured at the first `pm2 start`. Edits to `.env` silently do nothing. | Make config changes take effect explicitly. |
| **`curl -f` health check** | pm2 reports success for a process that starts and then crashes on import. Only a real HTTP 200 proves the API is up. `-f` turns a 5xx into a non-zero exit. | Verify the outcome, not the exit code of the tool. |
| **`set -e` + `set -o pipefail`** (CI script) | Without them each command ran on its own. A failed pull or migration was ignored and the job went green anyway. | A check must be able to stop the step after it. |
| **Deploy jobs fail closed** | A fork or a clone without secrets must never half-run a deploy. | Missing credential means skip, never guess. |
| **`pm2 save`** | After a reboot, `pm2 resurrect` restores a stale process list, and nothing listens. It also needs `pm2 startup` run once to install the systemd unit. | Persist runtime state you depend on. |
| **Run scripts as files with `</dev/null`** | Piping a script over `ssh bash -s` let `apt-get` read the rest of the script from stdin as input. It swallowed the remaining commands silently. | Never share stdin between a script and the tools it calls. |

That last lesson, as a recipe:

```bash
# Bad: apt-get reads the rest of the piped script as its own stdin
ssh box 'bash -s' < upgrade.sh

# Good: copy the script, run it as a file, and give it an empty stdin
scp upgrade.sh box:/tmp/upgrade.sh
ssh box 'bash /tmp/upgrade.sh </dev/null'
```

---

## 5. Runbook

Each row is a self-contained procedure. **Take a snapshot before any row marked risky.**

| Task | Risky? | Steps | Done when |
|---|---|---|---|
| **Deploy the backend** | yes, if it adds migrations | 1. Snapshot (Lightsail console, then Snapshots). 2. Run the commands in [§3](#3-the-deploy-step-by-step). | `curl` returns `{"status":"ok"}`, and `pm2 status` shows `online` with a stable restart count. |
| **Roll back via snapshot** | yes, this is the undo | 1. Lightsail console: create a **new** instance from the snapshot. Do not overwrite the live instance. 2. Check it with `curl http://<new-ip>:5000/api/health`. 3. Move the static IP `3.111.117.195` to the new instance. 4. Keep the old instance stopped until the new one has served traffic for a day. | Health is 200 on `3.111.117.195`, and the app logs in through Vercel. |
| **Roll back code only** | no, if no migration ran | `git reset --hard <previous-sha>` **on the box only**, then `pnpm install --frozen-lockfile` and `pm2 restart 1on1-backend --update-env`. If a migration did run, use `migrate:down` first, or restore the snapshot. | Health 200, and the previous behaviour is back. |
| **Rotate the DB password** | yes | 1. Snapshot. 2. On the box: `sudo -u postgres psql -c "ALTER ROLE <app_role> PASSWORD '<new>'"`, typed interactively and never committed. 3. Update `DATABASE_URL` in `/home/ubuntu/1on1/.env`. 4. `pm2 restart 1on1-backend --update-env`. 5. Health check, then a real sign-in. 6. **Prove the old password is rejected**: connect with it and expect an auth failure. | The new password works, and the old one is refused. |
| **Add a migration** | yes, on deploy | 1. Add `backend/migrations/00NN_<what>.js` with the next free number. 2. Write `up` **and** `down`. 3. Locally: `pnpm --filter 1on1-backend migrate:test`, then `migrate:test:down`, then `migrate:test` again, to prove it reverses. 4. Run `test:pg`. 5. Commit, then deploy (row 1). | `migrate:up` on the box prints the new migration, and health is 200. |
| **Read prod data from a laptop** | no, read-only | `ssh -i <key> -L 15432:localhost:5432 ubuntu@3.111.117.195 -N`, then connect to `localhost:15432`. | You can query. **Never run tests against this port.** The guard blocks it. |

### Why the password rotation ends with "prove the old one is rejected"

The DB password once leaked in public commit `ba393d3`. It was rotated, and the old value was then
**tested and confirmed rejected**. A rotation you have not verified is only a hope. If the
`ALTER ROLE` silently hit the wrong role, the leaked value would still work. Treat any committed
secret as public forever: git history keeps it even after a fix commit. Rotate it, never just
delete the line.

### The test-database guard

[guard-test-db.mjs](../../backend/scripts/guard-test-db.mjs) runs before `test:pg`, `migrate:test`
and `migrate:test:down`. It refuses:

- any host that is not `localhost`, `127.0.0.1` or `::1` ([line 16](../../backend/scripts/guard-test-db.mjs)).
- port **5432**, the laptop's own Postgres service ([line 20](../../backend/scripts/guard-test-db.mjs)).
- port **15432**, the SSH tunnel to **production**. The root `.env` tunnel URLs use 15432 on
  purpose, so the guard can recognise them.

Test suites register users and revoke sessions. Pointed at production, they would damage real
accounts. Use a throwaway cluster on its own port (for example `initdb` plus `pg_ctl` on 55432).
The only override is `ALLOW_NONLOCAL_TEST_DB=1`, and it must be typed on purpose.

```mermaid
flowchart TD
    S["pnpm test:pg / migrate:test"] --> G{"guard-test-db.mjs"}
    G -->|"ALLOW_NONLOCAL_TEST_DB=1"| RUN["run"]
    G -->|"host not local"| STOP["exit 1 - refuse"]
    G -->|"port 5432 or 15432"| STOP
    G -->|"localhost:55432 etc"| RUN
```

---

## 6. Environment variables (names only)

There is **one** `.env`, at the repo root. Copy [backend/.env.example](../../backend/.env.example)
to `<repo root>/.env`. The backend loads it with `process.loadEnvFile`, and Vite reads the same
file through `envDir: '../'`. On the box it lives at `/home/ubuntu/1on1/.env`.

| Name | Read by | Required in prod? | Purpose |
|---|---|---|---|
| `PORT` | [env.js](../../backend/src/config/env.js) | no (default 5000) | Express listen port. Must match the Vite proxy and the Vercel rewrite. |
| `NODE_ENV` | env.js, repository facades | **yes, `production`** | Flips cookie `Secure`, makes secrets mandatory, and makes memory stores refuse to load. |
| `JWT_ACCESS_SECRET` | env.js | **yes**, fatal if missing | Signs access JWTs. A dev fallback is random per process. |
| `ACCESS_TOKEN_TTL_SECONDS` | env.js | no (900) | Access token lifetime, which equals its blast radius. |
| `REFRESH_TOKEN_TTL_DAYS` | env.js | no (30) | Refresh cookie lifetime. |
| `CORS_ALLOWED_ORIGINS` | env.js | **yes** | Comma-separated credentialed origins. A security boundary. |
| `FRONTEND_URL` | env.js | yes | Where the Google callback sends the browser. |
| `COOKIE_SECURE` | env.js | no (from `NODE_ENV`) | HTTPS-only cookies. |
| `COOKIE_SAMESITE` | env.js | no (`lax`) | Becomes `none` if the API moves to its own site. |
| `GOOGLE_OAUTH_CLIENT_ID` | env.js | optional | Google sign-in. If blank, those routes answer 503. |
| `GOOGLE_OAUTH_CLIENT_SECRET` | env.js | optional | A real credential. Never log it or put it in the frontend. |
| `GOOGLE_OAUTH_REDIRECT_URI` | env.js | with Google | Must match the Google console byte for byte. |
| `USER_REPOSITORY` | [userRepository.js](../../backend/src/repositories/userRepository.js) | no (`pg` in prod) | `pg` or `memory`. `memory` in production refuses to boot. |
| `DATABASE_URL` | [pool.js](../../backend/src/db/pool.js), migrations | **yes** | The app's database. Read lazily on the first query. |
| `TEST_DATABASE_URL` | tests, `migrate:test` | test only | A separate name on purpose, so a typo cannot aim tests at real data. |
| `ALLOW_NONLOCAL_TEST_DB` | guard-test-db.mjs | never in prod | Deliberate override of the test-DB guard. |
| `PGSSLMODE` | pool.js | no (`disable`) | `disable` on the box, where Postgres is localhost-only. |
| `PGSSLROOTCERT` | pool.js | with `verify-full` | CA bundle. `verify-full` refuses to run without it. |
| `MEETING_ICE_SERVERS` | [routes/meetings.js](../../backend/src/routes/meetings.js) | optional | STUN/TURN list. **Missing from `.env.example` today.** |

**CI secrets** (GitHub repository settings, never in the repo): `VERCEL_TOKEN`, `VERCEL_ORG_ID`,
`VERCEL_PROJECT_ID`, `LIGHTSAIL_SSH_KEY`, `LIGHTSAIL_HOST`, `LIGHTSAIL_USER`. None of them is set
today.

> **`VITE_` prefix warning.** Vite embeds any `VITE_*` variable in the public browser bundle. No
> secret may ever carry that prefix.

---

## 7. Ops history worth knowing (2026-12-01)

```mermaid
stateDiagram-v2
    [*] --> Leaked: DB password in public commit ba393d3
    Leaked --> Rotated: ALTER ROLE + .env update
    Rotated --> Verified: old password rejected
    Verified --> Snapshot1: snapshot before upgrades
    Snapshot1 --> Node26: Node 22 to 26
    Node26 --> PG19: PG 16 to 19 via pg_upgradecluster
    PG19 --> Soak: old 16 cluster kept stopped on 5433
    Soak --> [*]: drop old cluster after one day
```

- **Snapshot before every risky change.** This was the rule for the Node and Postgres upgrades.
- **`pg_upgradecluster 16 main`** moved the data to PG 19. The old 16 cluster was kept
  **stopped on port 5433** for a day as a fast fallback. Keeping the old version next to the new
  one costs disk for a day. In exchange, rollback takes minutes instead of a snapshot restore.
- **Node 22 to 26** happened on the box and in CI together, so CI tests what production runs.
  Node 26 no longer bundles corepack, so CI installs pnpm with `pnpm/action-setup`.
- **The `ssh bash -s` lesson** from [§4](#4-why-each-safety-step-exists).

---

## 8. Known gaps (open, not done)

| Gap | Risk | Status |
|---|---|---|
| Vercel-to-box leg is plain HTTP | Credentials in cleartext on the public internet | Decided: Route 53 + Caddy. **Domain purchase pending.** |
| Port 5000 open to the internet | The API is reachable without Vercel, bypassing its edge | Closes with the TLS work |
| WebSockets impossible in prod | Meetings work only locally | Unblocked by the TLS work |
| CI deploy secrets absent | Deploys are manual, so steps can be skipped by hand | Add `LIGHTSAIL_SSH_KEY` and `VERCEL_TOKEN` when ready |
| CI SSH script uses `git pull origin main`, not `--ff-only` | The automated path is less strict than the manual one | Align [ci-cd.yml](../../.github/workflows/ci-cd.yml) with §3 before enabling the secret |
| CI `LIGHTSAIL_HOST` falls back to a hard-coded IP | The deploy cannot fail closed on host config | Tracked in the workflow comment |
| `pm2 startup` | The CI comment says it still needs a one-time run. Without it a reboot leaves nothing listening. | Verify on the box with `systemctl status pm2-ubuntu` |
| No monitoring or alerting | Outages are silent | Not started |

---

## 9. Stale docs found while writing this

| Doc | Stale part | Current fact |
|---|---|---|
| [docs/deployment/README.md](../deployment/README.md) | "Database decided: RDS PostgreSQL … not provisioned"; `nano_3_1` at $5.00/mo | PostgreSQL 19 on the Lightsail box. Check the bundle size in the console before relying on the RAM figure. |
| [hosting ADR](../decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md) | "Runs the Express 4 backend" | Express 5 |
| [TLS ADR](../decisions/2026-09-09-tls-between-vercel-and-lightsail.md) | Status "proposed" | Decided: domain + Caddy, port 5000 to close |
| [16-production-hardening-plan.md](../deployment/16-production-hardening-plan.md) | Header says every production remediation is "UNAPPROVED and unapplied"; finding 12 says the setup script installs Node **24** | Production changes have since been applied (password rotation, Node 26, PG 19). Node is 26 in CI, `engines` and on the box. |
| [server.js header](../../backend/src/server.js) | Production runs the in-memory store, `NODE_ENV` unset | pg repositories and `migrate:up` now exist. Re-verify the box's env. |
| [docs/code/03-backend.md](../code/03-backend.md), [docs/code/07-ci-and-security.md](../code/07-ci-and-security.md) | `dotenv`, and "no `.env.example`" | `process.loadEnvFile`, and `.env.example` exists |
| [backend/.env.example](../../backend/.env.example) | `MEETING_ICE_SERVERS` not listed | Read by `routes/meetings.js` |

---

## Related

- [01-architecture.md](01-architecture.md): what is being deployed.
- [16-production-hardening-plan.md](../deployment/16-production-hardening-plan.md): the audit
  behind every rule here.
- [2026-09-09-test-target-moved-to-lightsail.md](../decisions/2026-09-09-test-target-moved-to-lightsail.md)
  and [2026-09-08-local-postgres-is-test-target-only.md](../decisions/2026-09-08-local-postgres-is-test-target-only.md):
  where tests may and may not point.
- [2026-09-09-auth-migrations-shape-and-migrate-scripts.md](../decisions/2026-09-09-auth-migrations-shape-and-migrate-scripts.md):
  why the migrate scripts look the way they do.
- Official docs: [pm2](https://pm2.keymetrics.io/docs/usage/quick-start/),
  [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https),
  [node-pg-migrate](https://salsita.github.io/node-pg-migrate/),
  [Lightsail snapshots](https://docs.aws.amazon.com/lightsail/latest/userguide/understanding-instance-snapshots-in-amazon-lightsail.html).

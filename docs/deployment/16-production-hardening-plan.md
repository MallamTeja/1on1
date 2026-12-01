# Production hardening plan — `1on1` on Lightsail + Vercel

- **Date:** 2026-09-09
- **Scope:** the `1on1` keeper repo (Node/Express + React). **Not `1on1_sb`.**
- **Status:** findings were verified on 2026-09-09. **Updated 2026-12-01:** several
  production items are now done. They were applied by the orchestrator session on the
  box and reported to peer 2; this doc did not re-measure them. §3 has the dated status
  per item. Repo-only fixes marked ✅ are done.
- **Current production (2026-12-01):** Node **26**, PostgreSQL **19** co-located,
  `USER_REPOSITORY=pg` (real persistence; the in-memory store is no longer what
  prod runs), Express 5 (`be6232b`). TLS is accepted but waiting on the domain
  purchase: [17-tls-caddy-runbook.md](17-tls-caddy-runbook.md).
- **Audited by:** read-only AWS CLI, unauthenticated HTTP probes, the public
  GitHub API, and repo source. **No SSH.** See [§0](#0-what-i-could-not-check).

---

## 0. What I could not check, and why it matters

**I never got inside the box.** `ssh` and even the read-only
`aws lightsail get-instance-access-details` were denied by this session's
permission classifier ("Blocked by classifier"), and
`C:\Users\tejam\.ssh\` contains no private key — the Lightsail key exists only
as the GitHub Actions secret `LIGHTSAIL_SSH_KEY`.

Consequently these remain **open**, not answered:

- Is PostgreSQL installed/running on the box? Which version? Does a database or
  role exist?
- Does the 2 GB swapfile exist? What is `free -m` headroom?
- What is in the pm2 process list, and what commit is actually deployed?
- What key names are in `/home/ubuntu/1on1/.env`?
- Is `pm2 startup`'s systemd unit installed?

Everything below is labelled **OBSERVED** (something I measured) or **DEDUCED**
(inference from source). *A deduction is never reported as a measurement.* To
close §0, Teja needs to add a Bash permission rule for
`ssh ubuntu@3.111.117.195` and `aws lightsail get-*`, and place the key.

---

## 1. Verified facts

### Infrastructure — OBSERVED via read-only AWS CLI, `ap-south-1`

| Fact | Value | Command |
|---|---|---|
| Instance | `oneonone-node-prod`, `ubuntu_24_04`, **running** | `get-instance` |
| Bundle | `nano_3_1` — 2 vCPU, **0.5 GB RAM**, 20 GB SSD, $5.00/mo | `get-instance` |
| **Static IP** | **`oneonone-node-static-ip` = `3.111.117.195`, `isAttached: true`** | `get-static-ips` |
| Tags | `Project=oneonone`, `Owner=teja`, `Env=prod`, `Stack=node` | `get-instance` |
| Open ports | **22, 80, 443, 5000 — all `0.0.0.0/0` and `::/0`** | `get-instance-port-states` |
| Snapshots | **none. No auto-snapshot schedule** (`autoSnapshots: []`) | `get-auto-snapshots`, `get-instance-snapshots` |
| Transfer | 512 GB/mo allocated | `get-instance` |

> **The static IP is attached.** This was briefed to me as the single most
> important open risk — the legacy EC2 having lost its address the same way. It
> is **not a risk here**: the address is reserved, so the `vercel.json` rewrite
> and the CI host fallback cannot be orphaned by a stop/start.

### The live service — OBSERVED via HTTP

| Probe | Result |
|---|---|
| `http://3.111.117.195:5000/api/health` | **200** `{"status":"ok","message":"Server is running perfectly!"}` |
| `http://3.111.117.195/` (:80) | **no response** |
| `https://3.111.117.195/` (:443) | **no response** |
| `https://open1on1.vercel.app/` | **200** |
| `https://open1on1.vercel.app/api/health` | **200**, same body, same `ETag` |

Ports 80/443 are open at the firewall but **nothing is listening** — there is no
reverse proxy and no TLS. The identical `ETag` on the direct and proxied
responses, plus origin-generated `X-Powered-By: Express` surfacing through
`Server: Vercel`, proves the rewrite reaches this exact process.

---

## 2. Findings, in priority order

Priority = (severity of worst outcome) × (likelihood) ÷ (cost to fix). Two
findings that were not in the audit brief top the list.

### 🔴 1 — A live production database password is committed in a PUBLIC repo

**OBSERVED.** `scripts/setup-lightsail-server.sh` contained, at lines 58 and 70:

```
CREATE USER oneonone_app WITH ENCRYPTED PASSWORD '<REDACTED — literal password>'
echo "Database: postgresql://oneonone_app:<REDACTED>@localhost:5432/oneonone_prod"
```

*(Redacted 2026-12-01. The literal is still in public commit `ba393d3`; it was
rotated on the box the same day and verified rejected. Rotation, not
redaction, is what neutralised it.)*

- Committed in **`ba393d3`** (`git log -S` confirms).
- The repository is **public** — `https://api.github.com/repos/MallamTeja/1on1`
  returns `"private": false, "visibility": "public"`, and
  `raw.githubusercontent.com/.../setup-lightsail-server.sh` returns **200 with
  no credential**. The script's own documented install line fetches it that way.
- Line 70 additionally printed the live credential to terminal scrollback, shell
  history, and any log capturing the provisioning run.

**Why it is #1:** it is the only finding where the secret is *already* disclosed
to everyone, permanently, with no action required by an attacker. Every other
finding requires someone to be in the right position at the right moment.

**What is NOT the fix:** deleting the line, and rewriting history.
`CLAUDE.md` mandates forward-only history — and a rewrite would not help anyway,
since the value has been publicly fetchable for a day. **Treat the password as
burned and rotate it.**

✅ **Done in this repo:** rewrote the script to generate the password with
`openssl rand`, `ALTER USER` unconditionally on re-run so the script *is* the
rotation tool, write it only into a `chmod 600` `.env`, and never echo it.

⛔ **Awaiting approval (needs box access):**
```bash
# On the box. Rotates the role password and re-syncs .env in one pass.
cd /home/ubuntu/1on1 && git pull origin main
bash scripts/setup-lightsail-server.sh     # idempotent; ALTER USER rotates
pm2 restart 1on1-backend --update-env      # --update-env is REQUIRED, see #6
curl -fsS http://127.0.0.1:5000/api/health
```
**Cost:** ₹0. **If skipped:** anyone who read the public repo can authenticate to
the database the moment it becomes reachable. **Rollback:** re-run the script; it
generates a fresh password and rewrites `DATABASE_URL`. There is no "restore the
old password" step, and there should not be.

> Mitigating, and worth stating so this is not overstated: Postgres is bound to
> localhost and 5432 is **not** open in the firewall, and it is unconfirmed that
> the database exists at all yet (§0). So the credential is likely not currently
> usable remotely. That reduces urgency; it does not change the remedy.

### 🔴 2 — CI has been entirely dead since 2026-09-08 12:44 UTC

**OBSERVED.** The `secrets` context is **not legal in a job-level `if:`**. Both
deploy jobs used it, which is a *workflow parse error* — not a skipped job. The
whole file fails to load, so **no job runs at all, including `test-frontend` and
`test-backend`.**

Proof from the public Actions API — the run name flips from the `name:` field to
the raw file path exactly at the offending commit, GitHub's tell for a file it
could not parse:

| SHA | Run name | Conclusion |
|---|---|---|
| `ba393d3` | `1on1 CI/CD Pipeline` | failure |
| `6a8bd62` | `1on1 CI/CD Pipeline` | failure |
| **`a3350fa`** | **`.github/workflows/ci-cd.yml`** | failure |
| `a7b85b4` (HEAD) | `.github/workflows/ci-cd.yml` | failure |

`a3350fa`'s message is *"fix(ci): update pnpm setup with corepack and **guard
deployment steps**"*. **The guard is what broke it.** Every commit since has
been unverified: the 87-test suite has gated nothing for a day.

✅ **Fixed.** The guard moved to the altitude where the contexts are legal —
job-level `env` may read `secrets`, and step-level `if` may read `env`:

```yaml
if: github.ref == 'refs/heads/main' && github.event_name == 'push'
env:
  HAS_SSH_KEY: ${{ secrets.LIGHTSAIL_SSH_KEY != '' }}
steps:
  - if: env.HAS_SSH_KEY == 'true'
```

⚠️ **Read before pushing:** with the file parseable again, **the next push to
`main` will actually attempt a deploy.** The jobs fail closed, so if deploys
should stay off until the pg data layer lands, leave `LIGHTSAIL_SSH_KEY` unset.
**Cost:** ₹0. **Rollback:** `git revert` the workflow change.

### 🟠 3 — `NODE_ENV` is not `production`: one variable, three failures

**DEDUCED — high confidence, triangulated; I did not read the box's env.**

The chain, each link observed in source:

1. `backend/src/config/env.js:31` — `process.env.NODE_ENV || 'development'`.
   Nothing else defaults it.
2. `backend/src/repositories/userRepository.memory.js:224` throws **at module
   scope** if `NODE_ENV === 'production'`. It is on the boot path: three modules
   import it and `server.js` mounts the routers at load, and ESM imports are
   hoisted, so the throw would fire before `app.listen()`.
3. `env.js:63` — `secretWithDevFallback` throws on a missing `JWT_ACCESS_SECRET`
   **only** when production. A second, independent boot-blocker on the same var.
4. The service answers 200. Neither throw fired. **⇒ `NODE_ENV !== 'production'`.**

CI confirms nothing ever sets it: the deploy step passes no `envs:`, sets no
variable, and `.env` is gitignored so `git pull` cannot deliver one.
`backend/.env.example` even ships `NODE_ENV=development`.

**The three consequences, which are the actual damage:**

| Consequence | Mechanism |
|---|---|
| **Every registered user is wiped on every deploy/restart** | the in-memory `Map` is the live user store |
| **The refresh cookie has no `Secure` flag** | `env.js:126` derives `secure` from `isProduction` |
| **Every restart logs every user out** | `JWT_ACCESS_SECRET` is auto-generated per process |

**Two corrections this finding forces:**

- **There is no bug in `session.js`.** It was assigned to me as a cookie defect
  to fix, with the recommendation that `Secure` be *derived from deployment
  rather than a separate opt-in flag*. **That is already the shipped design** —
  `env.js:126` is `process.env.COOKIE_SECURE ? … : isProduction`. The flag is a
  documented dev-only override. I changed nothing there; the correct fix is
  upstream, in `NODE_ENV`.
- ⛔ **`NODE_ENV=production` is NOT a safe one-line fix — it takes the site
  down.** Both boot-blockers above fire immediately. It is **blocked behind**
  the pg-backed repository and the migrations. Anyone who "just sets it" causes
  an outage. This is the single most important sequencing constraint in this
  document.

**Cost:** ₹0. **If skipped:** the product cannot retain a single user account.

### 🟠 4 — Credentials cross the public internet in cleartext

**OBSERVED.** `frontend/vercel.json:5` proxies `/api/*` to
`http://3.111.117.195:5000`. Plaintext passwords, the 30-day refresh cookie, and
every bearer token cross that hop unencrypted.

The edge sends `Strict-Transport-Security: max-age=63072000; includeSubDomains;
preload`; the origin sends no such header. **The HSTS advertises end-to-end
encryption that stops at Vercel's edge** — which is how this stays invisible.

Full analysis and a recommendation in
**[ADR 2026-09-09-tls-between-vercel-and-lightsail](../decisions/2026-09-09-tls-between-vercel-and-lightsail.md)**
— summary: buy a domain (~₹81/mo), Caddy + Let's Encrypt, then **close 5000**.
Needs Teja's decision. **Cost:** ~₹81/mo. **If skipped:** passive interception
is undetectable and the exposure grows with adoption.

> **Do not conflate #3's cookie flag with #4's transport.** `Secure` governs
> browser behaviour and cannot reach the Vercel→origin hop; TLS on that hop does
> not set `Secure`. **Both are required; neither implies the other.**

### 🟠 5 — The deploy pipeline could not report failure

**OBSERVED.** `appleboy/ssh-action@v1.0.3` dropped `script_stop` and does **not**
default to `set -e`, so every remote command ran independently. The script's last
line ended in `|| pm2 start …`, which almost always exits 0 — and the step's
status is the last command's. **The deploy job went green even when `git pull`,
`pnpm install` and `migrate:up` had all failed.** There was no healthcheck, no
rollback, and no `pm2 save`.

✅ **Fixed:** added `set -e` + `set -o pipefail`, `--update-env` (see #6), a
`curl -fsS --retry 5 …/api/health` verification, and `pm2 save`.
**Cost:** ₹0. **Rollback:** revert the workflow change.

### 🟠 6 — `pm2 restart` without `--update-env` silently discards env fixes

**OBSERVED.** `pm2 restart` **reuses the environment captured at the original
`pm2 start`**. So the natural remedy for #3 — edit `/home/ubuntu/1on1/.env`,
redeploy — would have appeared to work and changed nothing.

This is the trap that makes #3 hard to fix by hand, and it is why the two are
listed separately. ✅ **Fixed** in CI. Note the first restart after this lands
still carries the old env; the *second* picks it up.

### 🟡 7 — No reboot survival: pm2 will not come back

**OBSERVED (from the provisioning script, not the box).**
`scripts/setup-lightsail-server.sh` never ran `pm2 startup` or `pm2 save`. Without
the systemd unit *and* a saved dump, a reboot leaves the box running with nothing
listening, and `open1on1.vercel.app/api/*` 502s until someone SSHes in.

✅ `pm2 save` added to CI; `pm2 startup` added to the script.
⛔ **Awaiting approval:** `pm2 startup` must be run once on the box.
```bash
sudo env PATH=$PATH:/usr/bin pm2 startup systemd -u ubuntu --hp /home/ubuntu
pm2 save
systemctl is-enabled pm2-ubuntu   # expect: enabled
```
**Cost:** ₹0. **Rollback:** `pm2 unstartup systemd`. **If skipped:** an
unattended reboot is an outage of unbounded length.

### 🟡 8 — Zero backups, and Postgres is about to hold real users

**OBSERVED.** No snapshots, no schedule. Once the pg layer lands, the only copy
of all user data is one 20 GB disk with no history.

⛔ **Awaiting approval:**
```bash
aws lightsail enable-add-on --region ap-south-1 \
  --resource-name oneonone-node-prod \
  --add-on-request addOnType=AutoSnapshot,autoSnapshotAddOnRequest={snapshotTimeOfDay=20:30}
```
(20:30 UTC ≈ 02:00 IST.) **Cost: ~$0.10/GB-month of *used* disk — this is the
one item with a standing charge.** Realistically ~$0.20–0.50/mo (₹18–45) at
current usage; it grows with the disk. Well inside ₹800. **Rollback:**
`disable-add-on`. **If skipped:** one bad migration or one disk failure is
total, unrecoverable data loss.

### 🟡 9 — 512 MB RAM with Node + Postgres + (soon) a web server

**Partly DEDUCED.** `nano_3_1` has 0.5 GB. The provisioning script creates a 2 GB
swapfile — but **whether it ever ran is unverified (§0)**, and Lightsail ships
none by default. Meanwhile CI runs `pnpm install --frozen-lockfile` with no
`--prod`, installing the **full dev tree** (including `node-pg-migrate`) on that
box — a plausible OOM.

**Before Postgres goes on:** confirm swap exists (`swapon --show`), and set
`shared_buffers` to ~64 MB rather than the 128 MB default. **Cost:** ₹0.

### 🟡 10 — Port 5000 and port 22 are open to the entire internet

**OBSERVED.** 5000 must stay open only until a reverse proxy exists (#4); it
should close immediately after. 22 open to `0.0.0.0/0` is defensible given
`fail2ban` is installed by the script, and Lightsail has no cheaper alternative
— but it is worth restricting to a known IP range if Teja has one.

**"Restrict 5000 to Vercel only" is not achievable** — Vercel has no stable
egress IPs outside Enterprise. That impossibility is precisely why #4 (TLS) plus
a shared-secret header is the right shape of answer.

### 🟢 11 — Naming: the tag does not disambiguate the two repos

**OBSERVED.** Tags are `Project=oneonone`. The legacy EC2 is tagged
`oneonone-server`. Per `CLAUDE.md`'s naming rule, **`oneonone` names the
product, not the repo, so it means two things** — the exact collision that keeps
biting this account. `Stack=node` and `Env=prod` do carry the distinction, which
is why this is 🟢 and not higher.

⛔ **Proposed:** `Project=1on1` on `oneonone-node-prod`, `Project=1on1_sb` on the
legacy EC2. Tags are mutable in place (unlike most AWS names), so this is a real
option, not a rename that cannot be done. **Cost:** ₹0.

### 🟢 12 — Node major drifts across three places, pinned in none

**OBSERVED.** CI frontend `node-version: 22`; CI backend `24`; the provisioning
script installed **22**, so production ran a different major than the backend was
tested on. **No `engines` field in any of the three `package.json` files.**

✅ Script now installs **26** (was 24 on 2026-09-09; bumped 2026-12-01 with the
box upgrade to Node 26). ⛔ Adding `engines` touches
`backend/package.json`, owned by another worker this round — **not done, handed
off.**

---

## 3. Prioritised sequence

| # | Action | Cost | Blocks | Status |
|---|---|---|---|---|
| 1 | Rotate the leaked DB password | ₹0 | — | ✅ done 2026-12-01: rotated on the box, old password verified rejected |
| 2 | CI parse fix (restores all testing) | ₹0 | everything | ✅ done |
| 3 | Deploy fails-closed + healthcheck | ₹0 | — | ✅ done |
| 4 | Confirm swap; check `free -m` | ₹0 | Postgres | ⛔ needs box access |
| 5 | Answer §0: is Postgres installed? | ₹0 | pg parcels | ✅ answered: yes, PostgreSQL **19**, co-located (2026-12-01) |
| 6 | `pm2 startup` once on the box | ₹0 | — | ⛔ needs approval |
| 7 | Auto-snapshots | ~₹18–45/mo | — | 🟡 manual snapshots taken 2026-12-01; the **automatic schedule** is still not enabled |
| 8 | pg repository + migrations land | ₹0 | item 9 | ✅ done: prod runs `USER_REPOSITORY=pg` on PG 19 (2026-12-01) |
| 9 | **Then** `NODE_ENV=production` | ₹0 | fixes 3 defects | ⚪ unblocked (8 is done); not re-verified here, check the box's `.env` |
| 10 | Domain + Caddy + LE; **close 5000** | ~₹81/mo | — | 🟡 decided 2026-12-01 (option 1); waiting on the domain; [runbook 17](17-tls-caddy-runbook.md) prepared |
| 11 | Shared-secret header (after TLS) | ₹0 | needs 10 | ⛔ |
| 12 | Retag `Project=1on1` | ₹0 | — | ⛔ needs approval |

Also done 2026-12-01 (not numbered above): box upgraded to **Node 26**, and
Express 5 / React 19 landed in `be6232b`.

**Note the ordering trap:** item 9 looks like the cheapest, highest-value fix on
the list and is the one most likely to be attempted first. **It must come after
item 8 or it is an outage.**

---

## 4. Repo changes made in this pass

| File | Change |
|---|---|
| `backend/src/server.js` | Header rewritten. Removed the false "ONLY backend file with logic"/"single health-check route" claims (17 modules; two routers mounted); replaced the stale "DB engine is an open decision" paragraph; documented the `NODE_ENV` coupling and that setting it is not safe yet. |
| `.github/workflows/ci-cd.yml` | Parse error fixed (#2); `set -e`/`pipefail`, `--update-env`, healthcheck, `pm2 save` (#5, #6); dropped the unenforced "(109 tests)" claim. |
| `scripts/setup-lightsail-server.sh` | Password generated not hardcoded, and rotating on re-run (#1); truthful header (it claimed a clone and a pm2 launch it never performed); Node 24 (#12); `pm2 startup`/`pm2 save` (#7); writes a 0600 `.env`; stopped echoing the credential. |
| `docs/decisions/2026-09-09-tls-…md` | New ADR, status *proposed*. |

**Not touched, deliberately:** `backend/src/lib/session.js` (no defect — see #3),
`backend/src/repositories/**`, `backend/migrations/**`, `backend/package.json`,
`frontend/**`. Nothing staged, committed, or pushed. **No AWS or Vercel resource
was created, modified, started or stopped.**

## 5. Two costs of the "test against the box" decision

Recorded because they are easy to discover the hard way:

1. **A red test may now mean "the SSH tunnel dropped", not "the code is
   broken."** The suite gains a dependency on the network and on SSH. Someone
   will debug the wrong layer at 2am unless this is written down.
2. **The box takes query load, not process load** — `tests/helpers/serverProcess.js`
   spawns the Node server locally, so only SQL crosses the tunnel. That is the
   mitigating factor, and it is worth confirming with `free -m` during a run.
   **Never open 5432 in the firewall**; an internet-exposed Postgres would be a
   worse exposure than #4.

## Related

- [ADR — TLS between Vercel and Lightsail](../decisions/2026-09-09-tls-between-vercel-and-lightsail.md)
- [ADR — hosting settled: Lightsail + Vercel](../decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md)
- [10-aws-inventory-2026-09-06.md](10-aws-inventory-2026-09-06.md) — the prior
  inventory. **Its "1on1 has no AWS footprint" claim is now stale**: this
  instance was created 2026-09-08.

# Test target moved from local PostgreSQL to the Lightsail box

- **Status:** accepted
- **Date:** 2026-09-09
- **Decided by:** Teja, ~22:00 IST, after two parcels independently hit the same
  credential wall
- **Supersedes:** [2026-09-08-local-postgres-is-test-target-only.md](2026-09-08-local-postgres-is-test-target-only.md)

## Context

The 2026-09-08 ADR made local PostgreSQL 18.6 the target for `pnpm test:pg` and
for verifying migrations before they run anywhere real. Its reasoning was sound
and is not being retracted: the cloud database did not exist, and running a
laptop's test suite against a shared cloud database is slow and dirties it.

That ADR also **predicted its own blocker** — it recorded that creating the
databases and role would be "a **human step**: the local superuser password is
not available to agent sessions", and it planned to hand Teja a ready-to-run SQL
file. The prediction held. On 2026-09-09 two parcels working in parallel — the
migrations parcel and the pg-repository parcel — independently confirmed there
is **no local credential reachable by an agent session at all**:

- no repo-root `.env` and no `backend/.env`
- no `pgpass.conf` under `%APPDATA%\postgresql\`
- no `PG*` or `DATABASE_URL` environment variables
- `psql -w` to `localhost:5432` → `fe_sendauth: no password supplied`

So the local route was blocked on Teja personally performing a manual step, for
every agent session, indefinitely. Meanwhile the Lightsail box
(`3.111.117.195`, Ubuntu 24.04) already runs PostgreSQL co-located with the
backend, and a peer parcel already has SSH access to it and can therefore
`sudo -u postgres` without anyone typing a password into a chat window.

## Decision

**The test target is a separate test database on the Lightsail box, reached
through an SSH tunnel.** Local PostgreSQL 18.6 is not used by `1on1` at all, and
**no database is to be created on it.**

- **SSH tunnel, not an exposed port.** `ssh -L 5432:localhost:5432 …`. Postgres
  on the box stays bound to `localhost` and **5432 is not opened to the
  internet.** The tunnel gives the connection SSH's authentication and transport
  encryption without adding a publicly reachable database port — the thing an
  internet-facing 5432 would be.
- **A separate test database and a least-privilege role**, not production's
  database and not a superuser. The provisioning parcel owns the final name on
  the box; consumers must not assume it.
- **The connection string lands in the gitignored repo-root `.env` under
  `TEST_DATABASE_URL`** — deliberately *not* `DATABASE_URL`, so a local run
  cannot silently point application code at the box.
- **The password is never transmitted between sessions**, never echoed, and
  never written to a file that is not gitignored.
- `backend/package.json`'s `migrate:test` already reads `-d TEST_DATABASE_URL`
  and hardcodes no database name, so nothing in the repo needs to change when
  the name is settled.

The databases the superseded ADR named — `oneonone_node_dev`,
`oneonone_node_test`, role `oneonone_node_app` — were never created and now
never will be. They should not be referenced as though they exist.

## Alternatives considered

- **Keep the local plan and ask Teja for the superuser password.** Rejected.
  It makes a human the critical path for every session, and it moves a
  credential into agent context for no benefit the box route does not already
  provide.
- **Open port 5432 on the Lightsail box's firewall.** Rejected: it exposes a
  database to the internet to save typing an SSH flag. Postgres stays on
  localhost.
- **Test against the production database.** Rejected: test runs truncate and
  re-seed. That is what "a *separate* test database" is protecting against.
- **Docker Postgres locally.** Rejected on the same grounds as 2026-09-08 —
  Docker Desktop is not known to be installed — and now additionally redundant,
  since testing against the real production engine is strictly better evidence
  than testing against a look-alike.

## Consequences

- **The blocker is resolved without Teja doing anything manual**, which is the
  main reason this is the right call.
- **Version skew disappears as a risk category.** The superseded ADR had to
  manage local 18.6 versus a planned cloud 17.11, and warned that 18-only SQL
  (`uuidv7()`) would pass locally and fail in the cloud. Testing against the
  production engine removes that failure mode entirely.
- **Tests now require a tunnel to be up.** `testDatabase.js` already gates the
  whole suite on `TEST_DATABASE_URL` and skips visibly when it is absent, so a
  missing tunnel degrades to skipped tests rather than confusing failures.
- The test suite is no longer runnable fully offline. Accepted — the in-memory
  repository still covers the same assertions without a database.
- Local PostgreSQL 18.6 keeps running on this machine and keeps hosting
  `oneonone_dev`, which belongs to the **legacy `1on1_sb`**. Nothing in `1on1`
  touches it. `CLAUDE.md`'s existing note that local Postgres exists and is not
  the plan is now true in a stronger sense.

## A note on the superseded ADR's evidence

Not part of this decision, but recorded so it is not relied on later. The
2026-09-08 ADR cites a read-only recon for "HBA `scram-sha-256` on all rules;
`ssl = off`". That claim **could not be reproduced on 2026-09-09**: the data
directory `C:\Program Files\PostgreSQL\18\data` is ACL-locked to
`NT AUTHORITY\NetworkService` and neither `pg_hba.conf` nor `postgresql.conf` is
readable without an elevated shell. What *is* independently confirmable is
weaker — the loopback rule is not `trust`, since a passwordless connection is
refused with `fe_sendauth: no password supplied`, which does not distinguish
`scram-sha-256` from `md5`. The `ssl = off` claim is unverified.

An ADR citing evidence nobody can re-verify is a rumour with a date on it. The
decision it supported was still correct; the evidence line should be read as
unconfirmed.

## Evidence

- Absence of local credentials confirmed independently by two parcels,
  2026-09-09.
- `psql -U postgres -h localhost -p 5432 -w` → `fe_sendauth: no password
  supplied` (exit 2).
- Local server confirmed running and reachable: service `postgresql-x64-18`
  `Running`, listener on `0.0.0.0:5432` and `[::]:5432`.
- Data directory ACL lock: `Get-ChildItem` and `Get-Acl` on
  `C:\Program Files\PostgreSQL\18\data` both denied to the interactive user.

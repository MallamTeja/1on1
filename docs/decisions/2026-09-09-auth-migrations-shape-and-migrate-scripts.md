# Auth migrations: file shape, sequencing, and the `migrate:*` script set

- **Status:** accepted for the identity parcel; **unverified against a live
  database** — see Consequences
- **Date:** 2026-09-09
- **Decided by:** the migrations parcel, coordinating with the pg-repository
  parcel over `docs/architecture/01-data-model.md` as the shared contract

## Context

`backend/migrations/` held only a `.gitkeep`, so the `pnpm --filter
1on1-backend run migrate:up` step that CI runs on every deploy
(`.github/workflows/ci-cd.yml:95`) was a no-op. The data model is designed in
`docs/architecture/01-data-model.md` and did not need re-deciding — this was an
implementation parcel, scoped to identity so the repository layer could be
unblocked without a fifteen-table review.

Two workers were writing against one document at the same time: this parcel
writing the schema, and another writing the SQL-backed `userRepository.js`
against the same names. That only works if the document stays authoritative,
which is why every deviation below is written back into it.

## Decision

**Two migrations, not one.** `0001_extensions.js` creates `btree_gist`,
`pg_trgm` and `unaccent`; `0002_identity.js` creates `app_user` and
`refresh_token`. An extension is database-scoped, so folding `btree_gist` into
the booking migration that will need it would mean rolling *that* migration back
drops the extension out from under the availability constraints in another one.
Each `down` must reverse exactly what its `up` created.

**`btree_gist` lands now, months before bookings.** It is the prerequisite for
the booking-overlap `EXCLUDE` constraints, and it is far cheaper to land in the
first migration than to discover missing in staging.

**Zero-padded sequence filenames**, not `node-pg-migrate`'s default timestamps.
Timestamps prevent collisions between developers on separate branches; this
schema has one writer and is ported section by section from the data-model doc,
so an order that maps onto the doc's is worth more than collision-proofing.

**One `pgm.sql()` template literal per file**, the existing house convention, so
each migration diffs line-for-line against the doc rather than against
`node-pg-migrate`'s JS builder API — where a mistyped helper argument changes
the DDL invisibly.

**No `CREATE INDEX CONCURRENTLY` anywhere yet.** `node-pg-migrate` wraps each
migration in a transaction and `CONCURRENTLY` is illegal inside one. On empty
tables a plain `CREATE INDEX` is correct. The first migration that indexes a
*populated* table must set `export const config = { transaction: false }`; this
is commented in `0002` so the next author finds it before staging does.

**Three deviations from the data-model doc**, each also written into the doc
(§13.1) rather than left as silent drift:

1. `app_user.verification_status VARCHAR(16) NOT NULL DEFAULT 'UNVERIFIED'` plus
   `ck_app_user_verification`. Required by `toUserResponse()`,
   `frontend/src/lib/types.ts`, and the exact-key-set assertion at
   `backend/tests/auth.test.js:69`. Not an invention: `1on1_sb` carried the
   identical column and CHECK (`V1__init.sql:42`, `:58-59`) and the port dropped
   it silently. Kept orthogonal to `account_status` — moderation state and
   email-proof state are different axes.
2. `ix_refresh_token_family (family_id) WHERE revoked_at IS NULL`. §5 specifies
   family-wide revocation twice ("log out everywhere", and reuse detection) but
   §9 indexed no such column, so the response to a stolen token would seq-scan.
3. `ix_refresh_token_replaced_by (replaced_by_id) WHERE replaced_by_id IS NOT
   NULL`. §9's own principle is "every FK child column indexed" and this
   self-reference was missed against it. The expiry sweep deletes ancestor rows,
   and each delete must find referencing rows to apply `ON DELETE SET NULL`.

**`token_hash` stays `CHAR(64)`** as the doc specifies. It is always exactly 64
hex chars, so the blank-padded `bpchar` comparison semantics are harmless, and
changing it would be drift without a correctness gain. Callers should bind the
parameter as `$1::char(64)` so the planner sees a `bpchar` operand and uses
`uq_refresh_token_hash`.

**The `migrate:*` script set is reworked** in `backend/package.json`:

| Script | Change |
|---|---|
| `migrate`, `migrate:up`, `migrate:down` | now load the repo-root `.env` |
| `migrate:test`, `migrate:test:down` | **new** — same migrations, `-d TEST_DATABASE_URL` |
| `test:pg` | was byte-identical to `test`; now loads the repo-root `.env` |

Env loading is `node --env-file-if-exists=../.env <runner>` rather than
`node-pg-migrate`'s `--envPath`. Two reasons: `--env-file-if-exists` is a no-op
when the file is absent, so it cannot break the CI deploy where `DATABASE_URL`
comes from the real environment; and Node's `--env-file` **does not override
already-set variables** (verified 2026-09-09), so a stale local `.env` can never
hijack a CI value. `--envPath` would have depended on `node-pg-migrate`'s
internal `dotenv` + `dotenv-expand` behaviour on a missing file, which is not
contractual.

`migrate:test` exists because `backend/tests/helpers/testDatabase.js:67` already
tells the user to run it; the error message was a dead end pointing at a script
that did not exist.

## Alternatives considered

- **One migration for extensions + identity.** Rejected: couples a
  database-scoped object's lifetime to one table's rollback.
- **`node-pg-migrate`'s JS builder API** (`pgm.createTable`, `pgm.createIndex`).
  Rejected: the doc is the review artefact, and a builder call cannot be
  diffed against SQL by eye. The builder's one real advantage — generated
  `down` — is worth less than reviewability, and `down` here is two `DROP
  TABLE`s.
- **`citext` for the email column** instead of a `LOWER(email)` expression
  index. Rejected: the doc already settled on the expression index, it needs no
  extra type, and `citext` has its own collation surprises. `citext` is
  installed and trusted on the local server if this is ever revisited.
- **`VARCHAR(64)` for `token_hash`.** Rejected as drift without benefit; see
  above.
- **Fixing the §13.3 gaps in this parcel.** Rejected: they are all in §6–§8,
  outside identity, and bundling them would make the diff unreviewable. They are
  recorded in the doc instead so they are not lost.

## Consequences

- **The migrations have NOT been run.** No `migrate:up`, no `\d+`, no
  case-insensitive-email rejection proof.
- **[SUPERSEDED 2026-09-09, later the same day] The test target is no longer
  local PostgreSQL.** Teja ruled that local Postgres is skipped entirely and
  testing happens against the Lightsail box (`3.111.117.195`) over an SSH
  tunnel, with a separate test database and a least-privilege role — Postgres
  stays bound to localhost there and **5432 is not exposed to the internet**.
  This supersedes
  [2026-09-08-local-postgres-is-test-target-only.md](2026-09-08-local-postgres-is-test-target-only.md)
  and the bootstrap SQL that used to appear in this section (removed below).
  The trigger was that no local credential exists anywhere on this machine —
  no repo-root `.env`, no `pgpass.conf`, no `PG*` variables — confirmed
  independently by two parcels, so `oneonone_node_dev` / `oneonone_node_test` /
  `oneonone_node_app` were never created and now never will be. **Do not create
  a database on the local Windows PostgreSQL 18.**
- What *is* verified: both files parse as ESM under `node-pg-migrate`'s jiti
  loader and render 21 SQL statements on `up`. That is syntax, not semantics —
  it does not prove the SQL is valid PostgreSQL.
- All three extensions are **trusted** in PostgreSQL 13+ (confirmed by reading
  the 18.6 `.control` files on 2026-09-09), so `CREATE EXTENSION` needs only a
  database owner, not a superuser. The bootstrap below therefore has to be run
  as superuser only for `CREATE ROLE` / `CREATE DATABASE`.
- Version skew stops being a concern under the new plan: the test target is now
  the same PostgreSQL that runs in production, so "passes locally, fails in the
  cloud" is no longer possible for SQL-syntax reasons. The schema still uses no
  18-only SQL — in particular not the native `uuidv7()`, because ids come from
  `backend/src/db/uuidv7.js`.
- `migrate:test` reads its connection string from the `TEST_DATABASE_URL`
  environment variable (`-d TEST_DATABASE_URL`) and **hardcodes no database
  name**, which is what lets the test target move from a local database to one
  on the Lightsail box without touching `package.json`.
- The bootstrap SQL that used to appear here has been removed rather than
  amended. It would have created local databases that must now never be created,
  and a superseded instruction left in place is one somebody eventually follows.
  See [2026-09-09-test-target-moved-to-lightsail.md](2026-09-09-test-target-moved-to-lightsail.md).

## Evidence

- `backend/migrations/0001_extensions.js`, `backend/migrations/0002_identity.js`,
  `backend/package.json` (scripts only).
- Doc amendments: `docs/architecture/01-data-model.md` header, §3, §5, §9, §11,
  §12, and the new §13.
- Donor line references in §13.3 spot-verified against
  `1on1_sb/.../V1__init.sql` on 2026-09-09: `:30`, `:42`, `:58-59`, `:416`,
  `:433-434`, `:464-465`, `:527`, `:651`, `:788`, `:795` — all exact.
- Extension `.control` files under `C:\Program Files\PostgreSQL\18\share\extension\`:
  `btree_gist` 1.8, `pg_trgm` 1.6, `unaccent` 1.1, `citext` 1.8, all
  `trusted = true`.
- Node `--env-file` non-override behaviour tested directly on Node v24.14.0.
- **Correction to the 2026-09-08 ADR's evidence line.** It cites a read-only
  recon for "HBA `scram-sha-256` on all rules; `ssl = off`". The data directory
  `C:\Program Files\PostgreSQL\18\data` is ACL-locked to `NT AUTHORITY\NetworkService`
  and unreadable without elevation, so that claim could not be reproduced on
  2026-09-09. What *is* independently confirmed is weaker: the loopback rule is
  not `trust` (a passwordless `psql` connection is refused with
  `fe_sendauth: no password supplied`), which does not distinguish `scram-sha-256`
  from `md5`. Treat the `ssl = off` claim as unverified until someone reads
  `postgresql.conf` from an elevated shell.

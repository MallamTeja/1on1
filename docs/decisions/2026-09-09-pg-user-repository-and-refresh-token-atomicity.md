# The PostgreSQL user repository, and why one `UPDATE` — not a CTE — closes the replay hole

- **Status:** accepted
- **Date:** 2026-09-09
- **Decided by:** session `1on1-3f` (pg data-layer parcel), reviewed against the
  brief from the orchestrator, who accepted the correction in §3
- **Affects:** `backend/src/repositories/**`, `backend/tests/**`
- **Depends on:** the migrations from `1on1-48`; the Lightsail test database and
  SSH tunnel from `1on1-2c`

## Context

`1on1`'s backend has been live on Lightsail since 2026-09-08 and persists every
user and session to `new Map()`. Every restart forgets every account. The
repository seam built while the database decision was open
(`backend/src/repositories/userRepository.js`) was designed for exactly this
moment: swap the implementation, change nothing else.

That worked. `routes/auth.js`, `routes/googleAuth.js` and `lib/session.js`
changed **zero lines**.

## Decision

### 1. Three files where there was one

| File | Role |
|---|---|
| `userRepository.js` | Selector. Picks an implementation and re-exports the eight-function interface. |
| `userRepository.pg.js` | Real PostgreSQL. What production loads. |
| `userRepository.memory.js` | The former contents, kept as a **test double**. |

The double survives rather than being deleted because it is what keeps
`pnpm test` green on a fresh clone with nothing installed but Node — the first
command a reviewer runs and the one CI runs. Deleting it would have made all
109 existing tests require a running, migrated PostgreSQL.

Selection is by `USER_REPOSITORY=pg|memory`. **Unset defaults to `pg` when
`NODE_ENV=production` and `memory` otherwise.**

The rejected alternative was "use `pg` if `DATABASE_URL` is set". It sounds more
helpful and is a trap: `DATABASE_URL` is inherited from the shell and is also
filled in from the repo-root `.env` by `loadEnv.js`, so the moment any developer
configured a database for anything, every test run on that machine would
silently change stores and behave differently from CI. An environment name is a
statement of intent; a connection string is not.

The selector uses **top-level `await import()`**, and this must not be
"tidied" into lazy loading. The double throws at module scope under
`NODE_ENV=production`, and that throw is only useful while the module graph is
still evaluating — it fails the whole graph before `app.listen()`. Lazy loading
would let the server boot and die on the first person who tried to sign in.

### 2. Every state transition is one statement

The in-memory store was atomic **by accident**: Node is single-threaded and
there is no `await` between its `Map.get` and its `Map.delete`. Nothing in that
code asserts atomicity; it simply could not fail to be atomic. Put a socket in
the middle and every one of those accidents becomes a real race — and under pm2
on the Lightsail box there are already several processes sharing one database,
so it is ordinary traffic rather than bad luck.

So: no `SELECT`-then-`UPDATE`, no "check it is free then take it", no
application-side uniqueness check before an `INSERT`. The precondition goes in
the `WHERE` clause and the returned row count *is* the answer to "did I win?".

`createUser` follows the same rule: it attempts the `INSERT` and lets the unique
index referee, because the database is the only participant that can answer "is
this name free?" atomically — answering and taking are the same operation there.
`translatePgError` splits the two violations by constraint **name**, not message
text, so it survives a Postgres upgrade or a non-English locale:

- `uq_app_user_email_lower` → `HttpError 409` → terminal, the user has an account.
- `uq_app_user_username` → `null` → retryable, *we* guessed a taken name.

## 3. The correction: fusing the CTE is not what makes rotation safe

The brief specified rotation as a conditional `UPDATE` **fused with the
successor `INSERT` in one CTE**, on the grounds that anything less reopens the
replay hole. That reasoning is wrong, the orchestrator accepted the correction,
and it is written down here because it is the kind of thing that gets muddled
later.

**A single conditional `UPDATE` closes the replay hole on its own:**

```sql
UPDATE refresh_token
   SET revoked_at = now()
 WHERE token_hash = $1::char(64)
   AND revoked_at IS NULL
   AND expires_at > now()
RETURNING user_id;
```

Under READ COMMITTED, two concurrent executions resolve deterministically: T1
locks the row and sets `revoked_at`; T2 **blocks** on that lock rather than
skipping the row; T1 commits; T2 wakes and re-evaluates the `WHERE` clause
against the new row version (EvalPlanQual), where `revoked_at IS NULL` is now
false, so it matches nothing. One row and zero rows. No transaction wrapper, no
retry, no CTE.

Two invariants this rests on, both easy to destroy by accident:

- **`AND revoked_at IS NULL` is the mutex, not decoration.** EvalPlanQual re-runs
  *the qual you wrote*. Drop that clause and T2's re-check finds `token_hash`
  still matching, so T2's update applies on top of T1's and both callers get a
  row. Both win, single-use is silently gone, nothing reports it. **The
  predicate must reference the column the statement mutates.**
- **READ COMMITTED is load-bearing.** EvalPlanQual is a READ COMMITTED
  behaviour. At REPEATABLE READ or SERIALIZABLE the loser aborts with SQLSTATE
  `40001` instead of matching zero rows — still exactly one winner, so still
  *secure*, but the loser surfaces as a 500 where the frontend expects a 401.
  `pool.js` sets no isolation level, so this holds today. Anyone wrapping these
  calls in `withTransaction()` at a raised isolation level would convert every
  lost race into a server error.

### What fusing actually buys

Not security. Three other things, one of which matters a lot:

1. **Family continuity — the real prize.** The successor inherits the consumed
   token's `family_id`, so a login lineage survives rotation.
2. **Availability.** With two statements there is a window where the old token
   is revoked and the successor has not been written. A crash there signs the
   user out for no reason they can see. Fused, both happen or neither does.
3. **Forensics.** `replaced_by_id` chains the rotation.

`rotateRefreshToken(oldHash, newHash, expiresAt)` implements it and is tested
directly, but **no route reaches it yet** — see §4.

```sql
WITH spent AS (
  UPDATE refresh_token
     SET revoked_at     = now(),
         replaced_by_id = $2
   WHERE token_hash = $1::char(64)
     AND revoked_at IS NULL
     AND expires_at > now()
  RETURNING user_id, family_id
)
INSERT INTO refresh_token (id, user_id, token_hash, family_id, expires_at)
SELECT $2, spent.user_id, $3::char(64), spent.family_id, $4
  FROM spent
RETURNING user_id;
```

The `INSERT` reads `FROM spent`, so a loser of the race has no row to insert
from and mints nothing. All-or-nothing falls out of the data flow.

**Do not refactor this into a third `linked AS (UPDATE ...)` arm.** PostgreSQL
does not support updating the same row twice in one statement: only one
modification takes effect, which one is not predictable, and `replaced_by_id`
would silently stay `NULL` with no error. Setting it inside the *same* `UPDATE`,
using an id generated by `uuidv7()` beforehand, is what makes it work.

## 4. Known gap: family-based reuse detection is unreachable, not merely unbuilt

`saveRefreshToken(userId, tokenHash, expiresAt)` has no parameter for a
predecessor, and `lib/session.js:90` calls it with no knowledge of what it
replaced. So **every saved token starts its own family, of one.**

The consequence is worth stating precisely, because "the columns exist" reads
like the feature exists: revoking "the whole family" of a replayed token would
revoke exactly the one row already known to be revoked, while the thief's
successor sits in its own untouched family with 30 days to live. That is why
**no reuse-detection branch was implemented** — a reuse CTE over a family of one
is theatre, and shipping it would leave a reader believing a protection exists.

Nothing is broken today: `revokeRefreshTokensForUser` revokes all of a user's
tokens, so logout and "sign out everywhere" are correct without families.

**The `family_id` and `replaced_by_id` columns must stay in the migration.** A
column the design needs and the wiring has not reached is correct; a column
deleted for looking unused is how a security feature gets quietly lost.

`user_agent` and `ip_address` are unpopulated for the same reason — the
three-argument signature carries no request context.

### The wiring patch this needs

`lib/session.js` is owned by another workstream, so this is a proposal, not an
applied change. It is three edits, and the third is the one people forget:

**`backend/src/routes/auth.js:145`** — mint the successor before consuming:

```js
// before
const record = await users.consumeRefreshToken(hashRefreshToken(presented));

// after
const successor = mintRefreshToken();
const record = await users.rotateRefreshToken(
  hashRefreshToken(presented),
  hashRefreshToken(successor),
  refreshTokenExpiryDate().toISOString()
);
```

**`backend/src/lib/session.js:86-96`** — `issueSession(res, user, { presetToken })`
must **skip** the `saveRefreshToken` call when `presetToken` is supplied (the row
already exists) and set the cookie from `presetToken`.

**`backend/src/repositories/userRepository.memory.js`** — the double needs a
matching `rotateRefreshToken`, or the two implementations diverge and the
in-memory suite stops testing the real code path.

**The cost, stated honestly:** `issueSession` currently has one shape for all
four callers, and `session.js:1-12` argues that symmetry is the point of the
file. Fusing breaks it — refresh becomes the one caller that does not save its
own token. That is a genuine architectural regression and should be weighed
against the `family_id` benefit, not waved through.

## 5. Testing: a `Promise.all` of two requests proves nothing

The obvious concurrency test fires two refreshes and asserts one 200 and one
401. Against a deliberately broken two-statement implementation **it usually
passes** — both `SELECT`s must land before either `UPDATE` commits, a window
microseconds wide. You would hit it occasionally, as an intermittent CI failure
nobody can reproduce. A green run would prove nothing while looking like proof.

`tests/refreshRotation.test.js` therefore **constructs** the interleaving:

1. The test takes a row lock on the exact token row in its own transaction.
2. It fires both refreshes without awaiting.
3. It polls `pg_stat_activity` until both server backends are visibly parked on
   that lock. **This is the step that makes it deterministic** rather than a
   sleep with a hopeful comment.
4. It commits, releasing both onto the same tuple at once.

Why that discriminates:

- **One conditional `UPDATE`** — both blocked *on the UPDATE*. On release one
  commits, the other EvalPlanQual-fails. `[200, 401]`, every time.
- **`SELECT` then `UPDATE`** — a plain non-locking `SELECT` does **not** block on
  a `FOR UPDATE` row lock. Both sail through and see a live token, then both
  park on their `UPDATE`, which has no `revoked_at` predicate left to re-check.
  `[200, 200]`, every time.

Assertions are sorted-pair equality (`[200, 401]`), not `includes(200)` — which
would pass on `[200, 200]`, the exact failure under test — plus a direct row
count, because an implementation can return a plausible `[200, 401]` while
having written two rows.

The deliberate-break procedure is written into the bottom of the test file so
the next person can re-run it. **A test never seen to fail is a decoration.**

## Consequences

- Production must set `DATABASE_URL`. `pool.js` reads it lazily, so a missing
  URL surfaces on the first sign-in, not at boot. That is a deliberate trade
  (health checks stay green) and a sharp edge worth knowing.
- The Postgres suites are gated on `TEST_DATABASE_URL` and skip visibly without
  it, so `pnpm test` still runs on a bare clone.
- `uniqueEmail()` in `tests/helpers/serverProcess.js` was reseeded from
  `process.pid` to 32 bits of per-process randomness. Against a store that
  *persists*, a recycled pid reproduced the entire email set and a dozen tests
  failed with 409 where they expected 201.
- Every `UPDATE` path must set `updated_at` explicitly — the column's
  `DEFAULT now()` fires on `INSERT` only and there is no `moddatetime` trigger
  (data-model §12 open question 4).
- **Correction to the record:** the brief and several docs say "87 tests across
  9 suites". `HEAD` actually runs **109**; the 87 figure predates `db.test.js`.
  It is now 111, and 130 once `TEST_DATABASE_URL` is set.

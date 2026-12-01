/**
 * =============================================================================
 * backend/src/repositories/userRepository.pg.js — the REAL store, on PostgreSQL
 * =============================================================================
 *
 * WHAT THIS IS
 *   The production implementation of the interface documented in
 *   ./userRepository.memory.js. It exports exactly the same eight functions
 *   with exactly the same signatures and the same return shapes, which is why
 *   swapping it in changed ZERO lines in routes/auth.js, routes/googleAuth.js
 *   and lib/session.js. That payoff is the entire reason the repository seam
 *   was built before the database was chosen.
 *
 * THE ONE RULE THAT SHAPES EVERY QUERY BELOW
 *   The in-memory double is atomic BY ACCIDENT. Node is single-threaded and
 *   there is no `await` between its `Map.get` and its `Map.delete`, so no two
 *   requests can ever interleave inside `consumeRefreshToken`. Nothing in that
 *   code says "this must be atomic" — it simply cannot fail to be.
 *
 *   Every one of those accidents becomes a real race the moment the store is a
 *   database on the far side of a socket, because now there IS an await in the
 *   middle. On the Lightsail box the backend runs under pm2, and on any
 *   scale-out there are several processes; a read-then-write translated
 *   literally would let two concurrent refreshes both see a live token and both
 *   succeed, which is precisely the replay that rotation exists to stop.
 *
 *   So the rule here is: NEVER read-then-write. Every state transition is one
 *   statement whose WHERE clause carries the precondition, and the row count it
 *   returns IS the answer to "did I win?". See consumeRefreshToken().
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT DO
 *   No `SELECT ... FOR UPDATE` followed by an `UPDATE`. No "check it is free,
 *   then take it". No application-side uniqueness check before an INSERT. Each
 *   of those is a read-then-write wearing a disguise, and each reintroduces the
 *   window this file exists to close. Uniqueness is enforced by indexes and the
 *   violation is CAUGHT, not pre-empted — see createUser().
 *
 * AN UNDOCUMENTED INVARIANT, NOW DOCUMENTED: READ COMMITTED
 *   consumeRefreshToken()'s correctness rests on PostgreSQL's default READ
 *   COMMITTED isolation, where a blocked UPDATE re-evaluates its WHERE clause
 *   against the winner's committed row. Under REPEATABLE READ or SERIALIZABLE
 *   the loser instead ABORTS with SQLSTATE 40001, which asyncHandler would turn
 *   into a 500 where the frontend expects a 401. Still secure, but the wrong
 *   status. pool.js sets no isolation level, so this holds today — but anyone
 *   wrapping these calls in withTransaction() at a raised isolation level would
 *   silently convert every lost race into a server error.
 *
 * NAMES COME FROM THE DATA MODEL, NOT FROM THE JS
 *   docs/architecture/01-data-model.md is the source of truth for table and
 *   column names, and the JS field names do NOT match them:
 *
 *       JS  user.googleId            SQL  app_user.google_subject
 *       JS  user.fullName            SQL  app_user.full_name
 *       JS  user.verificationStatus  SQL  app_user.verification_status
 *       JS  (spent refresh token)    SQL  refresh_token.revoked_at
 *
 *   The refresh-token column is `revoked_at`. It is NOT `consumed_at`; briefs
 *   that say otherwise are wrong and the doc wins. toDomainUser() below is the
 *   single place the two vocabularies meet, so a rename touches one function.
 * =============================================================================
 */
// The pool, not a fresh Client per call: a TCP+TLS handshake costs 20-50ms and
// would be paid on every login. getPool() is a singleton, so importing it here
// does not open a second pool alongside the one server.js uses.
import { query } from '../db/pool.js';
// Time-ordered primary keys generated in Node rather than by the database, so
// this code knows the id BEFORE the INSERT — which is what lets
// rotateRefreshToken() below point the old row at the new row in one statement.
import { uuidv7 } from '../db/uuidv7.js';
// SQLSTATE -> HttpError. Used instead of matching on err.message, because
// message text is a Postgres locale-dependent string and SQLSTATE is a standard.
import { translatePgError } from '../db/pgErrors.js';
// Only for the random username fallback; every other random value in the auth
// path is minted in lib/tokens.js and never here.
import crypto from 'node:crypto';

/**
 * The column list every user-returning query shares, written ONCE.
 *
 * Repeating it per query is how a field silently goes missing from one code
 * path: add a column, update four of the five SELECTs, and now a user fetched
 * by Google id has `undefined` where a user fetched by email has a value. The
 * bug surfaces as an intermittently missing field in the API response, which is
 * about the worst symptom-to-cause distance available.
 *
 * Deliberately NOT `SELECT *`: a star pulls `password_hash` into every query
 * whether or not it is wanted, and — worse — silently starts returning any
 * column a future migration adds, including ones nobody intended to expose.
 * Naming them makes the payload a decision rather than a side effect.
 */
const USER_COLUMNS = `
  id,
  email,
  username,
  full_name,
  password_hash,
  google_subject,
  auth_provider,
  verification_status,
  created_at
`;

/**
 * The one place SQL snake_case becomes JS camelCase.
 *
 * WHY A HAND-WRITTEN MAPPER RATHER THAN QUOTED ALIASES IN THE SQL
 *   `full_name AS "fullName"` would let pg hand back camelCase directly and
 *   delete this function. It was rejected for two reasons: the alias has to be
 *   double-quoted in every query or Postgres folds it to lowercase (a trap that
 *   fails as `user.fullname === undefined`), and `created_at` still needs the
 *   Date-to-string conversion below, so the mapper would not actually go away.
 *   One explicit function beats aliases scattered across five statements.
 *
 * THIS MAPPER IS LOAD-BEARING IN A WAY THE TESTS WOULD NOT CATCH
 *   tests/auth.test.js:69 asserts the response key set with
 *   `Object.keys(body.user).sort()`. `Object.keys` reports a key whose value is
 *   `undefined`, so returning raw snake_case rows would still PASS that
 *   assertion and fail one line later on `body.user.authProvider`, with a
 *   message pointing at the wrong thing entirely. The mapping is not cosmetic.
 *
 * WHY createdAt IS NORMALISED TO A STRING
 *   node-postgres parses `timestamptz` into a JS Date. The in-memory double
 *   stores an ISO string. If the two differ, a caller that does
 *   `user.createdAt.slice(0, 10)` passes every test against the double and
 *   throws in production — a divergence that only appears once the fast tests
 *   are behind you. The double's shape is the contract; the real store conforms
 *   to it, not the other way round.
 */
function toDomainUser(row) {
  // Every finder can miss, and `null` (not undefined) is what the callers in
  // routes/auth.js test with `if (!user)`. Normalising here means no caller
  // has to know whether a miss looks like `undefined`, `null`, or no row.
  if (!row) return null;

  return {
    id: row.id,
    email: row.email,
    username: row.username,
    fullName: row.full_name,
    // NULL for a Google-only account, and that must stay representable — see
    // the login path in routes/auth.js, which falls through to DUMMY_HASH so a
    // passwordless account is timing-indistinguishable from a wrong password.
    passwordHash: row.password_hash,
    // The JS name is `googleId` but the column is `google_subject`, because it
    // holds Google's `sub` claim. Matching on `sub` and never on email is the
    // account-takeover defence documented at length in routes/googleAuth.js.
    googleId: row.google_subject,
    authProvider: row.auth_provider,
    verificationStatus: row.verification_status,
    // instanceof rather than an unconditional .toISOString(): if a future
    // migration or a pg type-parser override ever hands this back as a string,
    // this keeps returning a string instead of throwing "toISOString is not a
    // function" from inside a login.
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

/* ========================================================================== */
/* Reads                                                                      */
/* ========================================================================== */

/**
 * Look a user up by primary key. Used by /api/auth/me and by the refresh path
 * once the token has resolved to a user id.
 */
export async function findById(id) {
  // Parameterised, never interpolated: `WHERE id = '${id}'` is SQL injection,
  // and with a UUID column it is also a 22P02 type error on any non-UUID input,
  // which would turn a hostile string into a 500 instead of a clean miss.
  const { rows } = await query(`SELECT ${USER_COLUMNS} FROM app_user WHERE id = $1`, [id]);
  return toDomainUser(rows[0]);
}

/**
 * Look a user up by email, CASE-INSENSITIVELY.
 *
 * `LOWER(email) = LOWER($1)` and not `email = $1`, for two independent reasons:
 *
 *   1. It matches the unique index. The schema enforces uniqueness with
 *      `CREATE UNIQUE INDEX uq_app_user_email_lower ON app_user (LOWER(email))`,
 *      an EXPRESSION index. Postgres only uses such an index when the query's
 *      expression matches it, so `WHERE email = $1` would ignore the index
 *      entirely and sequential-scan the user table on every single login.
 *   2. It cannot drift from the write path. Callers already lowercase the
 *      address, so `LOWER($1)` is usually a no-op — but "usually" is how a
 *      caller that forgets one day becomes an account nobody can log in to.
 *      The cost is zero: `LOWER($1)` on a parameter folds to a constant before
 *      planning, so the index is still used.
 */
export async function findByEmail(email) {
  const { rows } = await query(
    `SELECT ${USER_COLUMNS} FROM app_user WHERE LOWER(email) = LOWER($1)`,
    [email]
  );
  return toDomainUser(rows[0]);
}

/**
 * Look a user up by Google's `sub` claim — the stable per-account identifier.
 *
 * Never by email. Google's email can change and can be reassigned within a
 * Workspace domain; `sub` cannot. routes/googleAuth.js calls this FIRST, before
 * it looks at the email at all, so a returning Google user is recognised
 * without the email ever being consulted.
 */
export async function findByGoogleId(googleId) {
  const { rows } = await query(
    `SELECT ${USER_COLUMNS} FROM app_user WHERE google_subject = $1`,
    [googleId]
  );
  return toDomainUser(rows[0]);
}

/* ========================================================================== */
/* Writes                                                                     */
/* ========================================================================== */

/**
 * The registration form collects fullName / email / password, but the frontend
 * UserResponse type requires a `username` — so one has to be derived. This is
 * the local part of the email reduced to a safe character set.
 *
 * Sliced to 30 rather than the column's 40 so there is room for a collision
 * suffix without a 22001 "value too long" error turning a name clash into a
 * failed registration.
 */
function usernameBase(email) {
  // The character class is an ALLOWLIST. A blocklist would have to anticipate
  // every character that breaks a future URL, and usernames end up in URLs.
  const cleaned = email.split('@')[0].replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 30);
  // An address like "!!!@x.com" cleans to the empty string, and a zero-length
  // username would be both useless and, if it ever became a path segment,
  // ambiguous with the collection route. 'user' is the floor.
  return cleaned || 'user';
}

/**
 * The INSERT, written once and reused by every attempt in the retry loop below.
 * Kept out of the loop body so the retry is visibly about the username and
 * nothing else.
 */
const INSERT_USER = `
  INSERT INTO app_user (
    id, email, username, full_name,
    password_hash, google_subject, auth_provider, verification_status
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  RETURNING ${USER_COLUMNS}
`;

/**
 * Create a user.
 *
 * THE DESIGN DECISION HERE: INSERT-AND-CATCH, NOT CHECK-AND-INSERT
 *   The obvious implementation asks "is this username taken?" and then inserts.
 *   That is a read-then-write, and between the read and the write another
 *   request can take the name. The in-memory double does exactly that and gets
 *   away with it only because its loop contains no `await` — a fact its own
 *   comment flags as something a real implementation must not copy.
 *
 *   So instead: attempt the INSERT and let the unique index be the referee. The
 *   database is the only participant that can answer "is this name free?"
 *   atomically, because answering it and taking it are the same operation.
 *
 * WHY THE TWO UNIQUE VIOLATIONS ARE HANDLED DIFFERENTLY
 *   A duplicate EMAIL is the user's problem: they already have an account, and
 *   the frontend has a screen for it (Register.tsx branches on 409). Retrying
 *   would be absurd — the second attempt would fail identically.
 *   A duplicate USERNAME is OUR problem: the address was fine, we just guessed
 *   a name someone else holds. The user should never see it; we pick again.
 *   src/db/pgErrors.js encodes exactly that split, which is why the check below
 *   reads as "if it translated to an HttpError, it is terminal".
 *
 * NOTE ON WHERE THE 409 REALLY COMES FROM
 *   routes/auth.js:46 does its own findByEmail() pre-check and throws a 409
 *   before ever reaching here, so in normal traffic this catch never fires for
 *   an email. That pre-check is a read-then-write and CANNOT be the guarantee —
 *   two simultaneous registrations of the same address both pass it. The unique
 *   index below is what actually holds the line, and tests/userRepositoryPg
 *   calls createUser() directly, bypassing the route, to prove it.
 *
 * @param {object} input
 * @param {string}      input.email        already lowercased by the caller
 * @param {string}      input.fullName
 * @param {string|null} input.passwordHash null for a Google-only account
 * @param {string|null} input.googleId     Google's `sub`, not an email
 * @param {'LOCAL'|'GOOGLE'} input.authProvider
 * @param {'UNVERIFIED'|'PENDING'|'VERIFIED'|'REJECTED'} input.verificationStatus
 */
export async function createUser(input) {
  const base = usernameBase(input.email);

  // Bounded, not `while (true)`. An unbounded retry against a genuinely stuck
  // constraint is an infinite loop holding a pool connection — it would take
  // the whole server down rather than fail one request. Eight sequential
  // collisions on one email local part is already implausible; the attempt
  // after the loop stops counting and uses randomness instead.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    // First attempt uses the bare base, so the common case (no collision at
    // all) produces "teja" rather than "teja1".
    const username = attempt === 0 ? base : `${base}${attempt}`;

    try {
      const { rows } = await query(INSERT_USER, [
        // Generated here, not by a column DEFAULT: UUIDv7 is time-ordered, so
        // inserts land on the rightmost B-tree page instead of scattering the
        // way gen_random_uuid()'s v4 does. The data-model doc §3 makes this an
        // explicit deviation from the 1on1_sb schema.
        uuidv7(),
        input.email,
        username,
        input.fullName,
        // ?? null and not || null: an empty-string hash is a bug worth storing
        // and finding, whereas || would silently convert it to "no password",
        // which the credential CHECK constraint would then reject confusingly.
        input.passwordHash ?? null,
        input.googleId ?? null,
        input.authProvider,
        // The double defaults this too; keeping the default in both places
        // means neither implementation is the only thing standing between a
        // caller and a NULL in a NOT NULL column.
        input.verificationStatus ?? 'UNVERIFIED',
      ]);
      return toDomainUser(rows[0]);
    } catch (err) {
      // Ask the translator first. It returns an HttpError for the violations
      // that are terminal (duplicate email -> 409) and null for the one that is
      // retryable (duplicate username) as well as for anything it does not
      // recognise. Those two nulls are told apart on the next line.
      const translated = translatePgError(err);
      if (translated) throw translated;

      // The retryable case, identified positively rather than by elimination:
      // only a username collision earns another lap. Checking the constraint
      // NAME and not the message text is what makes this survive a Postgres
      // upgrade or a non-English server locale.
      const isUsernameCollision =
        err?.code === '23505' && err?.constraint === 'uq_app_user_username';
      if (!isUsernameCollision) throw err;
    }
  }

  /**
   * Eight collisions in a row means the sequential suffixes are exhausted for
   * this base — most likely a popular local part like "info" or "admin".
   * Switching strategy rather than continuing to count: 4 random bytes is 4
   * billion possibilities, so this attempt effectively cannot collide, and it
   * is a single attempt rather than another loop.
   *
   * Total length stays inside VARCHAR(40): base is capped at 30, plus one
   * hyphen, plus 8 hex characters = 39.
   */
  const { rows } = await query(INSERT_USER, [
    uuidv7(),
    input.email,
    `${base}-${crypto.randomBytes(4).toString('hex')}`,
    input.fullName,
    input.passwordHash ?? null,
    input.googleId ?? null,
    input.authProvider,
    input.verificationStatus ?? 'UNVERIFIED',
  ]);
  return toDomainUser(rows[0]);
}

/**
 * Attach a Google identity to an account that already exists.
 *
 * THE `CASE` IS THE WHOLE POINT OF THIS STATEMENT
 *   Linking may UPGRADE verification (Google has proven the mailbox, which is
 *   the same evidence a confirmation email would produce) but must never
 *   DOWNGRADE it. Writing `verification_status = $3` would let a future caller
 *   that passes anything other than 'VERIFIED' quietly demote a verified
 *   account — a security regression with no visible symptom.
 *
 *   The CASE keeps that decision inside the single statement rather than doing
 *   it in JS after a read, which would be the read-then-write this file
 *   otherwise bans: two concurrent links could each read UNVERIFIED and the
 *   loser would write it back over the winner's VERIFIED.
 */
export async function linkGoogleAccount(userId, googleId, patch = {}) {
  const { rows } = await query(
    `
      UPDATE app_user
         SET google_subject      = $2,
             verification_status = CASE WHEN $3 THEN 'VERIFIED' ELSE verification_status END,
             updated_at          = now()
       WHERE id = $1
      RETURNING ${USER_COLUMNS}
    `,
    [
      userId,
      googleId,
      // The boolean is computed in JS so the SQL does not have to compare a
      // possibly-NULL text parameter — `WHEN $3 = 'VERIFIED'` would be NULL,
      // not false, when the patch omits the key, and NULL reaches the ELSE
      // branch only by luck of three-valued logic. An explicit boolean removes
      // the question entirely.
      patch.verificationStatus === 'VERIFIED',
    ]
  );
  // Zero rows means no such user. The double returns null there and
  // routes/googleAuth.js treats a falsy result as "refuse the sign-in", so the
  // two shapes must agree.
  return toDomainUser(rows[0]);
}

/* ========================================================================== */
/* Refresh tokens — the atomicity that this whole file exists for             */
/* ========================================================================== */

/**
 * Store a newly minted refresh token. Only ever the SHA-256 hash of it — the
 * raw token exists solely inside the HTTP-only cookie, so a database leak
 * yields nothing replayable.
 *
 * ABOUT `family_id`, AND WHY IT IS A FRESH UUID HERE
 *   The data model gives every token a `family_id` that SURVIVES rotation, so
 *   that detecting a replayed token can revoke the entire login lineage rather
 *   than one row. That design is real and correct, and this function cannot
 *   reach it: its signature is (userId, tokenHash, expiresAt), and lib/session.js
 *   calls it with no knowledge of which token — if any — is being replaced. A
 *   successor therefore starts its own family, of one.
 *
 *   CONSEQUENCE, STATED PLAINLY: family-based reuse detection is currently
 *   unreachable, not merely unimplemented. Revoking "the whole family" of a
 *   replayed token would revoke exactly the one row already known to be
 *   revoked, while the thief's successor sits in its own untouched family. That
 *   is why no reuse-detection branch is implemented here — a reuse CTE over a
 *   family of one is theatre, and shipping it would leave a reader believing
 *   the protection exists. rotateRefreshToken() below is the version that makes
 *   families real; see the ADR for the caller change it needs.
 *
 *   The columns must STAY in the migration regardless. A column the design
 *   needs and the wiring has not reached yet is correct; a column deleted for
 *   looking unused is how a security feature gets quietly lost.
 *
 * `user_agent` and `ip_address` are likewise unpopulated: the same three-
 * argument signature carries no request context. Also nullable, also fine.
 */
export async function saveRefreshToken(userId, tokenHash, expiresAt) {
  await query(
    `
      INSERT INTO refresh_token (id, user_id, token_hash, family_id, expires_at)
      VALUES ($1, $2, $3, $4, $5)
    `,
    [
      uuidv7(),
      userId,
      tokenHash,
      // A fresh family per token, for the reason set out above. uuidv7() rather
      // than a v4 only for consistency with every other id here; nothing
      // currently indexes family_id, let alone by time.
      uuidv7(),
      // An ISO-8601 string from lib/session.js. node-postgres sends it as text
      // and Postgres casts it to timestamptz against the column type; the ISO
      // string carries an explicit offset, so there is none of the "which
      // timezone did the server think it was in" ambiguity a naive timestamp
      // would have. The data model mandates timestamptz everywhere for exactly
      // this reason.
      expiresAt,
    ]
  );
}

/**
 * =============================================================================
 * Redeem a refresh token — the single most important statement in this file.
 * =============================================================================
 *
 * Returns { userId } if this call is the one that spent the token, and null if
 * the token was unknown, already spent, or expired.
 *
 * TWO CALLERS, NOT ONE: routes/auth.js:145 (refresh) and routes/auth.js:181
 * (logout). Anything added here fires on logout too — which is why the
 * reuse-detection branch discussed in saveRefreshToken() would have turned a
 * double-clicked Logout button into a security event.
 *
 * WHY THIS IS ONE STATEMENT AND NOT TWO
 *   The literal translation of the in-memory version is:
 *
 *       SELECT user_id FROM refresh_token WHERE token_hash = $1 AND revoked_at IS NULL
 *       UPDATE refresh_token SET revoked_at = now() WHERE token_hash = $1
 *
 *   That is a REPLAY HOLE. Two requests carrying the same stolen cookie can
 *   both run the SELECT before either runs the UPDATE; both see a live token;
 *   both are handed a session. Rotation's entire security claim — that a stolen
 *   refresh cookie can be used at most once, so the thief and the real user
 *   race and the loser is locked out visibly — evaporates.
 *
 *   Under pm2 on the Lightsail box there are already multiple processes, so
 *   this is not a rare interleaving that needs bad luck. It is ordinary traffic.
 *
 * WHY ONE CONDITIONAL UPDATE IS SUFFICIENT — the part worth understanding
 *   The precondition lives in the WHERE clause, so testing it and acting on it
 *   are the same indivisible operation. Under READ COMMITTED, two concurrent
 *   executions resolve like this:
 *
 *     * T1 matches the row, takes a row-level exclusive lock, sets revoked_at.
 *     * T2 reaches the same row and BLOCKS on T1's lock rather than skipping it.
 *     * T1 commits.
 *     * T2 wakes and re-evaluates the WHERE clause against the NEW version of
 *       the row (EvalPlanQual). `revoked_at IS NULL` is now false, so the row
 *       no longer qualifies and T2 updates nothing.
 *
 *   T1 gets one row back, T2 gets zero. `rows[0]` is therefore the answer to
 *   "did I win the race?", and no lock, transaction wrapper or retry is needed
 *   around it. A CTE would add nothing — see rotateRefreshToken() for the case
 *   where one genuinely earns its place.
 *
 * !! `AND revoked_at IS NULL` IS THE MUTEX, NOT DECORATION. !!
 *   EvalPlanQual re-runs THE QUAL YOU WROTE. Drop that clause and T2's re-check
 *   finds `token_hash = $1` still true against the updated row, so T2's UPDATE
 *   applies on top of T1's and T2 also gets a RETURNING row. Both requests win,
 *   both mint a successor, single-use is silently gone, and nothing anywhere
 *   reports it. The predicate MUST reference the column the statement mutates.
 *
 * WHY THE CAST IS `::char(64)` AND MUST NOT BECOME `::text`
 *   `token_hash` is CHAR(64) and its index `uq_refresh_token_hash` is
 *   bpchar_ops. Casting the parameter to the COLUMN's own type keeps both sides
 *   bpchar, so the planner uses that index — this is the hottest lookup in the
 *   auth path and a seq scan here would be felt.
 *   `$1::text` is the trap: it forces a bpchar->text comparison, which is a
 *   different operator class and can silently cost the index scan. The cast is
 *   belt-and-braces (pg would infer bpchar from the comparison anyway) and is
 *   written out because the wrong cast is so much worse than none.
 *
 * WHY EXPIRY IS IN THE PREDICATE RATHER THAN CHECKED AFTERWARDS
 *   The double deletes the row and then checks expiry, which is only safe
 *   because deleting is destroying. Here, revoking an expired token and then
 *   returning null would spend something already dead — harmless today, but it
 *   makes `revoked_at` mean two different things ("redeemed" and "reaped"), and
 *   any later reuse-detection pass could not tell a returning user's 31-day-old
 *   cookie from a thief's replay. Leaving an expired row untouched keeps
 *   `expires_at` the sole authority on staleness.
 */
export async function consumeRefreshToken(tokenHash) {
  const { rows } = await query(
    `
      UPDATE refresh_token
         SET revoked_at = now()
       WHERE token_hash = $1::char(64)
         AND revoked_at IS NULL
         AND expires_at > now()
      RETURNING user_id
    `,
    [tokenHash]
  );
  // Shaped as { userId } rather than the raw row, because routes/auth.js reads
  // `record.userId` and must not have to know the column is called user_id.
  return rows[0] ? { userId: rows[0].user_id } : null;
}

/**
 * =============================================================================
 * Rotate in ONE statement: spend the presented token and issue its successor.
 * =============================================================================
 *
 * !! NOT YET REACHED BY ANY ROUTE. See the ADR for the wiring patch. !!
 *
 * WHAT THIS BUYS OVER consumeRefreshToken() + saveRefreshToken()
 *   NOT protection from the replay race — consumeRefreshToken() already closes
 *   that on its own, for the reason set out above. Saying so plainly matters:
 *   a CTE here could easily be read as "this is what makes it safe", and a
 *   future maintainer who unfused it believing the security lived elsewhere
 *   would be right, while one who believed the opposite would be wrong for the
 *   wrong reason.
 *
 *   What it actually buys:
 *     * FAMILY CONTINUITY, which is the real prize. The successor inherits the
 *       consumed token's `family_id`, so a login lineage survives rotation and
 *       reuse detection has something meaningful to revoke. Without this,
 *       every token is a family of one and the whole mechanism is inert.
 *     * AVAILABILITY. With two statements there is a window where the old token
 *       is revoked and the new one has not been written. A crash or a killed
 *       pm2 worker in that window signs the user out for no reason they can
 *       see. Fused, either both happen or neither does.
 *     * FORENSICS. `replaced_by_id` on the consumed row points at its
 *       successor, so a rotation chain can be reconstructed after an incident.
 *
 * WHY THE CTE IS CORRECT
 *   `spent` is the same conditional UPDATE as consumeRefreshToken(), so it is
 *   still the single serialization point and still the thing that decides the
 *   race. The INSERT then reads `FROM spent` — from the CTE, not from a
 *   parameter. If `spent` matched nothing the SELECT is empty and the INSERT
 *   inserts nothing, so a loser of the race cannot mint a token. The
 *   all-or-nothing property falls out of the data flow; no transaction wrapper
 *   is needed.
 *
 * !! DO NOT "TIDY" THIS INTO A THIRD CTE. !!
 *   The obvious-looking refactor is a separate `linked AS (UPDATE ... SET
 *   replaced_by_id = ...)` arm. PostgreSQL does not support updating the same
 *   row twice in one statement: only one modification takes effect and which
 *   one is not predictable. `replaced_by_id` would silently stay NULL with no
 *   error at all. Setting it inside the SAME UPDATE, using an id generated in
 *   Node beforehand, is what makes this work.
 *
 * THE ONE THING TO VERIFY EMPIRICALLY
 *   `replaced_by_id` points at a row that does not exist yet when the UPDATE
 *   arm runs. This is expected to be fine — a non-deferrable FK is an AFTER ROW
 *   trigger drained at END of statement, and the whole CTE is one statement —
 *   but it rests on trigger-queue timing rather than on anything the SQL
 *   standard promises. tests/refreshRotation.test.js asserts `replaced_by_id`
 *   is non-NULL for exactly this reason. If it ever fails, the fix is a
 *   DEFERRABLE INITIALLY DEFERRED constraint, not dropping the column.
 *
 * @param {string} oldHash   sha256 of the presented (cookie) token
 * @param {string} newHash   sha256 of the successor about to be set as a cookie
 * @param {string} expiresAt ISO-8601 expiry for the successor
 * @returns {Promise<{userId: string}|null>} null if the presented token lost
 */
export async function rotateRefreshToken(oldHash, newHash, expiresAt) {
  // Minted before the query so the UPDATE arm can point at a row the INSERT arm
  // has not written yet. This is the concrete payoff of generating ids in the
  // app rather than in a column DEFAULT, which would not reveal the id until
  // after the INSERT had already run — far too late to reference it.
  const successorId = uuidv7();

  const { rows } = await query(
    `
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
      RETURNING user_id
    `,
    [oldHash, successorId, newHash, expiresAt]
  );

  // Reading the INSERT's RETURNING rather than the UPDATE's, on purpose: it
  // proves the successor was actually written, not merely that the old token
  // matched. Those differ precisely in the failure case worth knowing about.
  return rows[0] ? { userId: rows[0].user_id } : null;
}

/**
 * Sign out everywhere: revoke every outstanding session for this user.
 *
 * `AND revoked_at IS NULL` is not redundant here either. Without it, logging
 * out twice would rewrite `revoked_at` on already-revoked rows and move their
 * timestamps forward — destroying the record of WHEN a session actually ended,
 * which is the only forensic value those rows still hold. It also keeps the
 * write set small: a second logout updates zero rows instead of every token the
 * user has ever been issued.
 *
 * REVOKE, NOT DELETE. A deleted row cannot be recognised if it is presented
 * again, and "a token we issued, already revoked, presented again" is exactly
 * the signal reuse detection needs. Rows are reaped later by an expiry sweep,
 * not here.
 */
export async function revokeRefreshTokensForUser(userId) {
  await query(
    `UPDATE refresh_token SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId]
  );
}

/**
 * NOTE THE ABSENCE OF A PRODUCTION GUARD.
 *
 * ./userRepository.memory.js throws at module scope when NODE_ENV=production,
 * because a store that forgets every account must not ship. This file is the
 * thing that guard exists to insist upon, so it loads in production silently —
 * as it should. tests/security.test.js pins both halves of that: the double
 * must refuse to boot, and this module must not.
 *
 * It has no boot-time DATABASE_URL check either, and that is deliberate rather
 * than an omission: src/db/pool.js already throws a named error on the first
 * query if the URL is missing, and duplicating the check here would mean two
 * places to keep in step and two different messages for one fault.
 */

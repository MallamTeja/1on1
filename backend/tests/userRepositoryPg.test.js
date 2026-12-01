/**
 * =============================================================================
 * backend/tests/userRepositoryPg.test.js — the SQL repository, called directly
 * =============================================================================
 *
 * WHY THESE BYPASS HTTP
 *   auth.test.js and google.test.js drive the real server over real HTTP, and
 *   that is the right level for almost everything. It is the wrong level for
 *   the assertions here, because the routes stand between the test and the
 *   thing being tested:
 *
 *     * routes/auth.js:46 does its own findByEmail() pre-check and throws a 409
 *       before the INSERT is ever attempted. Registering twice through HTTP
 *       therefore proves the PRE-CHECK works and says nothing about whether the
 *       database would have caught it. That pre-check is a read-then-write and
 *       cannot be the guarantee — two simultaneous registrations both pass it.
 *       Calling createUser() directly is the only way to reach the unique index
 *       and prove the 409 survives without the route's help.
 *
 *     * lib/session.js's toUserResponse() is an allowlist of six fields, so an
 *       HTTP response cannot show whether `passwordHash` or `createdAt` came
 *       back correctly shaped from the row.
 *
 *   So: HTTP tests for the contract the frontend sees, these for the contract
 *   the routes rely on.
 *
 * WHY EVERY IMPORT OF src/ IS DYNAMIC
 *   src/db/pool.js reads DATABASE_URL when a query runs, and src/config/env.js
 *   freezes its config at import. A static `import` is hoisted above every
 *   statement in this file, so there would be no moment to point DATABASE_URL
 *   at the TEST database first. The dynamic imports in before() run after it.
 * =============================================================================
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { uniqueEmail } from './helpers/serverProcess.js';
import { describeIfPostgres, TEST_DATABASE_URL, assertMigrated } from './helpers/testDatabase.js';
// Random hashes per call: the test DB persists between runs, so a fixed
// literal like '1'.repeat(64) hits uq_refresh_token_hash on the second run.
import { randomBytes } from 'node:crypto';
// 32 bytes -> 64 hex chars, exactly CHAR(64), so no blank-padding mismatch.
const freshHash = () => randomBytes(32).toString('hex');

describeIfPostgres('userRepository.pg — the SQL implementation', () => {
  /** The test's own connection, for asserting on rows the repository wrote. */
  let client;
  let repo;
  let closePool;

  before(async () => {
    // Pre-flight. The test database is reached over an SSH tunnel to Lightsail;
    // one SELECT 1 makes a dropped tunnel report as a connection failure rather
    // than as a dozen assertion errors that all look like logic bugs.
    client = new pg.Client({ connectionString: TEST_DATABASE_URL, ssl: false });
    await client.connect();
    await client.query('SELECT 1');
    await assertMigrated();

    // Must be set before the first query the pool runs, not before the import.
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    repo = await import('../src/repositories/userRepository.pg.js');
    ({ closePool } = await import('../src/db/pool.js'));
  });

  after(async () => {
    await client?.end();
    // Otherwise node:test hangs at the end of the run on an open pool handle.
    await closePool?.();
  });

  /** The common case: a local password account with a unique address. */
  function newLocalUser(label, overrides = {}) {
    return {
      email: uniqueEmail(label),
      fullName: 'Repo Subject',
      passwordHash: 'not-a-real-bcrypt-hash',
      googleId: null,
      authProvider: 'LOCAL',
      verificationStatus: 'UNVERIFIED',
      ...overrides,
    };
  }

  /* ------------------------------------------------------------------ shape */

  test('returns camelCase domain fields, not raw snake_case rows', async () => {
    /**
     * This is not pedantry about style. tests/auth.test.js:69 asserts the
     * response key set with `Object.keys(body.user).sort()`, and Object.keys
     * reports a key whose value is `undefined` — so a repository returning raw
     * `full_name` / `google_subject` rows would PASS that assertion and fail
     * one line later on `body.user.authProvider`, with a message pointing at
     * the wrong thing entirely. Pin the mapping where the failure is legible.
     */
    const user = await repo.createUser(newLocalUser('shape'));

    assert.equal(user.fullName, 'Repo Subject');
    assert.equal(user.authProvider, 'LOCAL');
    assert.equal(user.verificationStatus, 'UNVERIFIED');
    assert.equal(user.googleId, null);
    assert.equal(typeof user.username, 'string');
    assert.ok(user.username.length > 0, 'username must never be empty or undefined');

    // The in-memory double stores an ISO string; a Date here would diverge and
    // break any caller doing string work on it — see toDomainUser().
    assert.equal(typeof user.createdAt, 'string');
    assert.doesNotThrow(() => new Date(user.createdAt).toISOString());

    // Nothing snake_case should survive the mapper.
    assert.deepEqual(
      Object.keys(user).filter((k) => k.includes('_')),
      [],
      'raw column names leaked through toDomainUser()'
    );
  });

  /* -------------------------------------------------------- the 409 contract */

  test('DUPLICATE EMAIL 409 COMES FROM THE DATABASE, not an application pre-check', async () => {
    const input = newLocalUser('dup');
    await repo.createUser(input);

    // Same address, different case. The route is not involved, so the only
    // thing that can reject this is the LOWER(email) unique index.
    const error = await repo
      .createUser({ ...input, email: input.email.toUpperCase() })
      .then(
        () => null,
        (err) => err
      );

    assert.ok(error, 'a duplicate email was accepted — the unique index is missing');
    // The status Register.tsx branches on. A 400 or 500 here still "works" in
    // the UI while showing the wrong message forever.
    assert.equal(error.status, 409);
    assert.equal(error.message, 'An account already uses this email.');

    /**
     * THE PROOF, and the reason this test exists rather than just asserting
     * 409. translatePgError attaches the driver error as `cause`, so these two
     * assertions show the rejection travelled: PostgreSQL raised SQLSTATE 23505
     * on the constraint by name, and pgErrors.js mapped it. An application-level
     * pre-check could produce the same status and message with no cause at all.
     */
    assert.equal(error.cause?.code, '23505', 'not a PostgreSQL unique violation');
    assert.equal(
      error.cause?.constraint,
      'uq_app_user_email_lower',
      'the 409 came from some other constraint than the case-insensitive email index'
    );
  });

  test('email uniqueness is enforced case-insensitively at the database level', async () => {
    // The mixed-case pair from the production probe, reproduced against SQL.
    const base = uniqueEmail('CaseProbe');
    await repo.createUser(newLocalUser('x', { email: base.toLowerCase() }));

    const error = await repo
      .createUser(newLocalUser('x', { email: base.toUpperCase() }))
      .then(() => null, (err) => err);

    assert.equal(error?.status, 409);
  });

  test('findByEmail matches regardless of the case it is asked with', async () => {
    const input = newLocalUser('find');
    const created = await repo.createUser(input);

    // The caller lowercases, but the repository must not depend on that being
    // the only path — the expression index makes both forms equally cheap.
    assert.equal((await repo.findByEmail(input.email.toUpperCase()))?.id, created.id);
    assert.equal((await repo.findByEmail(input.email.toLowerCase()))?.id, created.id);
  });

  /* ------------------------------------------------------------- usernames */

  test('a username collision is resolved by retrying, not by failing', async () => {
    /**
     * Two different addresses whose local parts are identical, which is what
     * produces a collision: alice@a.example and alice@b.example both derive
     * "alice". The second INSERT must hit uq_app_user_username, be recognised
     * as retryable by pgErrors.js returning null, and come back with a suffix —
     * NOT as a 409, which would refuse a perfectly valid registration.
     */
    const local = `collide${Date.now()}`;
    const first = await repo.createUser(newLocalUser('c', { email: `${local}@a.example` }));
    const second = await repo.createUser(newLocalUser('c', { email: `${local}@b.example` }));

    assert.equal(first.username, local);
    assert.notEqual(second.username, first.username, 'both users got the same username');
    assert.ok(
      second.username.startsWith(local),
      `expected a suffixed variant of "${local}", got "${second.username}"`
    );
  });

  /* --------------------------------------------------------- Google linking */

  test('linking upgrades verification to VERIFIED', async () => {
    const created = await repo.createUser(newLocalUser('link'));
    assert.equal(created.verificationStatus, 'UNVERIFIED');

    const linked = await repo.linkGoogleAccount(created.id, `sub-link-${Date.now()}`, {
      verificationStatus: 'VERIFIED',
    });

    assert.equal(linked.verificationStatus, 'VERIFIED');
    // Matched on `sub`, so the column must actually hold it.
    assert.ok(linked.googleId);
  });

  test('linking NEVER downgrades an already-verified account', async () => {
    /**
     * The CASE in linkGoogleAccount() exists for this. A plain
     * `verification_status = $3` would let a caller that omits the patch — or
     * passes anything else — silently demote a verified account, which is a
     * security regression with no visible symptom.
     */
    const created = await repo.createUser(newLocalUser('nodown', { verificationStatus: 'VERIFIED' }));

    const relinked = await repo.linkGoogleAccount(created.id, `sub-nodown-${Date.now()}`, {});

    assert.equal(relinked.verificationStatus, 'VERIFIED', 'a verified account was downgraded');
  });

  test('linking a user that does not exist returns null rather than throwing', async () => {
    // routes/googleAuth.js treats a falsy result as "refuse the sign-in", so
    // the shape has to match the double's.
    const missing = await repo.linkGoogleAccount(
      '00000000-0000-7000-8000-000000000000',
      'sub-nobody',
      {}
    );
    assert.equal(missing, null);
  });

  /* ---------------------------------------------------------- refresh tokens */

  test('an EXPIRED token is refused and is left unrevoked for the sweep', async () => {
    /**
     * A behavioural difference from the double, deliberate and worth pinning.
     * The in-memory version deletes the row and then checks expiry, so an
     * expired token is consumed-and-rejected. Here it is rejected WITHOUT being
     * revoked, so `revoked_at` keeps meaning exactly one thing — "somebody
     * redeemed this" — and a returning user's 31-day-old cookie can never be
     * mistaken for a thief's replay by a later reuse-detection pass.
     *
     * Externally both return null, which is why no existing test noticed.
     */
    const user = await repo.createUser(newLocalUser('expired'));
    const hash = freshHash();
    // Already expired when written. ck_refresh_token_window only requires
    // expires_at > issued_at, and issued_at defaults to now(), so this is
    // inserted directly rather than through saveRefreshToken().
    await client.query(
      `INSERT INTO refresh_token (id, user_id, token_hash, family_id, issued_at, expires_at)
       VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(),
               now() - interval '2 days', now() - interval '1 day')`,
      [user.id, hash]
    );

    assert.equal(await repo.consumeRefreshToken(hash), null, 'an expired token was accepted');

    const { rows } = await client.query(
      `SELECT revoked_at FROM refresh_token WHERE token_hash = $1::char(64)`,
      [hash]
    );
    assert.equal(rows[0].revoked_at, null, 'an expired token should not be marked revoked');
  });

  test('consuming a token spends it exactly once', async () => {
    const user = await repo.createUser(newLocalUser('once'));
    const hash = freshHash();
    await repo.saveRefreshToken(user.id, hash, new Date(Date.now() + 86_400_000).toISOString());

    assert.deepEqual(await repo.consumeRefreshToken(hash), { userId: user.id });
    assert.equal(await repo.consumeRefreshToken(hash), null, 'a spent token was accepted again');
  });

  test('revoking a user revokes every live token and leaves spent ones untouched', async () => {
    const user = await repo.createUser(newLocalUser('revokeall'));
    const expiry = new Date(Date.now() + 86_400_000).toISOString();
    const spent = freshHash();
    await repo.saveRefreshToken(user.id, spent, expiry);
    await repo.saveRefreshToken(user.id, freshHash(), expiry);
    await repo.saveRefreshToken(user.id, freshHash(), expiry);

    // Spend one first, and capture when — the point is that revoking everyone
    // else must not rewrite this timestamp.
    await repo.consumeRefreshToken(spent);
    const before = await client.query(
      `SELECT revoked_at FROM refresh_token WHERE token_hash = $1::char(64)`,
      [spent]
    );

    await repo.revokeRefreshTokensForUser(user.id);

    const { rows } = await client.query(
      `SELECT count(*)::int AS live FROM refresh_token
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [user.id]
    );
    assert.equal(rows[0].live, 0, 'a session survived "sign out everywhere"');

    /**
     * `AND revoked_at IS NULL` in revokeRefreshTokensForUser is what protects
     * this. Without it a second revocation rewrites already-revoked rows and
     * moves their timestamps forward, destroying the only forensic value those
     * rows still have: when the session actually ended.
     */
    const after = await client.query(
      `SELECT revoked_at FROM refresh_token WHERE token_hash = $1::char(64)`,
      [spent]
    );
    assert.deepEqual(
      after.rows[0].revoked_at,
      before.rows[0].revoked_at,
      'revoking the user rewrote an already-revoked timestamp'
    );
  });

  test('an unknown token hash is a clean miss, not an error', async () => {
    // 64 hex characters that were never issued. The CHAR(64) column would
    // blank-pad a shorter value, so the length matters even for a miss.
    assert.equal(await repo.consumeRefreshToken('9'.repeat(64)), null);
  });
});

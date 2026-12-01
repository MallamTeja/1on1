/**
 * =============================================================================
 * backend/tests/refreshRotation.test.js — the race the CTE exists to prevent
 * =============================================================================
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM auth.test.js
 *   auth.test.js already has a test called "SINGLE USE: replaying a consumed
 *   refresh cookie returns 401". It is a good test and it does not cover this.
 *   Its two requests are strictly sequential — it awaits the first before
 *   issuing the second — so a two-statement `SELECT ... WHERE revoked_at IS
 *   NULL` followed by `UPDATE ... SET revoked_at = now()` passes it unchanged.
 *   Nothing in the pre-existing suite fires two refreshes at once, so nothing
 *   in it can detect the replay hole.
 *
 *   That is the gap this file closes, and it is worth being blunt about why it
 *   matters: the in-memory store was atomic only because Node is single
 *   threaded and there is no `await` between its Map.get and its Map.delete.
 *   Translated literally to SQL, that accident disappears, and behind pm2 on
 *   the Lightsail box — several processes, one database — two concurrent
 *   refreshes carrying the same stolen cookie would BOTH succeed. Rotation's
 *   whole security claim is that a stolen cookie can be used at most once.
 *
 * =============================================================================
 * THE HARD PART: A `Promise.all` OF TWO REQUESTS DOES NOT PROVE ANYTHING
 * =============================================================================
 *   The obvious test fires two refreshes with Promise.all and asserts one 200
 *   and one 401. Run it against a deliberately broken two-statement
 *   implementation and it USUALLY PASSES. For both requests to double-spend,
 *   both SELECTs must land before either UPDATE commits — a window microseconds
 *   wide against a warm pool and an indexed lookup. You would hit it
 *   occasionally, as an intermittent CI failure nobody can reproduce, which is
 *   worse than no test at all: a green run would prove nothing while looking
 *   like it proved something.
 *
 *   So the concurrency test below does not hope for an interleaving. It
 *   CONSTRUCTS one, with a barrier:
 *
 *     1. The test opens its own connection and takes a row lock on the exact
 *        refresh-token row, inside an open transaction.
 *     2. It fires both refreshes without awaiting them.
 *     3. It polls pg_stat_activity until it can SEE both server backends parked
 *        on that lock. This is the step that makes the test deterministic
 *        rather than a sleep with a hopeful comment.
 *     4. It commits, releasing both at the same instant onto the same tuple.
 *
 *   Now watch what each implementation does, and why this is a real
 *   discriminator rather than a probabilistic one:
 *
 *     * ONE conditional UPDATE — both requests blocked ON THE UPDATE. On
 *       release, one commits; the other re-evaluates `revoked_at IS NULL`
 *       against the winner's row (EvalPlanQual), fails it, and matches zero
 *       rows. 200 and 401, every single time.
 *     * SELECT then UPDATE — a plain non-locking SELECT does NOT block on a
 *       FOR UPDATE row lock in PostgreSQL. Both SELECTs sail straight through
 *       and both see a live token. Both then park on their UPDATE, whose WHERE
 *       clause no longer has a `revoked_at` predicate to re-check, so both
 *       apply. 200 and 200, every single time.
 *
 *   The barrier converts "usually passes" into "always fails", which is the
 *   only version of this test worth having. A test you have never seen fail
 *   proves nothing, and the deliberate-break procedure is written out at the
 *   bottom of this file so the next person can re-run it.
 *
 *   Note what is being asserted: the PROPERTY, not the syntax. A two-statement
 *   implementation using SELECT ... FOR UPDATE inside a transaction would also
 *   block at step 3 and also pass — correctly, because it is also safe. It is
 *   just two round trips instead of one.
 * =============================================================================
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Random hashes per call: the test DB persists between runs and tests share
// it, so a fixed literal like 'a'.repeat(64) hits uq_refresh_token_hash.
import { randomBytes } from 'node:crypto';
// 32 bytes -> 64 hex chars, exactly CHAR(64), so no blank-padding mismatch.
const freshHash = () => randomBytes(32).toString('hex');
// A plain Client rather than the app's pool: the barrier must hold ONE
// connection open across several statements, and a pool is free to hand the
// next query to a different connection — which would silently release the lock.
import pg from 'pg';
import {
  startServer,
  parseSetCookie,
  cookieValue,
  uniqueEmail,
  postJson,
} from './helpers/serverProcess.js';
import { describeIfPostgres, TEST_DATABASE_URL, assertMigrated } from './helpers/testDatabase.js';

const PASSWORD = 'a-valid-password-123';

describeIfPostgres('refresh rotation is atomic under real concurrency', () => {
  let server;
  let base;
  /** The test's own connection, used for the barrier and for reading row state. */
  let observer;

  before(async () => {
    /**
     * PRE-FLIGHT, and it earns its place.
     *
     * The test database is reached over an SSH tunnel to the Lightsail box. A
     * dropped tunnel makes every query fail, and without this the suite reports
     * dozens of assertion errors that all look like logic bugs. One SELECT 1
     * up front turns "the code is broken" into "the tunnel is down", which is a
     * different afternoon.
     */
    observer = new pg.Client({ connectionString: TEST_DATABASE_URL, ssl: false });
    await observer.connect();
    await observer.query('SELECT 1');

    // Named error at the start rather than `relation "refresh_token" does not
    // exist` from inside a login assertion twenty tests later.
    await assertMigrated();

    /**
     * If pool.js sees this variable it sets max: 1, and two requests would then
     * serialize on a single connection. The race would become unobservable and
     * EVERY implementation — safe or broken — would pass this file forever.
     * A test that cannot fail is worse than no test, so refuse to run.
     */
    assert.equal(
      process.env.AWS_LAMBDA_FUNCTION_NAME,
      undefined,
      'AWS_LAMBDA_FUNCTION_NAME is set, so pool.js caps the pool at 1 connection ' +
        'and this suite cannot observe concurrency. Unset it.'
    );

    server = await startServer({
      env: {
        // The whole point: exercise the SQL implementation, not the double.
        USER_REPOSITORY: 'pg',
        // The app reads DATABASE_URL; the suite is configured with
        // TEST_DATABASE_URL so a stray run can never point at anything live.
        DATABASE_URL: TEST_DATABASE_URL,
      },
    });
    base = server.baseUrl;
  });

  after(async () => {
    await server?.stop();
    await observer?.end();
  });

  /** Register a fresh account and hand back its id and its refresh cookie. */
  async function registerSession(label) {
    const response = await postJson(base, '/api/auth/register', {
      fullName: 'Race Subject',
      email: uniqueEmail(label),
      password: PASSWORD,
    });
    assert.equal(response.status, 201, 'setup registration failed');
    const body = await response.json();
    const cookie = cookieValue(parseSetCookie(response), 'refresh_token');
    assert.ok(cookie, 'setup produced no refresh cookie');
    return { userId: body.user.id, cookie };
  }

  /** One refresh request carrying a raw cookie value. Not awaited by callers. */
  function refresh(cookie) {
    return fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: `refresh_token=${cookie}` },
      redirect: 'manual',
    });
  }

  /**
   * Block until `expected` server backends are parked on a lock touching
   * refresh_token.
   *
   * Polling pg_stat_activity rather than sleeping is what makes the barrier
   * deterministic: a sleep is either too short (flaky) or too long (slow), and
   * neither tells you whether the requests actually arrived. This waits for the
   * observable condition itself.
   *
   * `pid <> pg_backend_pid()` excludes this observer connection. The query-text
   * filter is visible to us because the server and the tests connect as the
   * same role — PostgreSQL hides other roles' query text, which would make this
   * filter silently match nothing if that ever changed.
   */
  async function waitForBlockedBackends(expected) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await observer.query(
        `
          SELECT count(*)::int AS blocked
            FROM pg_stat_activity
           WHERE datname          = current_database()
             AND pid             <> pg_backend_pid()
             AND state            = 'active'
             AND wait_event_type  = 'Lock'
             AND query ILIKE '%refresh_token%'
        `
      );
      if (rows[0].blocked >= expected) return;
      if (Date.now() > deadline) {
        throw new Error(
          `Barrier never engaged: expected ${expected} backends blocked on the ` +
            `refresh_token row within 10s, saw ${rows[0].blocked}. Either the ` +
            'requests never reached the UPDATE, or they are not contending on ' +
            'the row this test locked.'
        );
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /* ------------------------------------------------------------------------ */

  test('BASELINE: a sequential replay is refused (matches production today)', async () => {
    // Not the interesting test, but it pins the behaviour the live box already
    // has, so a regression here is unambiguous rather than arguable.
    const { cookie } = await registerSession('seq');

    assert.equal((await refresh(cookie)).status, 200, 'the first use should succeed');
    assert.equal((await refresh(cookie)).status, 401, 'a consumed token was accepted twice');
  });

  test('CONCURRENCY: two simultaneous refreshes yield exactly one 200 and one 401', async () => {
    const { userId, cookie } = await registerSession('race');

    // The barrier holds a real row lock, so it MUST be released even if an
    // assertion throws — otherwise the lock outlives the test and every later
    // test on the shared database hangs waiting for it.
    const barrier = new pg.Client({ connectionString: TEST_DATABASE_URL, ssl: false });
    await barrier.connect();

    let responses;
    try {
      await barrier.query('BEGIN');

      // Lock the exact row both requests are about to contend for. Selecting by
      // user_id rather than by token hash keeps the test from having to
      // reimplement hashRefreshToken() and get it subtly wrong.
      const locked = await barrier.query(
        `SELECT id FROM refresh_token
          WHERE user_id = $1 AND revoked_at IS NULL
          FOR UPDATE`,
        [userId]
      );
      assert.equal(locked.rowCount, 1, 'expected exactly one live token after registration');

      // Fire both and deliberately DO NOT await — they must be in flight and
      // blocked before the barrier lifts.
      const inflight = Promise.all([refresh(cookie), refresh(cookie)]);

      // The load-bearing line. Without it this is a hopeful sleep.
      await waitForBlockedBackends(2);

      // Starting gun: both wake on the same tuple in the same instant.
      await barrier.query('COMMIT');

      responses = await inflight;
    } finally {
      // ROLLBACK is a no-op after a successful COMMIT and the release valve if
      // anything above threw. Either way the lock does not leak.
      await barrier.query('ROLLBACK').catch(() => {});
      await barrier.end();
    }

    const statuses = responses.map((r) => r.status).sort();

    /**
     * Sorted-pair equality, not `statuses.includes(200)`.
     *
     * `includes` would pass on [200, 200] — the exact failure being tested for.
     * This form fails on [200,200] (atomicity broken: both spent one token) AND
     * on [401,401] (over-revocation, or an isolation level where the loser
     * raises 40001 and the route 500s instead of 401ing).
     */
    assert.deepEqual(
      statuses,
      [200, 401],
      `expected exactly one winner, got [${statuses}]. Two 200s mean the ` +
        'refresh token was spent twice — the replay hole is open.'
    );
  });

  test('CONCURRENCY: the losing request leaves no second live token behind', async () => {
    /**
     * Status codes alone are not sufficient evidence. An implementation can
     * return a plausible [200, 401] while still having written two rows — the
     * loser 401s on the read but its INSERT already landed. Only the database
     * knows, so ask it.
     */
    const { userId, cookie } = await registerSession('rows');

    const barrier = new pg.Client({ connectionString: TEST_DATABASE_URL, ssl: false });
    await barrier.connect();
    try {
      await barrier.query('BEGIN');
      await barrier.query(
        `SELECT id FROM refresh_token WHERE user_id = $1 AND revoked_at IS NULL FOR UPDATE`,
        [userId]
      );
      const inflight = Promise.all([refresh(cookie), refresh(cookie)]);
      await waitForBlockedBackends(2);
      await barrier.query('COMMIT');
      await inflight;
    } finally {
      await barrier.query('ROLLBACK').catch(() => {});
      await barrier.end();
    }

    const { rows } = await observer.query(
      `SELECT count(*)::int AS live
         FROM refresh_token
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId]
    );
    // One successor, from the one winner. Two would mean both requests minted a
    // session and the user now has a spare credential they never asked for.
    assert.equal(rows[0].live, 1, 'exactly one live refresh token should remain');
  });

  test('CONCURRENCY: a burst of ten refreshes on one cookie produces one winner', async () => {
    /**
     * Belt and braces over the barrier. The barrier constructs one specific
     * interleaving very precisely; a burst samples many interleavings crudely.
     * They fail on different bugs, and this one costs about a second.
     */
    const { cookie } = await registerSession('burst');

    const responses = await Promise.all(Array.from({ length: 10 }, () => refresh(cookie)));
    const winners = responses.filter((r) => r.status === 200);

    assert.equal(
      winners.length,
      1,
      `${winners.length} of 10 concurrent refreshes succeeded; exactly one should`
    );
  });
});

/**
 * =============================================================================
 * The fused rotate-and-issue CTE, tested directly.
 * =============================================================================
 *
 * rotateRefreshToken() is not reachable from any route yet — POST /refresh
 * consumes at routes/auth.js:145 and the successor is not minted until
 * lib/session.js:90, so there is nothing to fuse it with until that wiring
 * changes (the patch is in the ADR). Testing it directly is what stops it from
 * being untested code that rots until the day someone wires it up.
 */
describeIfPostgres('rotateRefreshToken — the fused CTE', () => {
  let client;
  let repo;

  before(async () => {
    client = new pg.Client({ connectionString: TEST_DATABASE_URL, ssl: false });
    await client.connect();
    await client.query('SELECT 1');
    await assertMigrated();

    // The pool reads DATABASE_URL lazily, so it must be set before the first
    // query — but the repository module itself can be imported at any time.
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    repo = await import('../src/repositories/userRepository.pg.js');
  });

  after(async () => {
    await client?.end();
    // Close the pool this suite opened, or node:test hangs on an open handle.
    const { closePool } = await import('../src/db/pool.js');
    await closePool();
  });

  /** A user plus one live refresh token, created through the repository. */
  async function seed(label) {
    const user = await repo.createUser({
      email: uniqueEmail(label),
      fullName: 'Rotate Subject',
      passwordHash: 'not-a-real-hash',
      googleId: null,
      authProvider: 'LOCAL',
      verificationStatus: 'UNVERIFIED',
    });
    // 64 hex characters, because the column is CHAR(64) and a shorter value
    // would be blank-padded into something that never matches on lookup.
    const hash = freshHash();
    await repo.saveRefreshToken(user.id, hash, new Date(Date.now() + 86_400_000).toISOString());
    return { user, hash };
  }

  test('spends the old token and issues the successor in one statement', async () => {
    const { user, hash } = await seed('rot');
    const successorHash = freshHash();

    const result = await repo.rotateRefreshToken(
      hash,
      successorHash,
      new Date(Date.now() + 86_400_000).toISOString()
    );

    // Reading the INSERT's RETURNING proves the successor was written, not just
    // that the predecessor matched.
    assert.deepEqual(result, { userId: user.id });

    const { rows } = await client.query(
      `SELECT token_hash, revoked_at, family_id, replaced_by_id
         FROM refresh_token WHERE user_id = $1 ORDER BY issued_at`,
      [user.id]
    );
    assert.equal(rows.length, 2, 'expected the predecessor and its successor');

    const [old, fresh] = rows;
    assert.ok(old.revoked_at, 'the presented token should be revoked');
    assert.equal(fresh.revoked_at, null, 'the successor should be live');

    /**
     * THE POINT OF FUSING. The successor inherits the family, so a login
     * lineage survives rotation and family-wide revocation has something real
     * to revoke. saveRefreshToken() cannot do this — its signature carries no
     * predecessor — which is why every token it writes is a family of one and
     * why reuse detection is currently unreachable.
     */
    assert.equal(fresh.family_id, old.family_id, 'the successor must inherit the family');
  });

  test('replaced_by_id points at the successor — the FK resolves within one statement', async () => {
    /**
     * This assertion exists because of a genuine uncertainty, not for coverage.
     * The UPDATE arm sets replaced_by_id to a row the INSERT arm has not
     * written yet. That should be fine — a non-deferrable foreign key is an
     * AFTER ROW trigger drained at the END of the statement, and the whole CTE
     * is one statement — but it rests on trigger-queue timing rather than on
     * anything the SQL standard guarantees. If this ever goes red the fix is a
     * DEFERRABLE INITIALLY DEFERRED constraint, NOT dropping the column.
     */
    const { user, hash } = await seed('fk');
    await repo.rotateRefreshToken(
      hash,
      freshHash(),
      new Date(Date.now() + 86_400_000).toISOString()
    );

    const { rows } = await client.query(
      `SELECT old.replaced_by_id, new.id AS successor_id
         FROM refresh_token old
         JOIN refresh_token new ON new.id = old.replaced_by_id
        WHERE old.user_id = $1 AND old.revoked_at IS NOT NULL`,
      [user.id]
    );
    assert.equal(rows.length, 1, 'replaced_by_id did not resolve to the successor row');
    assert.equal(rows[0].replaced_by_id, rows[0].successor_id);
  });

  test('a losing rotation mints nothing at all', async () => {
    /**
     * The structural guarantee of the CTE: the INSERT reads FROM spent, so if
     * the conditional UPDATE matched nothing there is no row to insert. A
     * replay cannot create a token even though it is the same statement that
     * creates one on the happy path.
     */
    const { user, hash } = await seed('loser');
    const expiry = new Date(Date.now() + 86_400_000).toISOString();

    await repo.rotateRefreshToken(hash, freshHash(), expiry);
    // Same predecessor hash a second time — already revoked by the line above.
    const replay = await repo.rotateRefreshToken(hash, freshHash(), expiry);

    assert.equal(replay, null, 'a replayed token was allowed to rotate');

    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM refresh_token WHERE user_id = $1`,
      [user.id]
    );
    // Predecessor + one successor. A third row would mean the replay minted one.
    assert.equal(rows[0].n, 2, 'the replay created a token row');
  });
});

/**
 * =============================================================================
 * HOW TO PROVE THIS SUITE CAN ACTUALLY FAIL — run this before trusting it
 * =============================================================================
 *   A test that has never been seen to fail is a decoration. To confirm the
 *   concurrency test is real, break the atomicity deliberately and watch it go
 *   red, then put it back:
 *
 *   1. In src/repositories/userRepository.pg.js, replace the body of
 *      consumeRefreshToken() with the two-statement version:
 *
 *        const found = await query(
 *          `SELECT user_id FROM refresh_token
 *            WHERE token_hash = $1::char(64) AND revoked_at IS NULL
 *              AND expires_at > now()`, [tokenHash]);
 *        if (!found.rows[0]) return null;
 *        await query(
 *          `UPDATE refresh_token SET revoked_at = now() WHERE token_hash = $1::char(64)`,
 *          [tokenHash]);
 *        return { userId: found.rows[0].user_id };
 *
 *      Note it has no `revoked_at IS NULL` predicate on the UPDATE — that is
 *      the whole bug, and it is exactly what a careless translation produces.
 *
 *   2. Run this file. "CONCURRENCY: two simultaneous refreshes" must report
 *      [200,200], and "leaves no second live token behind" must report 2.
 *      Both failing is the proof. If they pass, the barrier is not engaging —
 *      check that waitForBlockedBackends() is not silently timing out.
 *
 *   3. Restore the single conditional UPDATE and confirm green.
 * =============================================================================
 */

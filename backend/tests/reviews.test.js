/**
 * reviews.test.js — reviews after a completed session: who may review, the
 * DB-enforced one-per-side rule, the rating bounds, and the aggregate.
 * Memory by default; under USER_REPOSITORY=pg it also checks ck_review_rating
 * in SQL and the trigger-maintained app_user.rating_* through the profile API.
 */
// House test stack.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Real server.
import { startServer } from './helpers/serverProcess.js';
// Session-flow steps from wave 4.
import { client, serverClock } from './helpers/sessions.js';
// Direct SQL for the pg-only CHECK assertion (pure-JS driver).
import pg from 'pg';

describe('reviews', () => {
  // A movable server clock: completing a session now requires its start to
  // have passed (security gate), so tests jump time forward per booking.
  const clock = serverClock();
  let server;
  let c;

  before(async () => {
    server = await startServer(clock.serverOptions);
    c = client(server.baseUrl, { offsetFile: clock.offsetFile });
  });
  after(async () => { await server?.stop(); clock.cleanup(); });

  /** A provider's booking with `requester`, driven to `status` ('ACCEPTED' | 'COMPLETED'). */
  async function bookingIn(status, offering, provider, requester, hours) {
    const b = await c.requestBooking(offering.id, requester, await c.slotAtLeast(offering.id, hours));
    await c.expect(c.act(b.id, 'accept', provider), 200);
    if (status === 'ACCEPTED') return b;
    // Jump the server past the agreed start, then start + complete in-window.
    await c.complete(b, provider, requester);
    return b;
  }

  /** POST a review -> raw Response. */
  const review = (bookingId, who, body) => c.call('POST', `/api/bookings/${bookingId}/reviews`, { token: who?.token, body });

  test('401 without a token; 404 for an unknown user list', async () => {
    assert.equal((await review('00000000-0000-4000-8000-000000000000', null, { rating: 5 })).status, 401);
    assert.equal((await c.call('GET', '/api/users/00000000-0000-4000-8000-000000000000/reviews')).status, 404);
  });

  test('only a party to a COMPLETED booking may review (403 stranger, 409 not completed)', async () => {
    const { provider, offering } = await c.publishedOffering('rv-rules');
    const r = await c.signUp('rv-rules-r');
    const accepted = await bookingIn('ACCEPTED', offering, provider, r, 5);
    // Not completed yet: an explicit 409, not a silent success.
    assert.equal((await review(accepted.id, r, { rating: 5 })).status, 409);
    const done = await bookingIn('COMPLETED', offering, provider, await c.signUp('rv-rules-r2'), 9);
    // A stranger may neither write nor read the session's reviews.
    const stranger = await c.signUp('rv-rules-x');
    assert.equal((await review(done.id, stranger, { rating: 5 })).status, 403);
    assert.equal((await c.call('GET', `/api/bookings/${done.id}/reviews`, { token: stranger.token })).status, 403);
  });

  test('rating bounds: 0, 6, 2.5 and missing are 400', async () => {
    const { provider, offering } = await c.publishedOffering('rv-bounds');
    const r = await c.signUp('rv-bounds-r');
    const b = await bookingIn('COMPLETED', offering, provider, r, 5);
    for (const rating of [0, 6, 2.5, undefined]) assert.equal((await review(b.id, r, { rating })).status, 400, `rating ${rating}`);
  });

  test('review both ways, duplicate is 409, aggregate updates', async () => {
    const { provider, offering } = await c.publishedOffering('rv-agg');
    const [r1, r2] = [await c.signUp('rv-agg-1'), await c.signUp('rv-agg-2')];
    const b1 = await bookingIn('COMPLETED', offering, provider, r1, 5);
    const b2 = await bookingIn('COMPLETED', offering, provider, r2, 9);

    // r1's token predates b2's clock jump, so it expired in server time.
    await c.relogin(r1);
    // Requester reviews the provider: reviewee derived from the booking.
    const first = await c.expect(review(b1.id, r1, { rating: 5, body: 'Clear and kind.' }), 201);
    assert.deepEqual(Object.keys(first).sort(), ['body', 'bookingId', 'createdAt', 'id', 'isPublic', 'rating', 'revieweeId', 'reviewerId']);
    assert.deepEqual([first.reviewerId, first.revieweeId, first.rating], [r1.id, provider.id, 5]);
    // Same side again: uq_review_once -> 409.
    assert.equal((await review(b1.id, r1, { rating: 1 })).status, 409);

    // Aggregate after one review.
    let page = await c.expect(c.call('GET', `/api/users/${provider.id}/reviews`), 200);
    assert.deepEqual([page.ratingAvg, page.ratingCount, page.totalElements], [5, 1, 1]);
    // Second requester, second session: (5 + 4) / 2.
    await c.expect(review(b2.id, r2, { rating: 4 }), 201);
    page = await c.expect(c.call('GET', `/api/users/${provider.id}/reviews`), 200);
    assert.deepEqual([page.ratingAvg, page.ratingCount], [4.5, 2]);
    // Newest first.
    assert.deepEqual(page.content.map((x) => x.rating), [4, 5]);

    // The provider reviews the requester too: a separate side, so allowed.
    await c.expect(review(b1.id, provider, { rating: 3 }), 201);
    const r1page = await c.expect(c.call('GET', `/api/users/${r1.id}/reviews`), 200);
    assert.deepEqual([r1page.ratingAvg, r1page.ratingCount], [3, 1]);
    // The booking now shows both reviews to its parties.
    const both = await c.expect(c.call('GET', `/api/bookings/${b1.id}/reviews`, { token: r1.token }), 200);
    assert.equal(both.content.length, 2);

    // Under pg: the trigger kept app_user.rating_* in step (the profile API
    // reads those columns), and the CHECK rejects a 6 even via raw SQL.
    if (process.env.USER_REPOSITORY === 'pg' && process.env.TEST_DATABASE_URL) {
      const me = await c.expect(c.call('GET', `/api/users/${provider.id}`, { token: provider.token }), 200);
      assert.deepEqual([me.ratingAvg, me.ratingCount], [4.5, 2]);
      const db = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL, ssl: false });
      await db.connect();
      try {
        await assert.rejects(
          db.query(`INSERT INTO review (id, booking_id, reviewer_id, reviewee_id, rating) VALUES (gen_random_uuid(), $1, $2, $3, 6)`,
            [b2.id, provider.id, r2.id]),
          (err) => err.code === '23514' && err.constraint === 'ck_review_rating'
        );
      } finally {
        await db.end();
      }
    }
  });
});

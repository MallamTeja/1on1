/**
 * backend/src/repositories/reviewRepository.pg.js — reviews in PostgreSQL
 * (migration 0070). Same API and shapes as ./reviewRepository.memory.js.
 *
 * No duplicate pre-check: uq_review_once raises 23505 for the route to map to
 * 409, which also covers two concurrent submits (a pre-check could not).
 */
// Parameterised single statements; no multi-row writes here.
import { query } from '../db/pool.js';
// UUIDv7 minted in Node (data model §3).
import { uuidv7 } from '../db/uuidv7.js';

// One column list, one mapper, for every read.
const COLUMNS = 'id, booking_id, reviewer_id, reviewee_id, rating, body, is_public, created_at';

/** Row -> the camelCase shape the memory store returns. */
const toReview = (r) => ({
  id: r.id, bookingId: r.booking_id, reviewerId: r.reviewer_id, revieweeId: r.reviewee_id,
  rating: r.rating, body: r.body, isPublic: r.is_public, createdAt: r.created_at.toISOString(),
});

export async function createReview({ bookingId, reviewerId, revieweeId, rating, body }) {
  // The trigger updates the reviewee's aggregate in this same statement's
  // transaction, so a reader never sees the review without its effect.
  const { rows } = await query(
    `INSERT INTO review (id, booking_id, reviewer_id, reviewee_id, rating, body)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLUMNS}`,
    [uuidv7(), bookingId, reviewerId, revieweeId, rating, body ?? null]
  );
  return toReview(rows[0]);
}

export async function listForBooking(bookingId) {
  // Covered by uq_review_once's index (leads with booking_id).
  const { rows } = await query(`SELECT ${COLUMNS} FROM review WHERE booking_id = $1 ORDER BY created_at`, [bookingId]);
  return rows.map(toReview);
}

export async function listForUser(userId, { page, size }) {
  // Page via ix_review_reviewee; the aggregate comes from the trigger-kept
  // app_user columns, so the profile header and this list agree by design.
  const [list, agg] = await Promise.all([
    query(
      `SELECT ${COLUMNS} FROM review WHERE reviewee_id = $1 AND is_public
        ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
      [userId, size, page * size]
    ),
    query(`SELECT rating_avg, rating_count FROM app_user WHERE id = $1`, [userId]),
  ]);
  // NUMERIC arrives as a string; NULL means "no reviews yet".
  const a = agg.rows[0];
  const ratingCount = a ? Number(a.rating_count) : 0;
  return {
    rows: list.rows.map(toReview),
    // ponytail: total = public review count from the aggregate (always equal by trigger).
    total: ratingCount,
    ratingAvg: a && a.rating_avg !== null ? Number(a.rating_avg) : null,
    ratingCount,
  };
}

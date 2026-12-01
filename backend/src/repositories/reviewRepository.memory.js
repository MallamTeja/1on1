/**
 * backend/src/repositories/reviewRepository.memory.js — test double for
 * reviews. Same API and shapes as ./reviewRepository.pg.js.
 *
 * Emulates uq_review_once by NAME (pg-shaped 23505), so the route's 409
 * mapping is exercised hermetically. No await between check and write, so
 * Node's single thread makes create atomic, as the unique index does in pg.
 * The aggregate is computed on read here; pg reads the trigger-maintained
 * app_user columns — same numbers, see migration 0070's header.
 */
// Same id scheme as pg.
import { uuidv7 } from '../db/uuidv7.js';

/** reviewId -> review row. */
const reviews = new Map();

/** Strictly increasing ISO timestamps, so newest-first ordering never ties. */
let lastMs = 0;
// Nudged forward on same-ms calls.
const nowIso = () => new Date((lastMs = Math.max(Date.now(), lastMs + 1))).toISOString();

/** Detached copy so callers cannot mutate the store. */
const copy = (r) => ({ ...r });

export async function createReview({ bookingId, reviewerId, revieweeId, rating, body }) {
  // uq_review_once: one review per (booking, reviewer).
  for (const r of reviews.values()) {
    if (r.bookingId === bookingId && r.reviewerId === reviewerId) {
      throw Object.assign(new Error('uq_review_once'), { code: '23505', constraint: 'uq_review_once' });
    }
  }
  // Public by default, as the column DEFAULT is.
  const row = { id: uuidv7(), bookingId, reviewerId, revieweeId, rating, body: body ?? null, isPublic: true, createdAt: nowIso() };
  reviews.set(row.id, row);
  return copy(row);
}

export async function listForBooking(bookingId) {
  // At most two (one per side); oldest first reads like a conversation.
  return [...reviews.values()].filter((r) => r.bookingId === bookingId)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).map(copy);
}

/** A user's public reviews, newest first, plus the aggregate. */
export async function listForUser(userId, { page, size }) {
  // Same partial predicate as ix_review_reviewee: public only.
  const mine = [...reviews.values()].filter((r) => r.revieweeId === userId && r.isPublic)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  // Exactly the trigger's maths: round(avg, 2), NULL when none.
  const ratingCount = mine.length;
  const ratingAvg = ratingCount ? Math.round((mine.reduce((s, r) => s + r.rating, 0) / ratingCount) * 100) / 100 : null;
  return { rows: mine.slice(page * size, page * size + size).map(copy), total: ratingCount, ratingAvg, ratingCount };
}

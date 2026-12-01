/**
 * backend/src/repositories/reviewRepository.js — picks the pg or memory
 * review store, keyed off the same selection as every other repository.
 */
// Single source of "which store is live".
import { activeRepository } from './userRepository.js';

// Chosen once at import.
const implementation = await (activeRepository === 'pg'
  ? import('./reviewRepository.pg.js')
  : import('./reviewRepository.memory.js'));

/** createReview({bookingId, reviewerId, revieweeId, rating, body}) -> review. 23505 uq_review_once on duplicate. */
export const createReview = implementation.createReview;
/** listForBooking(bookingId) -> reviews (both sides, at most two). */
export const listForBooking = implementation.listForBooking;
/** listForUser(userId, {page, size}) -> { rows, total, ratingAvg, ratingCount }. */
export const listForUser = implementation.listForUser;

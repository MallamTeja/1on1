/**
 * backend/src/routes/reviews.js — review a completed session; read reviews.
 * Mounted at /api (server.js, peer1:wave7 block):
 *   POST /api/bookings/:id/reviews   either party, COMPLETED bookings only
 *   GET  /api/bookings/:id/reviews   either party: the (at most two) reviews
 *   GET  /api/users/:userId/reviews  public: PageResponse + ratingAvg/ratingCount
 *
 * SPEC: 1on1_sb ReviewController (GET /api/users/{userId}/reviews, donor
 * ReviewResponse shape). The donor never built CREATE; designed here:
 *   - only a party to the booking may review, only once it is COMPLETED
 *     (non-party 403, wrong status 409 — never a silent no-op);
 *   - the reviewee is ALWAYS the other party, derived from the booking;
 *   - one review per (booking, reviewer), enforced by uq_review_once;
 *   - NO editing. A review is a record of a finished session; an edit path
 *     would need an update trigger branch, a window rule and an "edited" flag,
 *     for a feature nobody has asked for. Add it when someone does.
 */
// Express 5 Router.
import { Router } from 'express';
// Writes and booking-scoped reads need a session.
import { requireAuth } from '../middleware/requireAuth.js';
// Intentional, user-safe failures.
import { HttpError, badRequest } from '../lib/httpError.js';
// Storage.
import * as reviewsRepo from '../repositories/reviewRepository.js';
import * as bookingsRepo from '../repositories/bookingRepository.js';
// Unknown-user check for the public list.
import * as profiles from '../repositories/profileRepository.js';
// Shared helpers from the sessions wave.
import { parseId, textField, paging, pageOf, optionalAuth } from './offerings.js';

export const reviewsRouter = Router();

/** Review row -> the donor ReviewResponse, exactly. */
const toResponse = (r) => ({
  id: r.id, bookingId: r.bookingId, reviewerId: r.reviewerId, revieweeId: r.revieweeId,
  rating: r.rating, body: r.body, isPublic: r.isPublic, createdAt: r.createdAt,
});

/** The booking, if the caller is a party; 404 missing, 403 stranger. */
async function partyBooking(req) {
  const b = await bookingsRepo.findBooking(parseId(req.params.id));
  if (!b) throw new HttpError(404, 'Booking not found');
  // Explicit 403, never a silent no-op, per the wave brief.
  if (b.providerId !== req.user.id && b.requesterId !== req.user.id) {
    throw new HttpError(403, 'Only the two people in this session can review it.');
  }
  return b;
}

// POST /api/bookings/:id/reviews — leave a review of the other party.
reviewsRouter.post('/bookings/:id/reviews', requireAuth, async (req, res) => {
  const b = await partyBooking(req);
  // Only a session that actually happened can be reviewed.
  if (b.status !== 'COMPLETED') throw new HttpError(409, 'You can review a session once it is completed.');
  const body = req.body ?? {};
  // Integer 1-5; ck_review_rating is the backstop, this is the friendly 400.
  if (!Number.isInteger(body.rating) || body.rating < 1 || body.rating > 5) {
    throw badRequest('rating must be a whole number from 1 to 5.');
  }
  // Derived, never trusted from the client: you review the OTHER party.
  const revieweeId = b.providerId === req.user.id ? b.requesterId : b.providerId;
  const review = await reviewsRepo.createReview({
    bookingId: b.id, reviewerId: req.user.id, revieweeId, rating: body.rating,
    // Same cap as ck_review_body_len.
    body: textField(body, 'body', 2000) ?? null,
  }).catch((err) => {
    // uq_review_once: the DB decided this is a second review (also covers a
    // double-click race that no pre-check could).
    if (err?.code === '23505' && err.constraint === 'uq_review_once') {
      throw new HttpError(409, 'You have already reviewed this session.', { cause: err });
    }
    throw err;
  });
  // No notification: 1on1_sb's NotificationType has no review type and the
  // notification CHECK admits only those names. Proposed: NEW_REVIEW (peer 2).
  res.status(201).json(toResponse(review));
});

// GET /api/bookings/:id/reviews — the session's reviews, parties only. The
// Sessions page uses it to decide whether to show "Leave a review".
reviewsRouter.get('/bookings/:id/reviews', requireAuth, async (req, res) => {
  const b = await partyBooking(req);
  res.json({ content: (await reviewsRepo.listForBooking(b.id)).map(toResponse) });
});

// GET /api/users/:userId/reviews — public profile reviews + aggregate.
reviewsRouter.get('/users/:userId/reviews', optionalAuth, async (req, res) => {
  const userId = parseId(req.params.userId, 'userId');
  // Unknown user is 404, as the donor's profile endpoints are.
  if (!(await profiles.findProfile(userId))) throw new HttpError(404, 'User not found');
  const pg = paging(req.query);
  const { rows, total, ratingAvg, ratingCount } = await reviewsRepo.listForUser(userId, pg);
  // Donor PageResponse, plus the aggregate so one call can render a header.
  res.json({ ...pageOf(rows.map(toResponse), total, pg), ratingAvg, ratingCount });
});

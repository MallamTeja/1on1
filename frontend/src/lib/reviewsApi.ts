/**
 * Booking reviews client (wave 7).
 *
 * CONTRACT
 *   POST /api/bookings/:id/reviews {rating 1-5, body? ≤2000} → 201 ReviewResponse.
 *     409 = booking not COMPLETED or you already reviewed it; 403 = not a party;
 *     400 = bad rating. The reviewee is always the other party, derived
 *     server-side, so the client never names who is being reviewed.
 *   GET  /api/bookings/:id/reviews → { content: ReviewResponse[] } (≤2, parties only).
 *   Reviews cannot be edited, by design: there is no PATCH here on purpose.
 *
 * The per-user listing (GET /api/users/:id/reviews) stays in features/profile/api.ts,
 * next to the only component that renders it.
 */
// Shared senders: the 401 refresh-retry and ApiError mapping live behind them.
import { get, post } from "./usersApi";
// One ReviewResponse for the whole app: the profile feature already mirrors the
// server DTO, and a second copy here would drift from it.
import type { ReviewResponse } from "../features/profile/types";

// Re-exported so booking code imports reviews from one module.
export type { ReviewResponse };

/** What a reviewer sends; body is optional (a rating-only review is valid). */
export type CreateReviewRequest = {
  // Integer 1-5; the server 400s anything else.
  rating: number;
  // Omitted when blank, so the server stores null rather than "".
  body?: string;
};

/** POST /api/bookings/:id/reviews → 201 with the stored review. */
export function createReview(bookingId: string, input: CreateReviewRequest) {
  // Encoded so the id stays one path segment.
  return post(`/api/bookings/${encodeURIComponent(bookingId)}/reviews`, input) as Promise<ReviewResponse>;
}

/** GET /api/bookings/:id/reviews — both parties' reviews of this one booking. */
export function fetchBookingReviews(bookingId: string) {
  // Encoded so the id stays one path segment.
  return get(`/api/bookings/${encodeURIComponent(bookingId)}/reviews`) as Promise<{ content: ReviewResponse[] }>;
}

/**
 * =============================================================================
 * backend/src/services/meetings.js — meeting-room domain rules
 * =============================================================================
 *
 *   await createMeetingForBooking(bookingId)   // -> { meetingId }
 *
 * CONTRACT (peer 1's bookings flow calls this on ACCEPTED):
 *   * IDEMPOTENT: one room per booking, enforced by uq_meeting_booking (pg) /
 *     a Map (memory). Calling twice — a retried accept, accept after a
 *     reschedule — returns the same meetingId.
 *   * Throws only for a caller bug: a malformed id or a booking that does not
 *     exist (HttpError 404, so a route can let it propagate). It does NOT
 *     check the booking's status: the caller decides when a room is due.
 *
 * Also the single definition of "who may be in this room" (isParticipant),
 * used by the REST routes and the Socket.IO join handler alike, so the HTTP
 * and realtime paths cannot disagree about membership.
 * =============================================================================
 */
// Deliberate HTTP errors, so a route caller can surface them as-is.
import { HttpError } from '../lib/httpError.js';
// Booking lookup (read-only use of peer 1's facade).
import { findBooking } from '../repositories/bookingRepository.js';
// The meeting store seam.
import * as meetings from '../repositories/meetingRepository.js';

/**
 * Booking statuses whose room may exist and be used. ONE list, imported by the
 * REST lookup and the Socket.IO join handler, so they cannot drift apart.
 * Cancelled, rejected, completed and no-show bookings close the room.
 */
export const JOINABLE_BOOKING_STATUSES = Object.freeze(new Set(['ACCEPTED', 'RESCHEDULED', 'IN_PROGRESS']));

/** UUID shape check before any query. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Create (or return) the booking's meeting room. See the header. */
export async function createMeetingForBooking(bookingId) {
  // A non-UUID would be a pg 22P02; reject it as the caller bug it is.
  if (typeof bookingId !== 'string' || !UUID_RE.test(bookingId)) throw new HttpError(400, 'bookingId must be a UUID.');
  // Normalised so the memory double's Map keys match pg's uuid equality.
  const id = bookingId.toLowerCase();
  // The FK would catch a missing booking in pg; checking first gives both
  // stores the same clear error.
  if (!(await findBooking(id))) throw new HttpError(404, 'Booking not found');
  // Insert-or-get.
  return { meetingId: await meetings.createForBooking(id) };
}

/**
 * True when userId is the booking's requester or provider. THE membership
 * rule: REST reads, socket join and signaling relay all call this.
 */
export function isParticipant(meeting, userId) {
  // Both sides of the booking; nobody else, whatever they know about the id.
  return Boolean(meeting && userId && (meeting.requesterId === userId || meeting.providerId === userId));
}

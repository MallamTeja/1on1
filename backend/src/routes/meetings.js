/**
 * backend/src/routes/meetings.js — the meeting room's REST side.
 *
 *   GET /api/meetings/:id/participants          who may be in the room      participant only
 *   GET /api/meetings/:id/join                  ICE servers + who is present participant only
 *   GET /api/meetings/:id/messages?cursor&size  chat history, newest first   participant only
 *
 * SPEC: 1on1_sb MeetingController (participants, join). New: chat history —
 * sb persisted chat but never served it, so a reconnect lost the scrollback.
 * Non-participant and missing meeting both answer 404 "Meeting not found"
 * (sb's own rule), so meeting ids cannot be probed.
 *
 * The REST /join is NOT the security gate: the Socket.IO 'meeting:join'
 * handler re-checks membership itself (src/realtime/meetingSocket.js).
 */
// Router mounted at /api/meetings.
import { Router } from 'express';
// Every route is participant-only, so all need a session.
import { requireAuth } from '../middleware/requireAuth.js';
// Deliberate errors + async forwarding.
import { HttpError, badRequest, asyncHandler } from '../lib/httpError.js';
// Membership rule shared with the socket layer; room creation for the lookup.
import { JOINABLE_BOOKING_STATUSES, createMeetingForBooking, isParticipant } from '../services/meetings.js';
// Booking lookup for ?bookingId= (read-only use of peer 1's facade).
import { findBooking } from '../repositories/bookingRepository.js';

// Meeting lookup + chat history.
import * as meetingsRepo from '../repositories/meetingRepository.js';
// Participant display names.
import { findProfile } from '../repositories/profileRepository.js';
// Live presence for /join.
import { presentParticipants } from '../realtime/meetingSocket.js';
// Same opaque keyset cursor + size clamp as feed and notifications.
import { decodeCursor, encodeCursor, parseSize } from './feed.js';

// Named export like the other routers.
export const meetingsRouter = Router();
// One guard for the whole router.
meetingsRouter.use(requireAuth);

/** UUID shape check before any query. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * STUN only — PRD: no TURN server yet. Configurable without a deploy via
 * MEETING_ICE_SERVERS (comma-separated). Without TURN, peers behind symmetric
 * NAT (many mobile carriers, strict corporate networks) cannot connect; the
 * UI's TURN-failure notice covers that case.
 */
const ICE_SERVERS = (process.env.MEETING_ICE_SERVERS ?? 'stun:stun.l.google.com:19302')
  // Split, trim, drop empties.
  .split(',').map((s) => s.trim()).filter(Boolean);

/** Load the meeting if the caller is a participant, else 404. */
async function meetingFor(req) {
  // Malformed id: 400 before any query.
  if (!UUID_RE.test(req.params.id)) throw badRequest("Parameter 'id' has the wrong format.");
  const meeting = await meetingsRepo.findMeeting(req.params.id.toLowerCase());
  // Missing or not yours: the same answer.
  if (!meeting || !isParticipant(meeting, req.user.id)) throw new HttpError(404, 'Meeting not found');
  return meeting;
}

/**
 * GET /api/meetings?bookingId=<uuid> -> { meetingId }
 *
 * How a booking page (peer 1's /sessions) finds its room link: the accept hook
 * creates the room but its return value never reaches the client. Participant
 * only (404 otherwise, no probing). SELF-HEALING: createMeetingForBooking() is
 * idempotent, so if the accept-time hook ever failed, the first lookup creates
 * the room — but only while the booking is in a joinable status.
 */
meetingsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    // One bookingId, UUID-shaped; arrays from repeated params are refused.
    const raw = req.query.bookingId;
    if (typeof raw !== 'string' || !UUID_RE.test(raw)) throw badRequest('bookingId must be a UUID.');
    const bookingId = raw.toLowerCase();
    // Booking parties decide access, exactly as for the room itself.
    const booking = await findBooking(bookingId);
    if (!booking || !isParticipant(booking, req.user.id)) throw new HttpError(404, 'Meeting not found');
    // No room for bookings that never were, or no longer are, on.
    if (!JOINABLE_BOOKING_STATUSES.has(booking.status)) throw new HttpError(404, 'Meeting not found');
    // Insert-or-get: returns the hook's room, or heals a missing one.
    res.json(await createMeetingForBooking(bookingId));
  })
);

meetingsRouter.get(
  '/:id/participants',
  asyncHandler(async (req, res) => {
    const meeting = await meetingFor(req);
    // The two booking parties, in the donor's MeetingParticipant shape.
    const people = await Promise.all([meeting.providerId, meeting.requesterId].map(async (userId) => {
      // Live name; a deleted account still yields a row.
      const p = await findProfile(userId);
      return { userId, fullName: p?.fullName ?? 'Participant' };
    }));
    res.json(people);
  })
);

meetingsRouter.get(
  '/:id/join',
  asyncHandler(async (req, res) => {
    const meeting = await meetingFor(req);
    // The donor's join response: ICE config + who is already in (not the caller).
    res.json({
      meetingId: meeting.id,
      iceServers: ICE_SERVERS,
      existingParticipants: presentParticipants(meeting.id).filter((p) => p.userId !== req.user.id),
    });
  })
);

meetingsRouter.get(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const meeting = await meetingFor(req);
    // Validate paging before the query.
    const cursor = decodeCursor(req.query.cursor);
    const size = parseSize(req.query.size);
    const { content, next } = await meetingsRepo.listMessages({ meetingId: meeting.id, cursor, limit: size });
    // Strip the internal keyset field; same envelope as feed/notifications.
    res.json({
      content: content.map(({ cursorTs: _c, ...m }) => m),
      size, hasNext: next !== null, nextCursor: encodeCursor(next),
    });
  })
);

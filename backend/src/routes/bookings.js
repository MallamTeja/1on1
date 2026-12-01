/**
 * backend/src/routes/bookings.js — request a session, move it through its
 * states, read it back. Mounted at /api (server.js, peer1:wave4 block):
 *   POST /api/offerings/:offeringId/bookings
 *   POST /api/bookings/:id/{accept|reject|reschedule|confirm-reschedule|start|complete|no-show|cancel}
 *   GET  /api/bookings/me?role=requester|provider&status=&page&size
 *   GET  /api/bookings/:id
 *
 * SPEC: 1on1_sb SessionBookingController/Service — same paths, bodies and
 * BookingResponse names, plus `payment` and `cancellation` objects and the
 * /cancel endpoint the donor deferred.
 *
 * WHO DECIDES WHAT
 *   lib/sessionRules.js  the transition table + money maths (pure)
 *   this file            who may act, request validation, building the write
 *   bookingRepository    one atomic write per transition; the schema's
 *                        exclusion constraints make a double-accept impossible
 *   services/payments.js the one payment seam (mock today)
 *   services/notify.js   peer 2's notifications; never throws into us
 */
// Express 5 Router (async errors propagate natively).
import { Router } from 'express';
// Every booking route needs a signed-in user.
import { requireAuth } from '../middleware/requireAuth.js';
// Intentional, user-safe failures.
import { HttpError, badRequest } from '../lib/httpError.js';
// Storage.
import * as bookingsRepo from '../repositories/bookingRepository.js';
import * as offeringsRepo from '../repositories/offeringRepository.js';
// Shared request helpers, slot generation and DB-error mapping.
import { parseId, textField, isoField, paging, pageOf, summaryLoader, mapDbError, slotsFor } from './offerings.js';
// The state machine, cancellation maths and the no-show grace window.
import { ACTIONS, canTransition, cancellationQuote, noShowQuote, NO_SHOW_GRACE_MINUTES, START_EARLY_JOIN_MINUTES } from '../lib/sessionRules.js';
// Peer 2's meeting service (wave 5): idempotent, keyed on booking_id.
import { createMeetingForBooking } from '../services/meetings.js';
// The one payment seam.
import * as payments from '../services/payments.js';
// Peer 2's notifier: logs and swallows its own failures (contract).
import { notify } from '../services/notify.js';

export const bookingsRouter = Router();

// Every route below is authenticated (donor: only offering reads are public).
bookingsRouter.use(['/offerings/:offeringId/bookings', '/bookings'], requireAuth);

const MAX_PREFERRED_SLOTS = 5;
const bookingNotFound = () => new HttpError(404, 'Booking not found');

/**
 * HOOK — meeting room on ACCEPTED (both first accept and confirm-reschedule
 * land in ACCEPTED). 1on1_sb never created a room: a known gap, closed here.
 * The meeting table keys on booking_id, so the booking stores no copy of the
 * meeting id (it could only drift); the id is returned on this response.
 * Returns the meetingId, or null when creation failed.
 */
export async function onBookingAccepted(booking) {
  try {
    // Idempotent (UNIQUE booking_id): a re-accept returns the same meeting.
    const { meetingId } = await createMeetingForBooking(booking.id);
    return meetingId;
  } catch (err) {
    // The booking IS accepted (committed); a room failure must not turn that
    // into an error response. Logged; the next accept/confirm retries it.
    console.error('[bookings] createMeetingForBooking failed for', booking.id, err);
    return null;
  }
}

/**
 * SEAM — evidence for a no-show claim. Today the server cannot know who joined
 * the meeting, so every claim is 'UNVERIFIED' and its refund is recorded as
 * PENDING rather than paid out. The meeting-room wave records attendance;
 * it plugs in here (e.g. "provider never joined meeting X" -> 'CONFIRMED'),
 * and only then does a no-show refund settle automatically.
 */
export async function noShowEvidence(booking, party) {
  // Both arguments are what a real check will need; unused until attendance exists.
  void booking; void party;
  return 'UNVERIFIED';
}

/** booking + party cards -> donor BookingResponse (+ payment, cancellation). */
async function toBookingResponse(b, summary) {
  // Both cards in parallel; the loader dedupes repeated users.
  const [provider, requester] = await Promise.all([summary(b.providerId), summary(b.requesterId)]);
  return {
    id: b.id, offeringId: b.offeringId, provider, requester, status: b.status,
    scheduledStartAt: b.scheduledStartAt, scheduledEndAt: b.scheduledEndAt,
    title: b.titleSnapshot, durationMinutes: b.durationMinutes, priceAmount: b.priceAmount,
    currency: b.currency, maxParticipants: b.maxParticipants, cancellationPolicyId: b.cancellationPolicyId,
    seatsTaken: b.seatsTaken, requesterNote: b.requesterNote, providerNote: b.providerNote,
    rescheduleCount: b.rescheduleCount,
    // Pending proposal (RESCHEDULED only); scheduled* above stay the agreed time.
    proposedStartAt: b.proposedStartAt ?? null, proposedEndAt: b.proposedEndAt ?? null, proposedBy: b.proposedBy ?? null,
    // Donor: always present, priority ascending.
    preferredSlots: b.slots.map((s) => ({ id: s.id, startAt: s.startAt, endAt: s.endAt, priority: s.priority, chosen: s.chosen })),
    requestedAt: b.requestedAt, acceptedAt: b.acceptedAt, rejectedAt: b.rejectedAt,
    startedAt: b.startedAt, endedAt: b.endedAt, cancelledAt: b.cancelledAt,
    createdAt: b.createdAt, updatedAt: b.updatedAt,
    // Allowlisted payment fields; no payer/payee ids (the cards carry those).
    payment: b.payment ? {
      status: b.payment.status, amount: b.payment.amount, refundedAmount: b.payment.refundedAmount,
      // Claimed but not yet settled (no-show awaiting evidence).
      pendingRefundAmount: b.payment.pendingRefundAmount ?? 0,
      currency: b.payment.currency, method: b.payment.method, paidAt: b.payment.paidAt,
    } : null,
    cancellation: b.cancellation ? {
      actorRole: b.cancellation.actorRole, feeAmount: b.cancellation.feeAmount,
      refundAmount: b.cancellation.refundAmount, ruleLabel: b.cancellation.ruleLabel,
      cancelledAt: b.cancellation.cancelledAt, reason: b.cancellation.reason ?? null,
    } : null,
  };
}

/** Notify the OTHER party of a transition. notify() never throws (contract). */
function tellCounterpart(b, actorId, type) {
  // The recipient is whoever did not act.
  const recipientId = actorId === b.providerId ? b.requesterId : b.providerId;
  // Fire-and-forget would hide failures from tests; awaiting is cheap and
  // notify() already swallows its own errors.
  return notify({ recipientId, type, actorId, entityType: 'BOOKING', entityId: b.id });
}

/* --------------------------------------------------------------- request */

// POST /api/offerings/:offeringId/bookings — requester asks for a session.
bookingsRouter.post('/offerings/:offeringId/bookings', async (req, res) => {
  const o = await offeringsRepo.findOffering(parseId(req.params.offeringId, 'offeringId'));
  if (!o) throw new HttpError(404, 'Offering not found');
  // Donor messages, verbatim.
  if (o.status !== 'PUBLISHED') throw new HttpError(409, 'That offering is not open for booking');
  if (o.providerId === req.user.id) throw badRequest('You cannot book your own session.');
  // ponytail: GROUP offerings need seat accounting on ONE shared booking
  // (data model §7 "capacity, not overlap"); until that lands, refuse rather
  // than let the provider-overlap constraint block a second participant.
  if (o.format === 'GROUP') throw new HttpError(409, 'Group sessions cannot be booked yet.');

  const body = req.body ?? {};
  const list = body.preferredSlots;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_PREFERRED_SLOTS) {
    throw badRequest(`preferredSlots must have 1 to ${MAX_PREFERRED_SLOTS} entries.`);
  }
  // Parse + the donor's shape rules: unique priorities, unique times, one #1.
  const slots = list.map((s) => {
    if (!s || !Number.isInteger(s.priority) || s.priority < 1 || s.priority > MAX_PREFERRED_SLOTS) {
      throw badRequest('Each preferred slot needs a priority from 1 to 5.');
    }
    const startAt = isoField(s.startAt, 'startAt');
    // End is computed from the offering, never trusted from the client.
    return { priority: s.priority, startAt, endAt: new Date(Date.parse(startAt) + o.durationMinutes * 60_000).toISOString() };
  });
  if (new Set(slots.map((s) => s.priority)).size !== slots.length) throw badRequest('Preferred slot priorities must be unique.');
  if (new Set(slots.map((s) => s.startAt)).size !== slots.length) throw badRequest('Preferred slot times must be unique.');
  if (!slots.some((s) => s.priority === 1)) throw badRequest('Exactly one preferred slot must have priority 1.');

  // PRD §12: "the requester selects a preferred slot from AVAILABLE times".
  // Each start must be one the server itself would offer right now (min
  // notice, availability, exceptions, existing sessions all applied).
  const now = Date.now();
  const starts = slots.map((s) => Date.parse(s.startAt));
  const offered = await slotsFor(o, Math.min(...starts), Math.max(...starts) + o.durationMinutes * 60_000, now);
  const offeredSet = new Set(offered.map((s) => s.startAt));
  if (!slots.every((s) => offeredSet.has(s.startAt))) {
    throw new HttpError(409, 'One of those times is no longer available. Pick from the open times.');
  }

  // The booking window is the priority-1 slot (donor behaviour).
  const first = slots.find((s) => s.priority === 1);
  const nowIso = new Date(now).toISOString();
  // The payment seam: mock charge, PAID immediately (PRD §14).
  const charged = payments.charge({ amount: o.priceAmount, nowIso });
  const b = await bookingsRepo.createBooking({
    booking: {
      offeringId: o.id, providerId: o.providerId, requesterId: req.user.id,
      scheduledStartAt: first.startAt, scheduledEndAt: first.endAt,
      // Snapshots: later offering edits never change this booking's terms.
      titleSnapshot: o.title, durationMinutes: o.durationMinutes, priceAmount: o.priceAmount,
      currency: o.currency, maxParticipants: o.maxParticipants, cancellationPolicyId: o.cancellationPolicyId,
      requesterNote: textField(body, 'requesterNote', 5000) ?? null,
    },
    slots,
    payment: { payerId: req.user.id, payeeId: o.providerId, amount: o.priceAmount, currency: o.currency, ...charged },
    history: { actorId: req.user.id, actorRole: 'REQUESTER', reason: null },
  }).catch(mapDbError);
  await tellCounterpart(b, req.user.id, 'SESSION_REQUESTED');
  res.status(201).location(`/api/bookings/${b.id}`).json(await toBookingResponse(b, summaryLoader()));
});

/* ----------------------------------------------------------------- reads */

// GET /api/bookings/me — must be registered before /bookings/:id.
bookingsRouter.get('/bookings/me', async (req, res) => {
  // Donor: role required, case-insensitive, else 400.
  const role = String(req.query.role ?? '').toLowerCase();
  if (role !== 'requester' && role !== 'provider') throw badRequest("role must be 'requester' or 'provider'.");
  // Optional status filter, validated against the table's keys.
  const status = req.query.status ? String(req.query.status).toUpperCase() : undefined;
  if (status && !(status in { REQUESTED: 1, ACCEPTED: 1, REJECTED: 1, RESCHEDULED: 1, CANCELLED: 1, IN_PROGRESS: 1, COMPLETED: 1, NO_SHOW: 1 })) {
    throw badRequest('Unknown status.');
  }
  const pg = paging(req.query);
  const { rows, total } = await bookingsRepo.listBookings({ userId: req.user.id, role, status, ...pg });
  const summary = summaryLoader();
  res.json(pageOf(await Promise.all(rows.map((b) => toBookingResponse(b, summary))), total, pg));
});

/** Load a booking the caller is party to; 404 missing, 403 stranger. */
async function partyBooking(req) {
  const b = await bookingsRepo.findBooking(parseId(req.params.id));
  if (!b) throw bookingNotFound();
  // Donor: non-party gets 403 (the booking's existence is not secret to them
  // only in the sense that ids are unguessable UUIDv7 + auth is required).
  if (b.providerId !== req.user.id && b.requesterId !== req.user.id) {
    throw new HttpError(403, 'You are not part of this booking.');
  }
  return b;
}

// GET /api/bookings/:id — either party.
bookingsRouter.get('/bookings/:id', async (req, res) => {
  res.json(await toBookingResponse(await partyBooking(req), summaryLoader()));
});

/* ----------------------------------------------------------- transitions */

// Notification type per resulting status; IN_PROGRESS / NO_SHOW are silent
// (donor behaviour — both parties are in the meeting by then).
const NOTIFY_ON = {
  ACCEPTED: 'SESSION_ACCEPTED', REJECTED: 'SESSION_REJECTED', RESCHEDULED: 'SESSION_RESCHEDULED',
  CANCELLED: 'SESSION_CANCELLED', COMPLETED: 'SESSION_COMPLETED',
};

// POST /api/bookings/:id/:action — the ONLY way a booking's status changes.
bookingsRouter.post('/bookings/:id/:action', async (req, res, next) => {
  // Unknown action: not ours — fall through so a later router (reviews.js
  // owns POST /bookings/:id/reviews) can claim it, else the 404 fallback.
  const action = ACTIONS[req.params.action];
  if (!action) return next();
  const b = await partyBooking(req);
  // Which side the caller is on.
  const role = b.providerId === req.user.id ? 'PROVIDER' : 'REQUESTER';
  // Side rule from the table (donor message).
  if (action.side !== 'EITHER' && action.side !== role) {
    throw new HttpError(403, `Only the ${action.side.toLowerCase()} can ${req.params.action} this booking.`);
  }
  // The transition table, narrowed by the action's own `from` list (see
  // ACTIONS): illegal moves are 409, never silently ignored.
  if (!canTransition(b.status, action.to) || (action.from && !action.from.includes(b.status))) {
    throw new HttpError(409, `Cannot move a booking from ${b.status} to ${action.to}`);
  }

  const body = req.body ?? {};
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  // The write we will hand the repository; filled per action below.
  const t = {
    id: b.id, from: b.status, to: action.to, set: {},
    history: { actorId: req.user.id, actorRole: role, reason: null },
  };
  // Amount actually captured, the base for every refund.
  const paid = b.payment && ['PAID', 'PARTIALLY_REFUNDED'].includes(b.payment.status) ? b.payment.amount - b.payment.refundedAmount : 0;
  /** Attach a simulated refund through the payment seam. */
  const withRefund = (amount, reason, { pending = false } = {}) => {
    // Nothing to return, or nothing was paid: no refund row (ck_refund_amount > 0).
    if (!(amount > 0) || !b.payment) return;
    // `pending` records the refund without moving money (unverified claim).
    const r = payments.refund({ paymentAmount: b.payment.amount, alreadyRefunded: b.payment.refundedAmount, refundAmount: amount, nowIso, pending });
    t.refund = { paymentId: b.payment.id, amount, currency: b.currency, reason, ...r };
  };

  switch (req.params.action) {
    case 'accept': {
      // Optional: accept one of the requester's other preferred times.
      if (body.chosenSlotId !== undefined && body.chosenSlotId !== null) {
        const slotId = parseId(body.chosenSlotId, 'chosenSlotId');
        const slot = b.slots.find((s) => s.id === slotId);
        if (!slot) throw badRequest('chosenSlotId is not one of this booking\'s preferred slots.');
        // The booking moves to that window; the exclusion constraint checks it.
        Object.assign(t.set, { scheduledStartAt: slot.startAt, scheduledEndAt: slot.endAt });
        t.chosenSlotId = slotId;
      }
      t.set.acceptedAt = nowIso;
      break;
    }
    case 'reject': {
      t.history.reason = textField(body, 'reason', 2000) ?? null;
      t.set.rejectedAt = nowIso;
      // A rejected paid request is refunded in full.
      withRefund(paid, 'PROVIDER_REJECTED');
      break;
    }
    case 'reschedule': {
      const startAt = isoField(body.newStartAt, 'newStartAt');
      // The offering supplies availability, notice and buffer for validation.
      const o = await offeringsRepo.findOffering(b.offeringId);
      if (!o) throw new HttpError(409, 'This session can no longer be rescheduled.');
      // Same rule as the original request: only a time the generator would
      // offer right now (availability, exceptions, notice, other sessions).
      // Note this booking's own agreed window is still busy, so the proposal
      // cannot overlap it — a reschedule is a move, not an extension.
      const offered = await slotsFor({ ...o, durationMinutes: b.durationMinutes }, Date.parse(startAt), Date.parse(startAt) + b.durationMinutes * 60_000, now);
      if (!offered.some((s) => s.startAt === startAt)) {
        throw new HttpError(409, 'That time is not available. Pick one of the open times.');
      }
      // A PROPOSAL only: scheduled_* keep the agreed time, so the cancel fee
      // and no-show grace can never be computed from an unagreed date.
      Object.assign(t.set, {
        proposedStartAt: startAt,
        // Duration is the booking's snapshot, not the offering's current one.
        proposedEndAt: new Date(Date.parse(startAt) + b.durationMinutes * 60_000).toISOString(),
        proposedBy: req.user.id,
      });
      break;
    }
    case 'confirm-reschedule': {
      // The proposer cannot confirm their own new time (donor rule), read
      // straight off the proposal rather than reconstructed from history.
      if (b.proposedBy === req.user.id) throw new HttpError(403, 'The other party has to confirm the new time');
      // The proposal becomes the agreed time; the exclusion constraints check
      // the new window on this very UPDATE (ACCEPTED is a live status).
      Object.assign(t.set, {
        scheduledStartAt: b.proposedStartAt, scheduledEndAt: b.proposedEndAt,
        proposedStartAt: null, proposedEndAt: null, proposedBy: null,
        acceptedAt: nowIso,
      });
      // Counted when a reschedule actually happens, not when one is floated.
      t.incrementReschedule = true;
      break;
    }
    case 'reject-reschedule': {
      // Declined (counterparty) or withdrawn (proposer): drop the proposal; the
      // agreed time and accepted_at stand as they were. History records who.
      Object.assign(t.set, { proposedStartAt: null, proposedEndAt: null, proposedBy: null });
      t.history.reason = b.proposedBy === req.user.id ? 'Reschedule withdrawn' : 'Reschedule declined';
      break;
    }
    case 'start': {
      // Only near the AGREED time: a session cannot start hours early.
      if (now < Date.parse(b.scheduledStartAt) - START_EARLY_JOIN_MINUTES * 60_000) {
        throw new HttpError(409, `A session can be started from ${START_EARLY_JOIN_MINUTES} minutes before its start time.`);
      }
      t.set.startedAt = nowIso;
      break;
    }
    case 'complete': {
      // Only after the agreed start: completing early would unlock reviews
      // for a session that never happened. EITHER party may complete (donor
      // semantics, kept on purpose): with this gate an early complete is
      // impossible, and provider-only would let a provider who never presses
      // "complete" block the requester's review indefinitely.
      if (now < Date.parse(b.scheduledStartAt)) {
        throw new HttpError(409, 'A session can be completed once it has started.');
      }
      t.set.endedAt = nowIso;
      break;
    }
    case 'no-show': {
      // (1) Only after the start + grace: before that nobody has failed to show.
      if (now < Date.parse(b.scheduledStartAt) + NO_SHOW_GRACE_MINUTES * 60_000) {
        throw new HttpError(409, `A no-show can be reported ${NO_SHOW_GRACE_MINUTES} minutes after the session starts.`);
      }
      // (2) You can only report the OTHER party, so the party comes from the
      // caller's role, never from the body. A body that still names a party is
      // accepted only if it agrees; naming yourself is a 400.
      const party = role === 'PROVIDER' ? 'REQUESTER' : 'PROVIDER';
      if (body.noShowParty !== undefined && body.noShowParty !== party) {
        throw badRequest('You can only report the other party as a no-show.');
      }
      t.history.reason = `No-show by ${party}`;
      const policy = await offeringsRepo.findPolicy(b.cancellationPolicyId);
      const { refundAmount } = noShowQuote({ party, paidAmount: paid, noShowRefundPct: policy?.noShowRefundPct ?? 0 });
      // (3) A claim, not a fact: settle only when the evidence seam confirms it.
      const evidence = await noShowEvidence(b, party);
      withRefund(refundAmount, 'NO_SHOW', { pending: evidence !== 'CONFIRMED' });
      break;
    }
    case 'cancel': {
      const reason = textField(body, 'reason', 2000) ?? null;
      t.history.reason = reason;
      t.set.cancelledAt = nowIso;
      // The booking's FROZEN policy: the terms agreed at request time.
      const policy = await offeringsRepo.findPolicy(b.cancellationPolicyId);
      const q = cancellationQuote({ status: b.status, side: role, paidAmount: paid, scheduledStartAt: b.scheduledStartAt, nowMs: now, rules: policy?.rules ?? [] });
      // PRD §15 "store" list, one row per cancellation.
      t.cancellation = {
        cancelledBy: req.user.id, actorRole: role, hoursBefore: q.hoursBefore,
        originalAmount: paid, feeAmount: q.feeAmount, refundAmount: q.refundAmount,
        currency: b.currency, policyId: b.cancellationPolicyId, ruleId: q.ruleId, ruleLabel: q.ruleLabel, reason,
      };
      withRefund(q.refundAmount, role === 'PROVIDER' ? 'PROVIDER_CANCELLED' : 'REQUESTER_CANCELLED');
      break;
    }
  }

  // One atomic write. 23P01 (double-accept / overlapping reschedule) -> 409.
  const updated = await bookingsRepo.transition(t).catch(mapDbError);
  // null: the status changed under us (a concurrent transition won).
  if (!updated) throw new HttpError(409, 'This booking was just changed by someone else. Reload and try again.');
  // Post-commit side effects. The meeting id rides on this response only.
  const meetingId = action.to === 'ACCEPTED' ? await onBookingAccepted(updated) : undefined;
  if (NOTIFY_ON[action.to]) await tellCounterpart(updated, req.user.id, NOTIFY_ON[action.to]);
  res.json({ ...(await toBookingResponse(updated, summaryLoader())), ...(meetingId ? { meetingId } : {}) });
});

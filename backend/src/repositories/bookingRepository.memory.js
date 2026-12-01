/**
 * backend/src/repositories/bookingRepository.memory.js — test double for
 * bookings, preferred slots, status history, payments, refunds and
 * cancellations. Same API and shapes as ./bookingRepository.pg.js.
 *
 * It emulates the three race guards of migration 0030 by NAME
 * (uq_booking_live_request, ex_booking_provider_no_overlap,
 * ex_booking_requester_no_overlap), throwing pg-shaped errors, so the route's
 * 409 mapping is exercised hermetically. Atomic because no function awaits
 * between its check and its write.
 */
// Same id scheme as pg.
import { uuidv7 } from '../db/uuidv7.js';
// Statuses that reserve a time window — one definition for both stores.
import { LIVE_STATUSES } from '../lib/sessionRules.js';

/** bookingId -> booking row (slots, payment, cancellation, history inline). */
const bookings = new Map();

/** Strictly increasing ISO timestamps (ties would make ordering flaky). */
let lastMs = 0;
// Nudged forward on same-ms calls.
const nowIso = () => new Date((lastMs = Math.max(Date.now(), lastMs + 1))).toISOString();

/** Same three fields the route reads off a node-postgres error. */
const pgLikeError = (code, constraint) => Object.assign(new Error(constraint), { code, constraint });

/** Public shape: everything except the internal history array. */
function view(b) {
  // Miss -> null.
  if (!b) return null;
  // Deep copy so callers cannot mutate the store.
  const { history, ...rest } = structuredClone(b);
  // Slots by priority, the order the UI lists them.
  rest.slots.sort((x, y) => x.priority - y.priority);
  return rest;
}

/** Half-open overlap of two ISO windows (ISO strings compare chronologically). */
const overlaps = (a, b) => a.scheduledStartAt < b.scheduledEndAt && b.scheduledStartAt < a.scheduledEndAt;

/** Emulate both GiST exclusion constraints for `b` entering a live status. */
function assertNoOverlap(b, nextWindow) {
  // The window the booking WILL have after this write.
  const w = { ...b, ...nextWindow };
  for (const o of bookings.values()) {
    // Only other live bookings participate, exactly like the WHERE clause.
    if (o.id === b.id || !LIVE_STATUSES.includes(o.status) || !overlaps(o, w)) continue;
    // Provider double-booked: the race the whole design exists to stop.
    if (o.providerId === w.providerId) throw pgLikeError('23P01', 'ex_booking_provider_no_overlap');
    // Requester in two sessions at once.
    if (o.requesterId === w.requesterId) throw pgLikeError('23P01', 'ex_booking_requester_no_overlap');
  }
}

/**
 * Insert a booking with its slots, payment and first history row.
 * input: { booking: {...}, slots: [{startAt,endAt,priority}], payment: {...}, history: {...} }
 */
export async function createBooking({ booking, slots, payment, history }) {
  // uq_booking_live_request: same offering + requester + start while live.
  for (const o of bookings.values()) {
    if (o.offeringId === booking.offeringId && o.requesterId === booking.requesterId
      && o.scheduledStartAt === booking.scheduledStartAt
      && ['REQUESTED', ...LIVE_STATUSES].includes(o.status)) {
      throw pgLikeError('23505', 'uq_booking_live_request');
    }
  }
  // One instant for every DEFAULT now() column, as one INSERT would give.
  const at = nowIso();
  const id = uuidv7();
  // Column defaults from migration 0030 first, then the caller's values.
  const row = {
    id, status: 'REQUESTED', seatsTaken: 0, providerNote: null,
    // No pending reschedule proposal on creation (column defaults NULL).
    proposedStartAt: null, proposedEndAt: null, proposedBy: null,
    rescheduleCount: 0, requestedAt: at, acceptedAt: null, rejectedAt: null, startedAt: null,
    endedAt: null, cancelledAt: null, createdAt: at, updatedAt: at, ...booking,
    slots: slots.map((s) => ({ id: uuidv7(), chosen: false, ...s })),
    payment: payment ? { id: uuidv7(), bookingId: id, refundedAmount: 0, pendingRefundAmount: 0, createdAt: at, ...payment } : null,
    cancellation: null,
    history: [{ ...history, fromStatus: null, toStatus: 'REQUESTED', createdAt: at }],
  };
  // Store and return the public view.
  bookings.set(id, row);
  return view(row);
}

export async function findBooking(id) {
  // Miss -> null -> 404.
  return view(bookings.get(id));
}

/** A user's bookings on one side, newest scheduled first. -> { rows, total } */
export async function listBookings({ userId, role, status, page, size }) {
  // role is 'requester' | 'provider'; the route validated it.
  const key = role === 'provider' ? 'providerId' : 'requesterId';
  // Same filter as the pg WHERE.
  const all = [...bookings.values()].filter((b) => b[key] === userId && (!status || b.status === status));
  // Donor order: scheduledStartAt DESC.
  all.sort((a, b) => (a.scheduledStartAt < b.scheduledStartAt ? 1 : -1));
  return { rows: all.slice(page * size, page * size + size).map(view), total: all.length };
}

/** Provider's live windows overlapping [fromIso, toIso) — slot generation. */
export async function busyWindows(providerId, fromIso, toIso) {
  // Only bookings that actually reserve time.
  return [...bookings.values()]
    .filter((b) => b.providerId === providerId && LIVE_STATUSES.includes(b.status)
      && b.scheduledEndAt > fromIso && b.scheduledStartAt < toIso)
    .map((b) => ({ startAt: b.scheduledStartAt, endAt: b.scheduledEndAt }));
}

/** Number of bookings ever made on an offering (OfferingResponse.bookingCount). */
export async function countForOffering(offeringId) {
  // Every booking counts, whatever its outcome — it is demand, not revenue.
  let n = 0;
  for (const b of bookings.values()) if (b.offeringId === offeringId) n++;
  return n;
}

/** Latest history row that moved the booking INTO `toStatus`, or null. */
export async function lastTransitionTo(id, toStatus) {
  // Missing booking -> nothing to find.
  const b = bookings.get(id);
  if (!b) return null;
  // Walk backwards: the newest matching row wins.
  for (let i = b.history.length - 1; i >= 0; i--) if (b.history[i].toStatus === toStatus) return { ...b.history[i] };
  return null;
}

/**
 * Apply one state transition atomically. Returns the updated booking, or null
 * when the booking is no longer in `from` (someone else moved it first).
 *
 * t: { id, from, to, set: {column fields}, incrementReschedule?, chosenSlotId?,
 *      history: {actorId, actorRole, reason}, cancellation?, refund? }
 */
export async function transition(t) {
  // Compare-and-set, the memory form of UPDATE ... WHERE status = $from.
  const b = bookings.get(t.id);
  if (!b || b.status !== t.from) return null;
  // Entering a live status re-checks the exclusion constraints first, so a
  // rejected write leaves the row untouched (pg rolls back the same way).
  if (LIVE_STATUSES.includes(t.to)) assertNoOverlap(b, { ...t.set, status: t.to });
  // The chosen slot must belong to this booking (pg: WHERE booking_id = $).
  if (t.chosenSlotId && !b.slots.some((s) => s.id === t.chosenSlotId)) return null;
  const at = nowIso();
  // Status + milestone columns + the bump of updated_at.
  Object.assign(b, t.set, { status: t.to, updatedAt: at });
  // Reschedule counter is an increment, not a value the caller computes.
  if (t.incrementReschedule) b.rescheduleCount += 1;
  // Mark the accepted slot (uq_pref_slot_chosen: only one).
  if (t.chosenSlotId) for (const s of b.slots) s.chosen = s.id === t.chosenSlotId;
  // History in the same "transaction".
  b.history.push({ ...t.history, fromStatus: t.from, toStatus: t.to, createdAt: at });
  // Cancellation audit row (PK = booking: once only).
  if (t.cancellation) b.cancellation = { ...t.cancellation, cancelledAt: at };
  // Simulated refund: update the payment the way pg's UPDATE payment does.
  if (t.refund && b.payment) {
    // Only a settled refund moves money; a PENDING claim leaves the payment
    // as it is (same rule as the pg UPDATE payment branch).
    if (t.refund.refundStatus === 'COMPLETED') {
      Object.assign(b.payment, { status: t.refund.paymentStatus, refundedAmount: t.refund.refundedAmount });
    } else {
      // Mirrors pg's summed PENDING refunds per payment.
      b.payment.pendingRefundAmount = (b.payment.pendingRefundAmount ?? 0) + t.refund.amount;
    }
    // The refund rows themselves, for parity with the refund table.
    b.payment.refunds = [...(b.payment.refunds ?? []), { id: uuidv7(), amount: t.refund.amount, reason: t.refund.reason, status: t.refund.refundStatus, processedAt: t.refund.processedAt }];
  }
  return view(b);
}

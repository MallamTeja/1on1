/**
 * backend/src/lib/sessionRules.js — the booking state machine and the
 * cancellation money maths. Pure: the routes decide, the repositories store.
 *
 * PRD §11: "the server must be the source of truth for state transitions".
 * The table below is the ONE place transitions are defined; the routes ask it,
 * and anything it does not list is a 409. Same table as 1on1_sb
 * SessionBookingService (lines 72-83), plus CANCELLED from REQUESTED/ACCEPTED/
 * RESCHEDULED/IN_PROGRESS wired to a real endpoint (the donor had no /cancel).
 */

/** from -> set of legal next statuses. Terminal statuses map to nothing. */
export const TRANSITIONS = Object.freeze({
  REQUESTED:   ['ACCEPTED', 'REJECTED', 'CANCELLED'],
  ACCEPTED:    ['IN_PROGRESS', 'RESCHEDULED', 'CANCELLED', 'NO_SHOW'],
  RESCHEDULED: ['ACCEPTED', 'IN_PROGRESS', 'CANCELLED', 'NO_SHOW'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED'],
  REJECTED:    [],
  CANCELLED:   [],
  COMPLETED:   [],
  NO_SHOW:     [],
});

/**
 * Who may trigger each action, and which status it moves to. The action name
 * is the URL segment (POST /api/bookings/:id/<action>).
 * `side`: 'PROVIDER' | 'REQUESTER' | 'EITHER'.
 */
// `from` (optional) narrows an action below what TRANSITIONS allows. Needed
// because several actions share a target: REQUESTED->ACCEPTED and
// RESCHEDULED->ACCEPTED are both legal moves, but only `accept` may make the
// first and only the reschedule actions the second. Without `from`, a requester
// could call confirm-reschedule on a REQUESTED booking and accept it
// themselves, and a provider could `accept` over their own pending proposal.
export const ACTIONS = Object.freeze({
  accept:               { to: 'ACCEPTED',    side: 'PROVIDER', from: ['REQUESTED'] },
  reject:               { to: 'REJECTED',    side: 'PROVIDER' },
  // Proposes a new time; scheduled_* keep the agreed one until confirmed.
  reschedule:           { to: 'RESCHEDULED', side: 'EITHER',   from: ['ACCEPTED'] },
  // Non-proposer agrees: the proposal becomes the agreed time (route checks
  // "not the proposer" on top of this).
  'confirm-reschedule': { to: 'ACCEPTED',    side: 'EITHER',   from: ['RESCHEDULED'] },
  // Counterparty declines or proposer withdraws: proposal dropped, the agreed
  // time stands unchanged.
  'reject-reschedule':  { to: 'ACCEPTED',    side: 'EITHER',   from: ['RESCHEDULED'] },
  start:                { to: 'IN_PROGRESS', side: 'PROVIDER' },
  complete:             { to: 'COMPLETED',   side: 'EITHER' },
  'no-show':            { to: 'NO_SHOW',     side: 'EITHER' },
  cancel:               { to: 'CANCELLED',   side: 'EITHER' },
});

/** True when `from -> to` is in the table. */
export function canTransition(from, to) {
  // Unknown `from` (should not happen; CHECK constraint) reads as terminal.
  return (TRANSITIONS[from] ?? []).includes(to);
}

/**
 * A no-show can only be reported this long AFTER the scheduled start. Before
 * that, "they didn't show" is not yet true — and allowing it early let a
 * requester claim a provider no-show and take a 100% refund before the session
 * even began (security review, 2026-12-01).
 */
export const NO_SHOW_GRACE_MINUTES = 15;

/**
 * `start` is allowed from this many minutes BEFORE the agreed start (people
 * join a call a little early), and `complete` only once the agreed start has
 * passed. Without these gates either party could mark a session COMPLETED
 * before it happened — which unlocks reviews and settles state early
 * (security review, 2026-12-01).
 */
export const START_EARLY_JOIN_MINUTES = 10;

/** Statuses during which the provider/requester time window is reserved. */
export const LIVE_STATUSES = Object.freeze(['ACCEPTED', 'RESCHEDULED', 'IN_PROGRESS']);

/** Round to 2 decimals the way money columns store it (half away from zero). */
export function money(n) {
  // Work in paise to avoid binary-float drift (0.1 + 0.2), then back.
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Pick the cancellation rule for this cancel. Rules: {id, cancelledBy,
 * minHoursBefore, feePercent, label}. The chosen rule is the one for this side
 * with the LARGEST minHoursBefore that is <= hoursBefore — so the bands need
 * no upper bound and cannot leave a gap.
 */
export function pickRule(rules, side, hoursBefore) {
  // Negative (already started) behaves like "0 hours before": the last band.
  const h = Math.max(0, hoursBefore);
  // Only this side's bands, whose lower edge has been reached.
  const eligible = rules.filter((r) => r.cancelledBy === side && Number(r.minHoursBefore) <= h);
  // Largest lower edge wins; null when the policy has no band for this side.
  return eligible.sort((a, b) => Number(b.minHoursBefore) - Number(a.minHoursBefore))[0] ?? null;
}

/**
 * Compute what a cancellation costs. Returns the booking_cancellation fields.
 *
 * Special cases before the policy bands:
 *   - Nothing was paid (free, or no live payment): fee 0, refund 0.
 *   - Cancelled while still REQUESTED (never accepted): full refund. The
 *     provider never committed the slot, so the requester loses nothing.
 */
export function cancellationQuote({ status, side, paidAmount, scheduledStartAt, nowMs, rules }) {
  // Hours left before the session, used for the band and stored for audit.
  const hoursBefore = (Date.parse(scheduledStartAt) - nowMs) / 3_600_000;
  // Stored with 2 decimals; keep the same rounding here.
  const hours = money(hoursBefore);
  // Free session or nothing captured: no money moves either way.
  if (!(paidAmount > 0)) {
    return { hoursBefore: hours, feeAmount: 0, refundAmount: 0, ruleId: null, ruleLabel: 'No payment to refund' };
  }
  // A request that was never accepted refunds in full regardless of timing.
  if (status === 'REQUESTED') {
    return { hoursBefore: hours, feeAmount: 0, refundAmount: money(paidAmount), ruleId: null, ruleLabel: 'Cancelled before acceptance: full refund' };
  }
  // The policy band for this side and timing.
  const rule = pickRule(rules, side, hoursBefore);
  // No band configured for this side: refuse to invent a fee — full refund.
  if (!rule) {
    return { hoursBefore: hours, feeAmount: 0, refundAmount: money(paidAmount), ruleId: null, ruleLabel: 'No matching policy rule: full refund' };
  }
  // Fee first, refund as the exact remainder, so fee + refund == paid always
  // (the ck_cancel_money constraint) — computing both from % could drift a paisa.
  const feeAmount = money(paidAmount * Number(rule.feePercent) / 100);
  // Remainder, re-rounded to kill float noise.
  const refundAmount = money(paidAmount - feeAmount);
  // Rule id + label are copied onto the audit row.
  return { hoursBefore: hours, feeAmount, refundAmount, ruleId: rule.id, ruleLabel: rule.label };
}

/** Refund for a no-show: provider no-show refunds fully; requester per policy. */
export function noShowQuote({ party, paidAmount, noShowRefundPct }) {
  // Nothing paid, nothing to return.
  if (!(paidAmount > 0)) return { refundAmount: 0 };
  // The provider did not turn up: the requester is owed everything.
  if (party === 'PROVIDER') return { refundAmount: money(paidAmount) };
  // The requester did not turn up: the policy's flat no-show percentage.
  return { refundAmount: money(paidAmount * Number(noShowRefundPct) / 100) };
}

// Ported from 1on1_sb; 1on1 expectations include "cancel" on every open status.
// Self-check for the action matrix. Run: `node src/features/sessions/bookingView.check.ts`
// (Node 24 strips the types). No test runner is installed and the fan-out rules
// forbid new deps, so this throws on the first mismatch and exits non-zero.
// The `.ts` extension is what Node needs; tsconfig allows it (allowImportingTsExtensions).
import { actionsFor } from "./bookingView.ts";
// Type-only, erased before Node runs the file.
// 1on1: BookingStatus lives in sessionsApi (type-only, erased before Node runs).
import type { BookingStatus } from "../../lib/sessionsApi";
// Type-only, erased before Node runs the file.
import type { BookingResponseFull } from "./types";

// Fixed ids so the expectations below read as provider/requester/stranger.
const PROVIDER = "p-1";
// The other party.
const REQUESTER = "r-1";
// Fixed clock: the no-show gate compares against scheduledStartAt.
const NOW = Date.parse("2026-11-10T12:00:00Z");

/** Smallest booking the rules read; the cast skips fields they never touch. */
function booking(status: BookingStatus, startAt: string, proposedBy: string | null = null): BookingResponseFull {
  // Only ids, status, start time and the proposer feed actionsFor.
  return {
    // Wave 7: decides confirm+decline (counterparty) vs withdraw (proposer).
    proposedBy,
    // Both sides need an id for sideOf.
    provider: { id: PROVIDER },
    // Both sides need an id for sideOf.
    requester: { id: REQUESTER },
    // The state-machine input.
    status,
    // The no-show time-gate input.
    scheduledStartAt: startAt,
  } as unknown as BookingResponseFull;
}

// One hour before NOW: the session was due, so no-show becomes reportable.
const PAST = "2026-11-10T11:00:00Z";
// One day after NOW: no-show stays hidden.
const FUTURE = "2026-11-11T12:00:00Z";
// Started 5 min ago: inside the 15-min grace, so the server would 409 a no-show.
const IN_GRACE = new Date(NOW - 5 * 60_000).toISOString();
// Started 16 min ago: grace over, no-show is reportable.
const AFTER_GRACE = new Date(NOW - 16 * 60_000).toISOString();
// Starts in 5 min: inside the 10-min early-join window, so start is allowed.
const SOON = new Date(NOW + 5 * 60_000).toISOString();
// Starts in 15 min: before the early-join window, so start would 409.
const NOT_YET = new Date(NOW + 15 * 60_000).toISOString();

// [status, start, viewer, expected, proposedBy?] — each row is one server rule pinned.
const cases: [BookingStatus, string, string, string, (string | null)?][] = [
  // Only the provider answers a request.
  ["REQUESTED", FUTURE, PROVIDER, "accept,reject,cancel"],
  // 1on1: the requester can withdraw a pending request.
  ["REQUESTED", FUTURE, REQUESTER, "cancel"],
  // A day early: no start (START_EARLY_JOIN_MINUTES gate), no no-show yet.
  ["ACCEPTED", FUTURE, PROVIDER, "reschedule,cancel"],
  // 15 min early: still outside the 10-min window.
  ["ACCEPTED", NOT_YET, PROVIDER, "reschedule,cancel"],
  // 5 min early: start offered.
  ["ACCEPTED", SOON, PROVIDER, "start,reschedule,cancel"],
  // Requester cannot start (requireProviderIs).
  ["ACCEPTED", FUTURE, REQUESTER, "reschedule,cancel"],
  // After the start time either side may report a no-show.
  ["ACCEPTED", PAST, REQUESTER, "reschedule,no-show,cancel"],
  // NO_SHOW_GRACE_MINUTES: start+5min is still inside the grace, no no-show yet.
  ["ACCEPTED", IN_GRACE, REQUESTER, "reschedule,cancel"],
  // start+16min: grace over, no-show offered.
  ["ACCEPTED", AFTER_GRACE, REQUESTER, "reschedule,no-show,cancel"],
  // RESCHEDULED -> RESCHEDULED is not in LEGAL_TRANSITIONS, so no second proposal.
  // Wave 7: the requester proposed, so the provider accepts or declines it.
  ["RESCHEDULED", FUTURE, PROVIDER, "confirm-reschedule,reject-reschedule,cancel", REQUESTER],
  // Wave 7: the proposer may only withdraw (confirm would 403).
  ["RESCHEDULED", FUTURE, REQUESTER, "reject-reschedule,cancel", REQUESTER],
  // Wave 7: provider as proposer loses confirm; start comes back inside the window.
  ["RESCHEDULED", SOON, PROVIDER, "start,reject-reschedule,cancel", PROVIDER],
  // Counterparty requester after the agreed start: answer plus no-show.
  ["RESCHEDULED", PAST, REQUESTER, "confirm-reschedule,reject-reschedule,no-show,cancel", PROVIDER],
  // Pre-wave-7 server (no proposedBy): both answers shown, server 403 backstops.
  ["RESCHEDULED", PAST, REQUESTER, "confirm-reschedule,reject-reschedule,no-show,cancel", null],
  // Either party ends a live session once its agreed start has passed.
  ["IN_PROGRESS", PAST, REQUESTER, "complete,cancel"],
  // Started early (inside the window) but before the agreed time: no complete yet.
  ["IN_PROGRESS", SOON, REQUESTER, "cancel"],
  // Terminal states offer nothing.
  ["COMPLETED", PAST, PROVIDER, ""],
  // Terminal states offer nothing.
  ["NO_SHOW", PAST, REQUESTER, ""],
  // 1on1: a cancelled booking is terminal too.
  ["CANCELLED", PAST, PROVIDER, ""],
  // A stranger never gets actions, whatever the status.
  ["ACCEPTED", PAST, "someone-else", ""],
];

// Walk every row and fail loudly on the first drift from the server rules.
for (const [status, start, viewer, expected, proposedBy = null] of cases) {
  // Joined string makes the failure message readable at a glance.
  const actual = actionsFor(booking(status, start, proposedBy), viewer, NOW).join(",");
  // Throwing gives a non-zero exit, which is what a check needs.
  if (actual !== expected) {
    // Name the row (proposer included) so the fix is obvious.
    throw new Error(`${status} as ${viewer} @ ${start} (proposedBy ${proposedBy}): expected "${expected}", got "${actual}"`);
  }
}

// Success line so a green run is visibly distinct from no run.
console.log(`bookingView.check: ${cases.length} cases passed`);

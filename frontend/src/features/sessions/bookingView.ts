// Ported from 1on1_sb features/sessions/bookingView.ts; 1on1 adds "cancel" and
// moves the shared types to lib/sessionsApi + lib/usersApi.
// Type-only imports: erased at runtime, which keeps this file runnable under
// plain `node` for bookingView.check.ts with no test framework installed.
// 1on1: BookingStatus lives in sessionsApi (lib/types.ts is auth-only).
import type { BookingStatus } from "../../lib/sessionsApi";
// 1on1: UserSummary lives in usersApi.
import type { UserSummary } from "../../lib/usersApi";
// Feature DTOs this view logic reads.
import type { BookingAction, BookingResponseFull, BookingSide } from "./types";

/**
 * Minutes after the agreed start before a no-show may be reported. Mirrors
 * NO_SHOW_GRACE_MINUTES in backend/src/lib/sessionRules.js — change both
 * together, or the button shows while the server still answers 409.
 */
export const NO_SHOW_GRACE_MINUTES = 15;

/**
 * Minutes before the agreed start from which `start` is allowed. Mirrors
 * START_EARLY_JOIN_MINUTES in backend/src/lib/sessionRules.js (change both
 * together); `complete` additionally needs the agreed start to have passed.
 */
export const START_EARLY_JOIN_MINUTES = 10;

/**
 * Which side of a booking the viewer sits on. Null for a stranger — the API
 * never returns someone else's booking, but a null here keeps a mismatched
 * auth state from rendering actions the server would 403.
 */
export function sideOf(booking: BookingResponseFull, viewerId: string): BookingSide | null {
  // Provider checked first: it gates the most actions.
  if (booking.provider.id === viewerId) return "provider";
  // Requester is the only other party SessionBookingService.requireParty allows.
  if (booking.requester.id === viewerId) return "requester";
  // Anyone else: show the booking read-only.
  return null;
}

/** The person on the other side — the name every list row leads with. */
export function counterpartOf(booking: BookingResponseFull, side: BookingSide): UserSummary {
  // A provider looks at who asked; a requester looks at who they booked.
  return side === "provider" ? booking.requester : booking.provider;
}

/**
 * Actions the server would accept right now for this viewer. Mirrors
 * SessionBookingService: LEGAL_TRANSITIONS (lines 72-83) for the status gate,
 * requireProviderIs for accept/reject/start, requireParty for the rest.
 * Keep in step with that file — bookingView.check.ts pins the matrix.
 */
export function actionsFor(
  // The booking as last read from the server.
  booking: BookingResponseFull,
  // The signed-in user's id, from useAuth().
  viewerId: string,
  // Injectable clock so the check file can test the no-show time gate.
  now: number = Date.now(),
): BookingAction[] {
  // Strangers get nothing; requireParty would 403 every call.
  const side = sideOf(booking, viewerId);
  // Early return keeps the switch below about status only.
  if (side === null) return [];
  // accept / reject / start are provider-only (requireProviderIs).
  const provider = side === "provider";
  // Server-gated: a no-show is reportable only NO_SHOW_GRACE_MINUTES after the
  // agreed start (409 before then), so the button appears at the same moment.
  const due = now >= Date.parse(booking.scheduledStartAt) + NO_SHOW_GRACE_MINUTES * 60_000;
  // Shared tail for both "agreed time" statuses below.
  const noShow: BookingAction[] = due ? ["no-show"] : [];
  // Server-gated like no-show: start from START_EARLY_JOIN_MINUTES before the
  // agreed time, complete only after it — never a button that is a sure 409.
  const startAt = Date.parse(booking.scheduledStartAt);
  // Provider-only, and only inside the early-join window.
  const start: BookingAction[] = provider && now >= startAt - START_EARLY_JOIN_MINUTES * 60_000 ? ["start"] : [];
  // Either party, once the session has actually begun.
  const complete: BookingAction[] = now >= startAt ? ["complete"] : [];
  // 1on1: either party may cancel any open booking; last so it never leads the row.
  const cancel: BookingAction[] = ["cancel"];
  // Status decides which transitions are legal at all.
  switch (booking.status) {
    // REQUESTED -> ACCEPTED | REJECTED | CANCELLED (POST /api/bookings/:id/cancel).
    case "REQUESTED":
      // The provider answers; either party may cancel (the requester withdraws).
      return [...(provider ? (["accept", "reject"] as const) : []), ...cancel];
    // ACCEPTED -> IN_PROGRESS | RESCHEDULED | NO_SHOW.
    case "ACCEPTED":
      // Either party may propose a new time; only the provider opens the room.
      return [...start, "reschedule", ...noShow, ...cancel];
    // RESCHEDULED -> ACCEPTED | IN_PROGRESS | NO_SHOW. Not RESCHEDULED again:
    // a second proposal 409s until the first is confirmed or rejected.
    case "RESCHEDULED": {
      // Wave 7: proposedBy names the proposer. A missing value (pre-wave-7
      // server) reads as "not me", so the server's 403 stays the backstop.
      const proposer = booking.proposedBy != null && booking.proposedBy === viewerId;
      // Proposer may only withdraw; the counterparty accepts or declines.
      const answer: BookingAction[] = proposer ? ["reject-reschedule"] : ["confirm-reschedule", "reject-reschedule"];
      // start stays provider-only and runs at the agreed time, so it keeps its slot.
      return [...start, ...answer, ...noShow, ...cancel];
    }
    // IN_PROGRESS -> COMPLETED; the service lets either party end it.
    case "IN_PROGRESS":
      // 1on1: cancel is built, so a live session can also be called off.
      return [...complete, ...cancel];
    // REJECTED, CANCELLED, COMPLETED, NO_SHOW are terminal: empty sets.
    default:
      // Nothing left to do with a closed booking.
      return [];
  }
}

/** Human status text + the ui-pill tone that index.css already defines. */
export const STATUS_VIEW: Record<BookingStatus, { label: string; tone: "confirmed" | "pending" | "plain" }> = {
  // Waiting on the provider — clay "pending" tone, same as the old mock.
  REQUESTED: { label: "Requested", tone: "pending" },
  // A time both sides agreed — spruce "confirmed" tone.
  ACCEPTED: { label: "Confirmed", tone: "confirmed" },
  // A proposed time nobody has confirmed yet is still pending.
  RESCHEDULED: { label: "New time proposed", tone: "pending" },
  // Live right now — reads as confirmed.
  IN_PROGRESS: { label: "In progress", tone: "confirmed" },
  // Terminal states use the neutral pill so live ones stand out.
  COMPLETED: { label: "Completed", tone: "plain" },
  // "Declined" is the word the dashboard button uses for a reject.
  REJECTED: { label: "Declined", tone: "plain" },
  // 1on1: reached through POST /api/bookings/:id/cancel by either party.
  CANCELLED: { label: "Cancelled", tone: "plain" },
  // Which party missed it lives in history, not in this response.
  NO_SHOW: { label: "No-show", tone: "plain" },
};

/** The ui-pill class for a status — a string, so this file stays TSX-free. */
export function pillClass(status: BookingStatus): string {
  // Look up the tone once; "plain" maps to the bare neutral pill.
  const { tone } = STATUS_VIEW[status];
  // Only confirmed/pending have modifiers in index.css.
  return tone === "plain" ? "ui-pill" : `ui-pill ui-pill--${tone}`;
}

/** The SlotBlock stripe for a status: clay while pending, grey once closed. */
export function slotVariantOf(status: BookingStatus): "default" | "pending" | "muted" {
  // Same tone table as the pill, so the stripe and the pill never disagree.
  const { tone } = STATUS_VIEW[status];
  // Pending gets the clay stripe the old mock used for unconfirmed sessions.
  if (tone === "pending") return "pending";
  // Closed bookings recede so live ones lead the eye.
  if (tone === "plain") return "muted";
  // Confirmed / in progress keep the default spruce stripe.
  return "default";
}

/** "Today" / "Tomorrow" / "Sat 30 Aug", in the viewer's own time zone. */
export function formatDay(iso: string, now: Date = new Date()): string {
  // Instants arrive in UTC; Date renders them in the browser's zone.
  const day = new Date(iso);
  // Copy so moving the date doesn't mutate the caller's `now`.
  const tomorrow = new Date(now);
  // Calendar-day arithmetic; setDate handles month rollover.
  tomorrow.setDate(now.getDate() + 1);
  // toDateString compares calendar days and ignores the clock.
  if (day.toDateString() === now.toDateString()) return "Today";
  // Same check one day ahead.
  if (day.toDateString() === tomorrow.toDateString()) return "Tomorrow";
  // undefined locale = the viewer's own conventions for day/month order.
  return day.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

/** "19:00" — 12/24-hour follows the viewer's locale. */
export function formatTime(iso: string): string {
  // 2-digit keeps the slot edge's column width steady.
  return new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** "Free" or a locale currency string from the booking's own price snapshot. */
export function formatPrice(amount: number, currency: string): string {
  // BigDecimal 0 arrives as 0 — the product says "Free", not "₹0.00".
  if (amount === 0) return "Free";
  // Intl places the symbol and separators correctly for any ISO currency code.
  return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);
}

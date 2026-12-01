/**
 * Offerings, bookings and availability client, plus their wire types.
 *
 * WHY A SEPARATE MODULE
 *   In 1on1, ./api.ts and ./types.ts hold the auth surface only. The donor
 *   (1on1_sb lib/api.ts + lib/types.ts) kept OfferingResponse, BookingResponse,
 *   fetchUserOfferings and requestBooking there; they move here by name and
 *   shape so the ported pages only change their import path.
 *
 * CONTRACT
 *   backend routes for /api/offerings, /api/bookings and /api/availability
 *   (wave 2026-12-01). All times are ISO-8601 UTC strings; priceAmount is a
 *   JSON number. Transport (token, 401 refresh, ApiError) is usersApi's
 *   get/post/patch/del, which all delegate to api.ts's apiRequest.
 */
// Shared senders — reusing them keeps the 401 refresh in one place.
import { del, get, post, type PageResponse, type UserSummary } from "./usersApi";
// PUT is not exported by usersApi, so rules replacement goes to the core directly.
import { apiRequest } from "./api";

/* -------------------------------------------------------------------------- */
/* Enums — copied from 1on1_sb lib/types.ts.                                   */
/* -------------------------------------------------------------------------- */

/** ONE_ON_ONE forces maxParticipants = 1 server-side. */
export type OfferingFormat = "ONE_ON_ONE" | "GROUP";
/** DRAFT is never bookable; only PUBLISHED shows on a public profile. */
export type OfferingStatus = "DRAFT" | "PUBLISHED" | "PAUSED" | "ARCHIVED";
/** The booking state machine's nodes, spelled as the server sends them. */
export type BookingStatus =
  | "REQUESTED"
  | "ACCEPTED"
  | "REJECTED"
  | "RESCHEDULED"
  | "CANCELLED"
  | "IN_PROGRESS"
  | "COMPLETED"
  | "NO_SHOW";

/* -------------------------------------------------------------------------- */
/* Offerings                                                                   */
/* -------------------------------------------------------------------------- */

/** GET /api/offerings/:id and every offering list item. */
export type OfferingResponse = {
  id: string;
  provider: UserSummary;
  title: string;
  description: string | null;
  format: OfferingFormat;
  durationMinutes: number;
  priceAmount: number;
  currency: string;
  isFree: boolean;
  maxParticipants: number;
  requirements: string | null;
  // A uuid string in 1on1 (the donor's Java backend used a Long).
  cancellationPolicyId: string;
  minNoticeMinutes: number;
  bufferAfterMinutes: number;
  status: OfferingStatus;
  bookingCount: number;
  createdAt: string;
  updatedAt: string;
};

/** One bookable window, generated server-side from availability. */
export type Slot = { startAt: string; endAt: string };

/** Owner sees every status; anyone else sees PUBLISHED only (server-enforced). */
export function fetchUserOfferings(providerId: string, options: { page?: number; size?: number } = {}) {
  // Encoded so the id stays one path segment.
  return get(`/api/users/${encodeURIComponent(providerId)}/offerings`, {
    // 0-based, like the server.
    page: options.page ?? 0,
    // Server default page size.
    size: options.size ?? 20,
  }) as Promise<PageResponse<OfferingResponse>>;
}

/** GET /api/offerings/:id/slots — omitting from/to means "next 14 days" server-side. */
export function fetchOfferingSlots(offeringId: string, range: { from?: string; to?: string } = {}) {
  // get() drops undefined keys, so the server default applies when unset.
  return get(`/api/offerings/${encodeURIComponent(offeringId)}/slots`, range) as Promise<{ slots: Slot[] }>;
}

/* -------------------------------------------------------------------------- */
/* Bookings                                                                    */
/* -------------------------------------------------------------------------- */

/** Mock payment attached to a paid booking; null on free ones. */
export type BookingPayment = {
  // Open-ended on purpose: the contract lists "..." after the known values.
  status: "PENDING" | "PAID" | "REFUNDED" | "PARTIALLY_REFUNDED" | (string & {});
  amount: number;
  refundedAmount: number;
  // Claimed but unsettled (a no-show awaiting evidence); 0 otherwise.
  pendingRefundAmount: number;
  currency: string;
  // Only the mock provider exists; no card is ever charged.
  method: "MOCK";
  paidAt: string | null;
};

/** What the server decided when someone cancelled; null until then. */
export type BookingCancellation = {
  actorRole: string;
  feeAmount: number;
  refundAmount: number;
  ruleLabel: string;
  cancelledAt: string;
  reason: string | null;
};

/** The donor's narrow BookingResponse plus the 1on1 payment/cancellation blocks. */
export type BookingResponse = {
  id: string;
  offeringId: string;
  provider: UserSummary;
  requester: UserSummary;
  status: BookingStatus;
  scheduledStartAt: string;
  scheduledEndAt: string;
  title: string;
  durationMinutes: number;
  priceAmount: number;
  currency: string;
  maxParticipants: number;
  seatsTaken: number;
  requesterNote: string | null;
  providerNote: string | null;
  // No meetingRoomCode: the meeting table keys on booking_id; the id comes on
  // the accept response and from GET /api/meetings?bookingId (meetingApi.ts).
  meetingId?: string;
  rescheduleCount: number;
  // Wave 7: a reschedule is a proposal. While RESCHEDULED, scheduled* stay the
  // last agreed time and these hold the new one; null when nothing is pending.
  // Optional so a server from before wave 7 (no keys at all) still typechecks.
  proposedStartAt?: string | null;
  // End of the proposed window, server-derived from the offering duration.
  proposedEndAt?: string | null;
  // User id of whoever proposed: they may only withdraw, never confirm.
  proposedBy?: string | null;
  createdAt: string;
  updatedAt: string;
  // Optional here so a server that omits them still typechecks callers safely.
  payment?: BookingPayment | null;
  cancellation?: BookingCancellation | null;
};

/** POST /api/offerings/:id/bookings — 1-5 ranked slots, exactly one priority 1. */
export function requestBooking(
  offeringId: string,
  input: {
    preferredSlots: { startAt: string; priority: number }[];
    requesterNote?: string;
  },
) {
  // 201 with the created booking.
  return post(`/api/offerings/${encodeURIComponent(offeringId)}/bookings`, input) as Promise<BookingResponse>;
}

/* -------------------------------------------------------------------------- */
/* Availability (provider = signed-in user)                                    */
/* -------------------------------------------------------------------------- */

/** One weekly window; dayOfWeek 1 = Monday … 7 = Sunday (ISO). */
export type AvailabilityRule = {
  id: string;
  dayOfWeek: number;
  // "HH:MM" wall-clock time in `timezone`.
  startTime: string;
  endTime: string;
  // IANA name, so DST shifts are the server's job, not ours.
  timezone: string;
  slotIntervalMinutes: number;
  // null = applies to every offering.
  offeringId: string | null;
};

/** A rule as sent: id is server-assigned, interval and offering default. */
export type AvailabilityRuleInput = Omit<AvailabilityRule, "id" | "slotIntervalMinutes" | "offeringId"> & {
  slotIntervalMinutes?: number;
  offeringId?: string | null;
};

/** BLOCKED removes time from the weekly rules; EXTRA adds a one-off window. */
export type AvailabilityException = {
  id: string;
  kind: "BLOCKED" | "EXTRA";
  startAt: string;
  endAt: string;
  reason: string | null;
};

/** GET /api/availability/me — the whole weekly set plus one-off exceptions. */
export function fetchMyAvailability() {
  // One read feeds both editors on the Offerings page.
  return get("/api/availability/me") as Promise<{ rules: AvailabilityRule[]; exceptions: AvailabilityException[] }>;
}

/** PUT replaces the whole weekly set; overlapping rules answer 409. */
export function saveMyAvailabilityRules(rules: AvailabilityRuleInput[]) {
  // Straight to apiRequest: usersApi has no put() and is read-only for this parcel.
  return apiRequest("PUT", "/api/availability/me/rules", { rules }) as Promise<{ rules: AvailabilityRule[] }>;
}

/** POST one exception → 201 with the stored row. */
export function addMyAvailabilityException(input: Omit<AvailabilityException, "id" | "reason"> & { reason?: string }) {
  // The server validates startAt < endAt.
  return post("/api/availability/me/exceptions", input) as Promise<AvailabilityException>;
}

/** DELETE one exception → 204. */
export function deleteMyAvailabilityException(id: string) {
  // Encoded so the id stays one path segment.
  return del(`/api/availability/me/exceptions/${encodeURIComponent(id)}`);
}

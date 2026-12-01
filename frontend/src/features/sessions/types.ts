// Ported from 1on1_sb features/sessions/types.ts; cancel action added.
// The shared BookingResponse in lib/types.ts is peer 4's file and predates the
// booking pages, so it stops short of the full Java record. We extend it here
// rather than editing lib/types.ts (fan-out rules §2.1).
// 1on1: BookingResponse (with payment/cancellation) lives in lib/sessionsApi.
import type { BookingResponse } from "../../lib/sessionsApi";

/**
 * SessionBookingDtos.PreferredSlotResponse — one candidate time the requester
 * ranked. Field names copied from the Java record; Instants arrive as ISO strings.
 */
export type PreferredSlot = {
  // UUID the provider sends back as `chosenSlotId` to accept this exact time.
  id: string;
  // ISO instant; the client formats it in the viewer's own time zone.
  startAt: string;
  // Server-derived from the offering duration, never sent by a client.
  endAt: string;
  // 1 = the requester's first choice, which the booking is scheduled at by default.
  priority: number;
  // True once the provider accepted at this slot.
  chosen: boolean;
};

/**
 * The complete SessionBookingDtos.BookingResponse. Named "Full" so it never
 * reads as the same thing as lib/types' narrower `BookingResponse`.
 * `preferredSlots` is always present (empty list included) per the Java comment.
 */
export type BookingResponseFull = BookingResponse & {
  // Needed to let a provider accept at a time other than the first choice.
  preferredSlots: PreferredSlot[];
};

/** `?role=` values GET /api/bookings/me accepts — case-insensitive on the server. */
export type BookingSide = "requester" | "provider";

/** ActorRole minus SYSTEM: the server 400s a no-show not pinned on a person. */
export type NoShowParty = "REQUESTER" | "PROVIDER";

/**
 * The POST /api/bookings/{id}/<action> path segments, spelled exactly as
 * SessionBookingController maps them, so one wrapper can build every URL.
 * 1on1 adds `cancel` (either party; the server computes fee and refund).
 */
export type BookingAction =
  | "accept"
  | "reject"
  | "reschedule"
  | "confirm-reschedule"
  // Wave 7: decline (counterparty) or withdraw (proposer) a pending new time.
  | "reject-reschedule"
  | "start"
  | "complete"
  | "no-show"
  // 1on1: cancel exists in the Node backend.
  | "cancel";

/**
 * Request body per action, from the Java request records. `undefined` means
 * "send no body": accept/reject take `@RequestBody(required = false)` and the
 * rest take none, so an empty body is the documented default, not a hack.
 */
export type BookingActionBody = {
  // AcceptBookingRequest — omitted keeps the time the requester ranked first.
  accept: { chosenSlotId: string } | undefined;
  // RejectBookingRequest — reason optional, ≤2000 chars server-side.
  reject: { reason: string } | undefined;
  // RescheduleBookingRequest — @NotNull, so this one must always carry a body.
  // Wave 7: must be one of GET /api/offerings/:id/slots, else the server 409s.
  reschedule: { newStartAt: string };
  // No request record on the controller method: nothing to send.
  "confirm-reschedule": undefined;
  // Wave 7: no body — the server clears the proposal and keeps the agreed time.
  "reject-reschedule": undefined;
  // No request record: the provider identity comes from the token.
  start: undefined;
  // No request record: either party can complete.
  complete: undefined;
  // NoShowRequest — @NotNull ActorRole naming who failed to appear.
  "no-show": { noShowParty: NoShowParty };
  // 1on1: reason optional; undefined sends no body.
  cancel: { reason: string } | undefined;
};

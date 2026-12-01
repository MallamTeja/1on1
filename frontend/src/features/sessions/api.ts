// Ported from 1on1_sb features/sessions/api.ts; import paths changed.
// Shared helpers from lib/api.ts (exported by peer 4) — they own token headers
// and ApiError/NetworkError mapping, so this file only knows paths and shapes.
// 1on1: the shared senders live in usersApi (lib/api.ts is auth-only).
import { get, post } from "../../lib/usersApi";
// BookingStatus is the shared enum mirror; PageResponse is the Java envelope.
// 1on1: BookingStatus moved to sessionsApi, PageResponse to usersApi.
import type { BookingStatus } from "../../lib/sessionsApi";
// The paged envelope every list endpoint returns.
import type { PageResponse } from "../../lib/usersApi";
// Feature-local DTOs: the full booking record and per-action request bodies.
import type {
  BookingAction,
  BookingActionBody,
  BookingResponseFull,
  BookingSide,
} from "./types";

/**
 * GET /api/bookings/me — the caller's bookings from one side of the table.
 * Server sorts by scheduledStartAt DESC and ignores any client sort param
 * (SessionBookingService.listMine passes `unsorted(pageable)`).
 */
export function fetchMyBookings(
  // Required by the controller (@RequestParam String role) — 400 without it.
  role: BookingSide,
  // Optional filters; Spring's Pageable reads `page`/`size` off the query string.
  options: { status?: BookingStatus; page?: number; size?: number } = {},
) {
  // `get` drops undefined keys, so "all statuses" is the param's absence.
  return get("/api/bookings/me", {
    // Lower-case is fine: the service upper-cases it before matching ActorRole.
    role,
    // Omitted when undefined so the server takes the unfiltered query path.
    status: options.status,
    // Explicit defaults keep the request self-describing in network logs.
    page: options.page ?? 0,
    // Matches the controller's @PageableDefault(size = 20).
    size: options.size ?? 20,
  }) as Promise<PageResponse<BookingResponseFull>>;
}

/** GET /api/bookings/{id} — requester or provider only; anyone else gets 403. */
export function fetchBooking(id: string) {
  // A fresh read on demand, so a deep link or a stale list never drives an action.
  // Encoded so the id stays one path segment: a `/`, `?` or `#` can't reach another route.
  return get(`/api/bookings/${encodeURIComponent(id)}`) as Promise<BookingResponseFull>;
}

/**
 * POST /api/bookings/{id}/<action>. One wrapper for all seven transitions:
 * every endpoint returns the updated BookingResponse, and the generic ties
 * each action to its own body type so a wrong payload fails at compile time.
 */
export function transitionBooking<A extends BookingAction>(
  // The booking being moved through the state machine.
  id: string,
  // Doubles as the URL segment — the type lists exactly the mapped paths.
  action: A,
  // Typed per action from the Java request records (see BookingActionBody).
  body: BookingActionBody[A],
) {
  // `post` omits Content-Type and body when `body` is undefined.
  // id encoded to stay one segment; `action` is a typed literal, safe as-is.
  return post(`/api/bookings/${encodeURIComponent(id)}/${action}`, body) as Promise<BookingResponseFull>;
}

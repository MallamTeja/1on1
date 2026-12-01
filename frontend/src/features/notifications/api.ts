/**
 * Endpoint wrappers for backend/.../controller/NotificationController.java.
 * Lives in the feature folder (fan-out rules §2.1) so lib/api.ts stays the
 * shared transport, not a catalogue of every endpoint.
 */
// Shared helpers carry the auth header, cookie and ApiError/NetworkError mapping, so this file stays pure path + shape.
// usersApi: the app-wide get/post over apiRequest (lib/api exports apiRequest only).
import { get, post } from "../../lib/usersApi";
// Local DTO shapes for this feature only.
// NotificationPage: 1on1's keyset envelope (no page numbers, so no PageResponse).
import type { MarkAllReadResponse, NotificationPage, NotificationResponse } from "./types";

// GET /api/notifications — keyset page, newest first; size defaults to 20 server-side.
export function fetchNotifications(options: { cursor?: string | null; size?: number } = {}) {
  // 1on1 pages by keyset: no page number, an opaque cursor (undefined = first page).
  return get("/api/notifications", {
    cursor: options.cursor ?? undefined,
    size: options.size ?? 20,
  }) as Promise<NotificationPage>;
}

// POST /api/notifications/{id}/read — idempotent server-side, so a double tap is a 200, not an error to handle.
export function markNotificationRead(id: string) {
  // encodeURIComponent keeps a malformed id from reshaping the path; the server answers the updated row.
  return post(`/api/notifications/${encodeURIComponent(id)}/read`) as Promise<NotificationResponse>;
}

// POST /api/notifications/read-all — flips every unread row for the caller, including pages not loaded yet.
export function markAllNotificationsRead() {
  // No body: the caller is the scope, taken from the JWT, never from the client.
  return post("/api/notifications/read-all") as Promise<MarkAllReadResponse>;
}

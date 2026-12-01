/**
 * Ported from 1on1_sb features/offerings/api.ts; only the import paths changed.
 * Endpoint wrappers for backend/.../controller/SessionOfferingController.java.
 * Lives in the feature folder (fan-out rules §2.1) so lib/api.ts stays the
 * shared transport, not a catalogue of every endpoint. The list read is not
 * here: lib/api already exports fetchUserOfferings and the page reuses it.
 */
// Shared senders carry the auth header, the cookie and the ApiError/NetworkError mapping.
// 1on1: lib/api.ts is auth-only; the shared senders live in usersApi.
import { patch, post } from "../../lib/usersApi";
// The response shape is already mirrored once in lib/types; a local copy could drift.
// 1on1: offering types moved to lib/sessionsApi (lib/types.ts is auth-only).
import type { OfferingResponse } from "../../lib/sessionsApi";
// Request bodies are local to this feature, so they live beside it.
import type { CreateOfferingRequest, UpdateOfferingRequest } from "./types";

// The three status endpoints share one path shape, so one union names them all.
export type OfferingTransition = "publish" | "pause" | "archive";

// POST /api/offerings → 201; a new offering always starts as DRAFT, so it's never bookable by accident.
export function createOffering(body: CreateOfferingRequest) {
  // The server answers the stored row, so the caller can show it without a refetch.
  return post("/api/offerings", body) as Promise<OfferingResponse>;
}

// PATCH /api/offerings/{id} → 200; never changes status — the transitions below own that.
export function updateOffering(id: string, body: UpdateOfferingRequest) {
  // encodeURIComponent keeps a malformed id from reshaping the path.
  return patch(`/api/offerings/${encodeURIComponent(id)}`, body) as Promise<OfferingResponse>;
}

// POST /api/offerings/{id}/{publish|pause|archive} → 200, or 409 {message} when the current status forbids it.
export function transitionOffering(id: string, action: OfferingTransition) {
  // No body: the verb is the whole request, and the owner comes from the JWT, not the client.
  return post(`/api/offerings/${encodeURIComponent(id)}/${action}`) as Promise<OfferingResponse>;
}

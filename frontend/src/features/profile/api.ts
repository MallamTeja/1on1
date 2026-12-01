/**
 * Profile-feature endpoints. Kept here, not in lib/api.ts, per the fan-out
 * contract (feature wrappers live with their feature); the shared helpers
 * still own transport, auth header and ApiError/NetworkError mapping.
 */
// Shared transport: credentials, bearer token and error mapping in one place.
// usersApi.ts, not lib/api: 1on1's api.ts keeps its transport private and
// exports only auth calls, so the shared get/patch/post/del live there.
import { del, get, patch, post } from "../../lib/usersApi";
// The profile shape PATCH answers with; usersApi.ts holds the profile types.
import type { PageResponse, ProfileResponse } from "../../lib/usersApi";
// This feature's own request/response shapes.
import type {
  CertificationResponse,
  ProfileUpdateRequest,
  RecordExternalCertificationRequest,
  ReviewResponse,
} from "./types";

/** PATCH /api/users/me — partial self-update; answers with the full new profile. */
export function updateOwnProfile(input: ProfileUpdateRequest) {
  // The response is authoritative (server trims/normalises), so callers render it.
  return patch("/api/users/me", input) as Promise<ProfileResponse>;
}

/** GET /api/users/{userId}/certifications — public; includes revoked rows. */
export function fetchCertifications(userId: string) {
  // ponytail: one page of 50, no pager — add "load more" when someone holds >50 certificates.
  return get(`/api/users/${userId}/certifications`, { page: 0, size: 50 }) as Promise<
    PageResponse<CertificationResponse>
  >;
}

/** POST /api/certifications/external — 201 with the created certificate. */
export function recordExternalCertification(input: RecordExternalCertificationRequest) {
  // Owner is the bearer of the access token; there is no user id in the body.
  return post("/api/certifications/external", input) as Promise<CertificationResponse>;
}

/**
 * DELETE /api/certifications/{id} — a soft revoke, owner-only. The server
 * answers 200 with the revoked row, but callers refetch the list instead, so
 * the body is ignored (`del` resolves void).
 */
export function revokeCertification(id: string) {
  // No body: the endpoint's revoke reason is optional and this UI doesn't ask for one.
  return del(`/api/certifications/${id}`);
}

/** GET /api/users/{userId}/reviews — public reviews only, newest page first. */
export function fetchReviews(userId: string) {
  // ponytail: first 20 only (the server default) — add paging when a profile shows "20 of N".
  return get(`/api/users/${userId}/reviews`, { page: 0, size: 20 }) as Promise<
    PageResponse<ReviewResponse>
  >;
}

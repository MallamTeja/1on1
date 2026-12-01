/**
 * Profile + follow client, and the profile-side types and helpers the ported
 * 1on1_sb pages expect.
 *
 * WHY A SEPARATE MODULE
 *   In 1on1, ./api.ts and ./types.ts hold the AUTH surface only and belong to
 *   the auth parcel; the wave's ownership rules put new calls and types here
 *   instead. The donor (1on1_sb lib/api.ts + lib/types.ts) kept them all in
 *   those two files — every symbol below is copied from there by name and
 *   shape, so the ported pages only change their import path.
 *
 * WHAT IS DELIBERATELY MISSING VS. THE DONOR TRANSPORT
 *   The donor retried a 401 once after a single-flight refresh. That retry has
 *   to share the refresh promise with AuthProvider's mount-time refresh, or two
 *   concurrent refreshes race the single-use cookie and log the user out — so
 *   it belongs in ./api.ts, not in a second copy here. Until then a request
 *   made after the 15-minute access token expires fails with 401 and the page
 *   shows that error; a reload restores the session.
 *   ponytail: dedupe request() into ./api.ts (and add the 401 retry there)
 *   when the auth parcel exports a generic sender.
 */
// Reused, not redefined: pages branch on `instanceof ApiError`, which only
// works if there is exactly one class.
import { ApiError, NetworkError, getAccessToken } from "./api";
// Enum unions the profile shape shares with the signed-in user type.
import type { AuthProvider, VerificationStatus } from "./types";

/** Same base as ./api.ts: empty in dev (Vite proxies /api), set on Vercel if split. */
const API_BASE: string = import.meta.env.VITE_API_BASE_URL ?? "";

/** The verbs this module speaks; one sender serves all four. */
type Method = "GET" | "POST" | "PATCH" | "DELETE";

/**
 * One fetch with the same contract as ./api.ts's post(): refresh cookie sent,
 * bearer token from memory, failures mapped to ApiError / NetworkError, and a
 * body-less success (201/204) resolving to null.
 */
async function request(method: Method, path: string, body?: unknown): Promise<unknown> {
  // Read per call: the token changes on login, refresh and logout.
  const token = getAccessToken();
  // Assigned in the try; declared outside so the error mapping below can read it.
  let response: Response;
  try {
    // credentials: "include" so the HTTP-only refresh cookie rides along,
    // matching every other call in the app.
    response = await fetch(`${API_BASE}${path}`, {
      method,
      credentials: "include",
      headers: {
        // Content-Type only with a body, so GET/DELETE stay simple requests.
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        // No header at all when signed out: GET /api/users/:id is public.
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      // undefined (not "null") when there is nothing to send.
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    // fetch only rejects when no HTTP response arrived at all.
    throw new NetworkError(`${path} could not be reached`);
  }
  // Any non-2xx is an answer from the server: surface its message.
  if (!response.ok) {
    // Fallback wording when the body is not the backend's { message } JSON.
    let message = `Request failed with ${response.status}`;
    try {
      // errorHandler.js always answers { message }.
      const payload = (await response.json()) as { message?: string };
      // Prefer the server's human sentence.
      if (payload?.message) message = payload.message;
    } catch {
      /* non-JSON error body: keep the status line */
    }
    // Status preserved for callers that branch on it (e.g. 404 vs 400).
    throw new ApiError(response.status, message);
  }
  try {
    // Most successes carry JSON.
    return await response.json();
  } catch {
    // 201/204 with no body (follow, unfollow, logout).
    return null;
  }
}

/** GET with an optional query; undefined/"" values are left out of the URL. */
export function get(
  path: string,
  query?: Record<string, string | number | boolean | undefined>,
): Promise<unknown> {
  // Built with URLSearchParams so values are encoded correctly.
  const search = new URLSearchParams();
  // Donor rule: an unset filter is absent, never sent blank.
  for (const [key, value] of Object.entries(query ?? {})) {
    // Skip undefined and empty strings.
    if (value !== undefined && value !== "") search.set(key, String(value));
  }
  // No "?" at all when there is nothing to send.
  const suffix = search.size > 0 ? `?${search}` : "";
  // Delegate to the shared sender.
  return request("GET", `${path}${suffix}`);
}

/** POST; the body is optional (follow and logout send none). */
export function post(path: string, body?: unknown): Promise<unknown> {
  // Shared sender.
  return request("POST", path, body);
}

/** PATCH — partial update; only the keys present change. */
export function patch(path: string, body?: unknown): Promise<unknown> {
  // Shared sender.
  return request("PATCH", path, body);
}

/** DELETE; resolves void because callers never read a DELETE body. */
export async function del(path: string): Promise<void> {
  // Shared sender; the null result is discarded.
  await request("DELETE", path);
}

/**
 * Ends the session server-side (revokes the refresh-token family and clears
 * the cookie). An auth call living here only because ./api.ts does not export
 * it yet; AppShell imports it from here.
 */
export async function logout(): Promise<void> {
  // 204, no body.
  await post("/api/auth/logout");
}

/** GET /api/users/me for "me", otherwise GET /api/users/:id. */
export function fetchProfile(userId: string) {
  // "me" is what Profile passes before auth has resolved a real id.
  const path = userId === "me" ? "/api/users/me" : `/api/users/${userId}`;
  // The server's ProfileResponse, unvalidated: it is our own API.
  return get(path) as Promise<ProfileResponse>;
}

/** Follow. Idempotent: 201 the first time, 200 after; neither has a body. */
export async function followUser(userId: string): Promise<void> {
  // Body-less POST; the page updates optimistically.
  await post(`/api/users/${userId}/follow`);
}

/** Unfollow. Idempotent too: 204 whether or not an edge was there. */
export function unfollowUser(userId: string): Promise<void> {
  // DELETE on the same resource path as follow.
  return del(`/api/users/${userId}/follow`);
}

/* -------------------------------------------------------------------------- */
/* Types — copied from 1on1_sb lib/types.ts; field names are the JSON keys     */
/* backend/src/routes/users.js sends.                                          */
/* -------------------------------------------------------------------------- */

/** Paged list envelope (used by the profile feature's certifications/reviews). */
export type PageResponse<T> = {
  content: T[];
  page: number;
  size: number;
  totalElements: number;
  totalPages: number;
  hasNext: boolean;
};

/** Values the experience timeline can show. */
export type EmploymentType = "FULL_TIME" | "PART_TIME" | "CONTRACT" | "INTERNSHIP" | "FREELANCE" | "SELF_EMPLOYED";
/** Values a profile link can be tagged with. */
export type LinkType = "WEBSITE" | "GITHUB" | "LINKEDIN" | "X" | "PORTFOLIO" | "BLOG" | "YOUTUBE" | "OTHER";

/** One skill chip. Always an empty list until the skill tables exist. */
export type SkillView = {
  skillId: number;
  name: string;
  slug: string;
  yearsExperience: number | null;
  endorsementCount: number;
  primary: boolean;
};

/** One job. Always an empty list until user_experience exists. */
export type ExperienceView = {
  id: string;
  company: string;
  title: string;
  employmentType: EmploymentType | null;
  location: string | null;
  startDate: string;
  endDate: string | null;
  current: boolean;
  description: string | null;
};

/** One school. Always an empty list until user_education exists. */
export type EducationView = {
  id: string;
  institution: string;
  degree: string | null;
  fieldOfStudy: string | null;
  startYear: number | null;
  endYear: number | null;
  grade: string | null;
  description: string | null;
};

/** One project. Always an empty list until user_project exists. */
export type ProjectView = {
  id: string;
  title: string;
  description: string | null;
  url: string | null;
  startedOn: string | null;
  completedOn: string | null;
  techStack: string[];
};

/** One external link. Always an empty list until user_link exists. */
export type LinkView = {
  id: string;
  linkType: LinkType;
  label: string | null;
  url: string;
};

/** GET /api/users/me and /api/users/:id, and PATCH /api/users/me's answer. */
export type ProfileResponse = {
  id: string;
  username: string;
  fullName: string;
  headline: string | null;
  bio: string | null;
  avatarUrl: string | null;
  coverUrl: string | null;
  location: string | null;
  timezone: string;
  isProvider: boolean;
  verificationStatus: VerificationStatus;
  authProvider: AuthProvider;
  /** NUMERIC(3,2) arrives as a JSON number; null until the first review. */
  ratingAvg: number | null;
  ratingCount: number;
  followerCount: number;
  followingCount: number;
  metadata: Record<string, unknown>;
  skills: SkillView[];
  experience: ExperienceView[];
  education: EducationView[];
  projects: ProjectView[];
  links: LinkView[];
  createdAt: string;
  /** null when anonymous or viewing yourself. */
  followedByViewer: boolean | null;
  self: boolean;
};

/* -------------------------------------------------------------------------- */
/* Helpers — copied verbatim in behaviour from 1on1_sb lib/types.ts.           */
/* -------------------------------------------------------------------------- */

/**
 * The URL unchanged if it is safe as a live href/src (http/https only), else
 * null. Profile fields are user-controlled, so a `javascript:` URL must never
 * reach an anchor — that is stored XSS the moment someone else clicks it.
 */
export function safeHttpUrl(raw: string | null | undefined): string | null {
  // Absent or empty: nothing to render.
  if (!raw) return null;
  try {
    // The real URL parser, not a prefix check, so odd spellings are caught.
    const url = new URL(raw);
    // Allowlist the two web schemes; everything else is refused.
    return url.protocol === "http:" || url.protocol === "https:" ? raw : null;
  } catch {
    // Unparseable input is untrusted input.
    return null;
  }
}

/** "AR" from "Ananya Rao" — the avatar fallback used across the product. */
export function initialsOf(fullName: string): string {
  // Words, ignoring runs of whitespace.
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  // Defensive: fullName is NOT NULL server-side, but never render an empty disc.
  if (parts.length === 0) return "?";
  // One word: its first two letters.
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  // First and last initials.
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

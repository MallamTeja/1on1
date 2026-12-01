/**
 * =============================================================================
 * backend/src/routes/users.js — profiles and the follow graph
 * =============================================================================
 *
 *   GET    /api/users/search        find people (paged)      auth required
 *   GET    /api/users/me            own profile              auth required
 *   PATCH  /api/users/me            edit own profile         auth required
 *   GET    /api/users/:id           anyone's profile         auth optional
 *   POST   /api/users/:id/follow    follow (idempotent)      auth required
 *   DELETE /api/users/:id/follow    unfollow (always 204)    auth required
 *
 * SPEC (read, not ported): 1on1_sb UserController / ProfileService /
 * FollowService / ProfileDtos. Status codes and JSON keys match it so the
 * byte-for-byte-ported Profile page works unchanged. Deliberate differences:
 *   * PATCH, not PUT — the donor is PATCH and its UI calls PATCH; the wave
 *     brief said PUT, the spec wins because the page is ported verbatim.
 *   * Error bodies are this repo's `{ message }` (errorHandler.js), not
 *     Spring's ApiError — lib/api.ts only ever reads `.message`.
 *   * skills / experience / education / projects / links come back as empty
 *     arrays and coverUrl / metadata as null / {}: their tables do not exist
 *     yet (data-model §12 defers them "until the profile UI exists"). Empty is
 *     the truth, not placeholder data.
 * =============================================================================
 */
// Router keeps these paths self-contained; server.js mounts it at /api/users.
import { Router } from 'express';
// Reused read-only from the auth layer — the single place tokens are verified.
import { requireAuth } from '../middleware/requireAuth.js';
// Deliberate-error type + Express 4's missing async rejection forwarding.
import { HttpError, badRequest, asyncHandler } from '../lib/httpError.js';
// The store seam: memory under test, PostgreSQL in production.
import * as profiles from '../repositories/profileRepository.js';
// Side-effect notifications; never throws, so it cannot fail a follow.
import { notify } from '../services/notify.js';

// Exported by name, like authRouter, so server.js imports read the same.
export const usersRouter = Router();

/**
 * Any RFC 4122-shaped UUID (v4 from the memory store, v7 from pg). Checked
 * before the database sees the id: a non-UUID string reaching a UUID column
 * raises 22P02, which would surface as a 500 instead of the client error it is.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validate :id or throw 400 — the donor's "wrong format" answer. */
function parseId(raw) {
  // Reject before any query runs; see UUID_RE.
  if (!UUID_RE.test(raw)) throw badRequest("Parameter 'id' has the wrong format.");
  // Lowercased so the memory store's string keys match however the client cased it.
  return raw.toLowerCase();
}

/** 404 with the donor's exact sentence, which the UI shows verbatim. */
const userNotFound = () => new HttpError(404, 'User not found');

/**
 * Optional auth for public reads: run requireAuth, but treat its 401 as
 * "anonymous" instead of failing the request. Reusing requireAuth (rather than
 * re-verifying the token here) keeps one definition of a valid token.
 */
function optionalAuth(req, res, next) {
  // Whatever requireAuth decides, continue; req.user is set only on success.
  requireAuth(req, res, () => next());
}

/** Domain profile + viewer context -> the ProfileResponse JSON the UI reads. */
function toProfileResponse(profile, viewerId, followedByViewer) {
  // Self-view is decided by id equality, never by a client-sent flag.
  const self = viewerId === profile.id;
  return {
    ...profile,
    // Not stored yet (no cover_url column); null is the honest value.
    coverUrl: null,
    // profile_metadata JSONB is not in this repo's schema yet.
    metadata: {},
    // Rich-profile tables are deferred (see header); empty, not invented.
    skills: [],
    experience: [],
    education: [],
    projects: [],
    links: [],
    // null for anonymous viewers and for yourself, as in the donor: "do I
    // follow me?" has no meaningful answer and the UI hides the button.
    followedByViewer: viewerId && !self ? followedByViewer : null,
    self,
  };
}

/* ------------------------------------------------------------- GET /me */
// Registered before /:id so "me" is never parsed as an id.
usersRouter.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    // The token's sub is the only trustworthy "who am I".
    const profile = await profiles.findProfile(req.user.id);
    // A valid token for a deleted account: report it like the donor does.
    if (!profile) throw userNotFound();
    // Own profile: self=true, followedByViewer=null.
    res.json(toProfileResponse(profile, req.user.id, null));
  })
);

/* ----------------------------------------------------------- PATCH /me */

/** Keys the donor accepts that this repo cannot store yet — refused loudly. */
const NOT_YET = ['skills', 'links', 'metadata', 'coverUrl'];

/** Text field: undefined = untouched, ""/whitespace = clear to null. */
function optionalText(body, key, max, patch) {
  // Absent key: leave the column alone (PATCH semantics).
  if (!(key in body)) return;
  // Raw value; may be null to clear.
  const value = body[key];
  // Explicit null clears, matching the donor's emptyToNull.
  if (value === null) { patch[key] = null; return; }
  // Anything else non-string is a client bug worth a clear 400.
  if (typeof value !== 'string') throw badRequest(`${key} must be a string.`);
  // Trimmed so "  " clears instead of storing whitespace.
  const trimmed = value.trim();
  // Length limits mirror the VARCHAR sizes in migration 0002 (an over-long
  // value would otherwise fail in pg as 22001 and become a 500).
  if (max && trimmed.length > max) throw badRequest(`${key} must be at most ${max} characters.`);
  // Empty after trim -> null, the donor's emptyToNull.
  patch[key] = trimmed === '' ? null : trimmed;
}

/** Turn a raw PATCH body into a validated patch object, or throw 400. */
function parseProfilePatch(body) {
  // express.json() yields undefined for no body and may yield an array.
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object.');
  }
  // Fail loudly rather than silently dropping edits the user typed.
  for (const key of NOT_YET) {
    // Only a present, non-null value counts as an attempted edit.
    if (body[key] !== undefined && body[key] !== null) {
      throw badRequest(`${key} cannot be edited yet.`);
    }
  }
  // Accumulates only the keys the client actually sent.
  const patch = {};
  // fullName is NOT NULL: blank is an error, not a clear.
  if ('fullName' in body) {
    // Same string check as the other text fields.
    if (typeof body.fullName !== 'string' || !body.fullName.trim()) {
      throw badRequest('fullName cannot be blank');
    }
    // 120 = VARCHAR(120) in app_user.
    if (body.fullName.trim().length > 120) throw badRequest('fullName must be at most 120 characters.');
    // Stored trimmed, as the donor does.
    patch.fullName = body.fullName.trim();
  }
  // 200 / 120 = the VARCHAR sizes; bio is TEXT, deliberately unbounded.
  optionalText(body, 'headline', 200, patch);
  optionalText(body, 'bio', 0, patch);
  optionalText(body, 'location', 120, patch);
  // 2048 = the donor's @Size on URLs.
  optionalText(body, 'avatarUrl', 2048, patch);
  // An avatar is rendered as <img src>; only http(s) may get there, so a
  // data: or javascript: URL never becomes stored, shared profile content.
  if (patch.avatarUrl && !/^https?:\/\//i.test(patch.avatarUrl)) {
    throw badRequest('avatarUrl must be an http(s) URL.');
  }
  // Timezone: blank is ignored (it cannot be cleared — column is NOT NULL).
  if (typeof body.timezone === 'string' && body.timezone.trim()) {
    // Trimmed IANA name.
    const tz = body.timezone.trim();
    // Intl throws RangeError on an unknown zone — stdlib validation of the
    // IANA name the scheduler will later depend on.
    try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { throw badRequest('timezone is not a valid IANA time zone.'); }
    // 64 = VARCHAR(64).
    if (tz.length > 64) throw badRequest('timezone must be at most 64 characters.');
    // Accepted.
    patch.timezone = tz;
  }
  // isProvider: boolean only; null/absent = unchanged.
  if (body.isProvider !== undefined && body.isProvider !== null) {
    // "true" as a string is a client bug, not a yes.
    if (typeof body.isProvider !== 'boolean') throw badRequest('isProvider must be a boolean.');
    // Accepted.
    patch.isProvider = body.isProvider;
  }
  // The validated, allowlisted patch.
  return patch;
}

usersRouter.patch(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Validate first so a bad body never reaches the store.
    const patch = parseProfilePatch(req.body);
    // The repository allowlists columns again; defence in depth.
    const profile = await profiles.updateProfile(req.user.id, patch);
    // Deleted between token issue and now.
    if (!profile) throw userNotFound();
    // Same shape as GET /me so the form can hand it straight to onSaved.
    res.json(toProfileResponse(profile, req.user.id, null));
  })
);

/* --------------------------------------------------------- GET /search */

/** Largest page a client may ask for; bigger requests are clamped, not refused,
 *  so a client that asks for "a lot" still gets an answer. */
const SEARCH_MAX_SIZE = 50;
/** The donor's default page size. */
const SEARCH_DEFAULT_SIZE = 20;
/** Deepest page allowed. OFFSET cost grows with depth; nobody pages 500 deep
 *  through people search, and a scraper walking the directory should stop here. */
const SEARCH_MAX_PAGE = 500;

/** Optional single-string query param: trimmed, length-capped, or undefined. */
function queryText(req, key, max) {
  // Express may hand back an array for ?q=a&q=b; refuse rather than guess.
  const raw = req.query[key];
  // Absent: no filter.
  if (raw === undefined) return undefined;
  // Non-string (array/object from a repeated or bracketed param).
  if (typeof raw !== 'string') throw badRequest(`${key} must be a single value.`);
  // Trimmed so "  " means "no filter".
  const trimmed = raw.trim();
  // Bounded input: a megabyte-long pattern is a cheap DoS on ILIKE.
  if (trimmed.length > max) throw badRequest(`${key} must be at most ${max} characters.`);
  // Empty after trim behaves like absent.
  return trimmed || undefined;
}

/** Optional non-negative integer query param with a default. */
function queryInt(req, key, fallback) {
  // Raw value; absent means default.
  const raw = req.query[key];
  // Default when not sent.
  if (raw === undefined || raw === '') return fallback;
  // Digits only: rejects "-1", "1.5", "1e3", " 2" — Number() would accept some.
  if (typeof raw !== 'string' || !/^\d{1,6}$/.test(raw)) throw badRequest(`${key} must be a non-negative integer.`);
  // Safe: at most six digits.
  return Number(raw);
}

/**
 * Find people by name (substring), location and "offers sessions".
 *
 * AUTH REQUIRED — a deliberate difference from 1on1_sb, where search was
 * public. A public, pageable list of every account is an enumeration endpoint
 * for scrapers; the orch confirmed requiring a session (2026-12-01). A single
 * profile stays publicly readable via GET /:id.
 */
usersRouter.get(
  '/search',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Name fragment; 100 is generous for a person's name search.
    const q = queryText(req, 'q', 100);
    // 120 = app_user.location VARCHAR(120).
    const location = queryText(req, 'location', 120);
    // Skills have no tables yet (rich profile is its own later parcel).
    // Refusing beats returning an empty page that reads as "nobody knows React".
    if (queryText(req, 'skill', 80)) throw badRequest('Skill search is not available yet.');
    // Only the literal strings "true"/"false" are accepted.
    const providerRaw = queryText(req, 'provider', 5);
    // Anything else is a client bug worth surfacing.
    if (providerRaw !== undefined && providerRaw !== 'true' && providerRaw !== 'false') {
      throw badRequest('provider must be true or false.');
    }
    // 0-based page, as in the donor's Spring Pageable.
    const page = queryInt(req, 'page', 0);
    // Bounded depth; see SEARCH_MAX_PAGE.
    if (page > SEARCH_MAX_PAGE) throw badRequest(`page must be at most ${SEARCH_MAX_PAGE}.`);
    // Clamp into [1, 50]: size=0 would divide by zero in totalPages below.
    const size = Math.min(SEARCH_MAX_SIZE, Math.max(1, queryInt(req, 'size', SEARCH_DEFAULT_SIZE)));
    // The store does the matching; the viewer id drives followedByViewer.
    const { content, totalElements } = await profiles.searchUsers({
      q, location, provider: providerRaw === 'true', viewerId: req.user.id, page, size,
    });
    // The donor's PageResponse envelope, which the Search page reads.
    const totalPages = Math.ceil(totalElements / size);
    res.json({ content, page, size, totalElements, totalPages, hasNext: page + 1 < totalPages });
  })
);

/* ------------------------------------------------------------ GET /:id */
usersRouter.get(
  '/:id',
  optionalAuth,
  asyncHandler(async (req, res) => {
    // 400 on a malformed id before any lookup.
    const id = parseId(req.params.id);
    // DELETED accounts read as missing.
    const profile = await profiles.findProfile(id);
    // Missing -> the donor's 404.
    if (!profile) throw userNotFound();
    // Anonymous when the token was absent or invalid.
    const viewerId = req.user?.id ?? null;
    // Only ask the store when the answer will be used.
    const followed = viewerId && viewerId !== id ? await profiles.isFollowing(viewerId, id) : null;
    // Public profile with viewer context.
    res.json(toProfileResponse(profile, viewerId, followed));
  })
);

/* --------------------------------------------------- POST /:id/follow */
usersRouter.post(
  '/:id/follow',
  requireAuth,
  asyncHandler(async (req, res) => {
    // 400 on a malformed id.
    const id = parseId(req.params.id);
    // Checked before the store so the client gets a 400 with a reason, not
    // pg's ck_follow_not_self violation turned into a 500.
    if (id === req.user.id) throw badRequest('You cannot follow yourself');
    // Target must exist and not be deleted; otherwise the FK would fail.
    if (!(await profiles.findProfile(id))) throw userNotFound();
    // true = new edge, false = already following.
    const created = await profiles.follow(req.user.id, id);
    // Ring the followed user's bell only for a NEW edge (a repeat follow is a
    // 200 no-op). Entity = the follower, so the notification links to them.
    if (created) await notify({ recipientId: id, type: 'NEW_FOLLOWER', actorId: req.user.id, entityType: 'USER', entityId: req.user.id });
    // 201 vs 200 lets a client tell "followed" from "already was"; no body,
    // as in the donor — the UI updates optimistically.
    res.status(created ? 201 : 200).end();
  })
);

/* ------------------------------------------------- DELETE /:id/follow */
usersRouter.delete(
  '/:id/follow',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Still 400 on a malformed id: that is a client bug, not a no-op.
    const id = parseId(req.params.id);
    // No existence check, by design (donor parity): unfollowing a ghost or
    // someone you never followed is already the desired end state.
    await profiles.unfollow(req.user.id, id);
    // 204 always — idempotent DELETE.
    res.status(204).end();
  })
);

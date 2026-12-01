/**
 * =============================================================================
 * backend/src/repositories/profileRepository.memory.js — IN-MEMORY TEST DOUBLE
 * =============================================================================
 *
 * Exists so routes/users.js is testable with no database, exactly like
 * ./userRepository.memory.js. It must never ship: same production guard below.
 *
 * HOW IT GETS USER DATA WITHOUT OWNING THE USER STORE
 *   Accounts live in userRepository.memory.js's private Maps (peer 1's file).
 *   This double reads them through the public facade's findById and keeps only
 *   what it adds on top: an overlay of edited profile fields and a Set of
 *   follow edges. Known divergence from pg: a fullName edited here does not
 *   reach /api/auth/me (the overlay is invisible to the user store), whereas in
 *   pg both read one column. Acceptable for a test double; noted so nobody
 *   "fixes" a test around it.
 *
 * WHY COUNTERS ARE COMPUTED, NOT STORED, HERE
 *   pg keeps follower_count denormalised via a trigger (migration 0010). Here a
 *   scan of the edge Set is O(n) over a few hundred test rows, and computing
 *   means the double cannot drift — which is the property pg's trigger buys.
 * =============================================================================
 */
// The facade, not the memory file directly, so this double never reaches past
// the seam into another module's private state.
import { findById } from './userRepository.js';
// Direct import of the memory user double for search's full scan. Safe because
// this file is only ever loaded alongside it (both keyed off USER_REPOSITORY),
// and listUsers is deliberately not on the facade (see its comment).
import { listUsers } from './userRepository.memory.js';

/** userId -> { headline, bio, ... } edits layered over the stored user. */
const overlayById = new Map();
/** "followerId:followingId" strings. A Set makes double-follow a no-op, the
 *  same guarantee pg's composite primary key gives. */
const edges = new Set();

// One key format in one place, so follow/unfollow/isFollowing cannot disagree.
const edgeKey = (followerId, followingId) => `${followerId}:${followingId}`;

/** Count edges whose given side (0 = follower, 1 = following) equals id. */
function countSide(id, side) {
  // Linear scan over every edge; see the header for why that is fine here.
  let n = 0;
  // Each key splits into [followerId, followingId]; UUIDs contain no ':'.
  for (const key of edges) if (key.split(':')[side] === id) n++;
  // Plain number, matching pg's INTEGER column after the driver parses it.
  return n;
}

/** Build the same profile shape profileRepository.pg.js's mapper returns. */
export async function findProfile(id) {
  // Through the facade: a miss is null, as it is in pg.
  const user = await findById(id);
  // No such user → the route turns this into 404 "User not found".
  if (!user) return null;
  // Edits made via updateProfile; empty object when never edited.
  const overlay = overlayById.get(id) ?? {};
  // Defaults mirror app_user's column defaults in migration 0002, so a fresh
  // account looks identical in both stores.
  return {
    id: user.id,
    username: user.username,
    fullName: overlay.fullName ?? user.fullName,
    headline: overlay.headline ?? null,
    bio: overlay.bio ?? null,
    avatarUrl: overlay.avatarUrl ?? null,
    location: overlay.location ?? null,
    timezone: overlay.timezone ?? 'Asia/Kolkata',
    isProvider: overlay.isProvider ?? false,
    verificationStatus: user.verificationStatus,
    authProvider: user.authProvider,
    ratingAvg: null,
    ratingCount: 0,
    followerCount: countSide(id, 1),
    followingCount: countSide(id, 0),
    createdAt: user.createdAt,
  };
}

/** Merge `patch` into the overlay. `null` values clear a field, as in pg. */
export async function updateProfile(id, patch) {
  // Refuse to create an overlay for a user that does not exist.
  if (!(await findById(id))) return null;
  // `in` checks below must see null as "set to null", so copy keys verbatim
  // instead of filtering out nullish values.
  const next = { ...(overlayById.get(id) ?? {}), ...patch };
  // Store the merged overlay so later reads see every edit so far.
  overlayById.set(id, next);
  // Read back through findProfile so the response is built by the one mapper.
  // A cleared field (overlay null) falls through `?? default` to that column's
  // default, which is null for every clearable field — so the result is right.
  return findProfile(id);
}

/** Add an edge; true only when it did not exist yet. */
export async function follow(followerId, followingId) {
  // Same key for the same pair, so the size check detects a duplicate.
  const key = edgeKey(followerId, followingId);
  // Already present → idempotent no-op, reported as false (HTTP 200 not 201).
  if (edges.has(key)) return false;
  // New edge.
  edges.add(key);
  // Signals "created" to the route.
  return true;
}

/** Remove an edge; true only when one was actually removed. */
export async function unfollow(followerId, followingId) {
  // Set.delete already returns whether the element was present.
  return edges.delete(edgeKey(followerId, followingId));
}

/** Whether followerId currently follows followingId. */
export async function isFollowing(followerId, followingId) {
  // Direct membership test; O(1).
  return edges.has(edgeKey(followerId, followingId));
}

/**
 * Search double: same filters, order and UserSummary shape as
 * profileRepository.pg.js's searchUsers. Substring matching via includes() on
 * lowercased text is ILIKE '%x%' with the metacharacters already escaped — no
 * pattern language exists here, so "%" is literal for free.
 */
export async function searchUsers({ q, location, provider, viewerId = null, page, size }) {
  // Every account, built through findProfile so overlay edits and counters apply.
  const profiles = await Promise.all((await listUsers()).map((user) => findProfile(user.id)));
  // Lowercased needles once, not per row.
  const needleName = q?.toLowerCase();
  // Same for location.
  const needleLoc = location?.toLowerCase();
  // The memory store has no account_status, so every account counts as ACTIVE.
  const matches = profiles.filter((p) =>
    // Name filter only when q was given.
    (!needleName || p.fullName.toLowerCase().includes(needleName)) &&
    // A null location can never match a location filter (as in SQL).
    (!needleLoc || (p.location ?? '').toLowerCase().includes(needleLoc)) &&
    // providers-only narrows; absent/false means anyone.
    (!provider || p.isProvider)
  );
  // follower_count DESC, full_name ASC, id ASC — pg's ORDER BY, so paging
  // behaves identically. (Plain < compare, not localeCompare: close enough to
  // the C-ish collation for test data, and deterministic.)
  matches.sort((a, b) =>
    b.followerCount - a.followerCount ||
    (a.fullName < b.fullName ? -1 : a.fullName > b.fullName ? 1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  // The requested window; slice past the end is simply empty.
  const slice = matches.slice(page * size, page * size + size);
  // Project to UserSummary, with followedByViewer null when anonymous.
  const content = await Promise.all(slice.map(async (p) => ({
    id: p.id,
    username: p.username,
    fullName: p.fullName,
    headline: p.headline,
    avatarUrl: p.avatarUrl,
    location: p.location,
    isProvider: p.isProvider,
    ratingAvg: p.ratingAvg,
    ratingCount: p.ratingCount,
    followedByViewer: viewerId ? await isFollowing(viewerId, p.id) : null,
  })));
  // Total is the full match count, independent of the window.
  return { content, totalElements: matches.length };
}

// The same refusal as userRepository.memory.js: a heap store in production
// would lose every follow on restart. Throwing at module scope fails the boot.
if (process.env.NODE_ENV === 'production') {
  // Message names the fix, so an operator reading the crash log knows what to set.
  throw new Error('profileRepository.memory.js must not load in production; set USER_REPOSITORY=pg.');
}

/**
 * =============================================================================
 * backend/src/repositories/profileRepository.js — which profile/follow store
 * =============================================================================
 *
 * Same seam as ./userRepository.js, for the same reason: routes/users.js
 * imports THIS path and never learns whether it is talking to PostgreSQL or to
 * the in-memory double that keeps `node --test` hermetic.
 *
 * WHY IT READS USER_REPOSITORY RATHER THAN A PROFILE_REPOSITORY OF ITS OWN
 *   The two stores are not independent. The pg profile store joins app_user
 *   rows that the pg user store wrote, and the memory profile store reads users
 *   through the memory user store. Selecting them separately would allow
 *   "pg profiles over memory users" — every follow would then fail its foreign
 *   key against users that only exist on the heap. One switch makes that
 *   combination unrepresentable. The default and the validation of the value
 *   live in ./userRepository.js, imported below for `activeRepository`.
 *
 * WHY TOP-LEVEL AWAIT
 *   Identical reasoning to ./userRepository.js: the memory double must fail
 *   the module graph at boot in production, not on the first request.
 * =============================================================================
 */

// Import the already-validated selection instead of re-reading process.env, so
// the two facades can never disagree about which world they are in. (Read-only
// import: userRepository.js belongs to peer 1 this wave.)
import { activeRepository } from './userRepository.js';

// Both specifiers stay string literals so static analysis still sees both
// files as reachable; see the identical note in ./userRepository.js.
const implementation = await (activeRepository === 'pg'
  ? import('./profileRepository.pg.js')
  : import('./profileRepository.memory.js'));

/** findProfile(id) -> profile | null. null also for DELETED accounts, which
 *  the API reports as "User not found" exactly like a missing one. */
export const findProfile = implementation.findProfile;

/** updateProfile(id, patch) -> profile | null. `patch` holds only the keys the
 *  caller wants changed; it is already validated by routes/users.js. */
export const updateProfile = implementation.updateProfile;

/** follow(followerId, followingId) -> true if a new edge was created, false if
 *  it already existed. Idempotent; counters move only on true. */
export const follow = implementation.follow;

/** unfollow(followerId, followingId) -> true if an edge was removed. */
export const unfollow = implementation.unfollow;

/** isFollowing(followerId, followingId) -> boolean. Drives followedByViewer. */
export const isFollowing = implementation.isFollowing;

/** searchUsers({ q, location, provider, viewerId, page, size }) ->
 *  { content: UserSummary[], totalElements }. Filters are pre-validated and
 *  page/size pre-capped by routes/users.js; matching is literal substring. */
export const searchUsers = implementation.searchUsers;

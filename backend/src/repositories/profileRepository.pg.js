/**
 * =============================================================================
 * backend/src/repositories/profileRepository.pg.js — profiles + follows in SQL
 * =============================================================================
 *
 * Reads and writes app_user's profile columns (migration 0002) and the follow
 * table (migration 0010). Counter maintenance is NOT here: trg_follow_counts
 * does it inside the same transaction as each edge, so this file only ever
 * inserts or deletes edges and can never leave a counter wrong.
 *
 * SPEC — 1on1_sb ProfileService.java / FollowService.java (read, not ported).
 * =============================================================================
 */
// Pool helper owned by the db layer; imported read-only.
import { query } from '../db/pool.js';

// Every profile read selects exactly these columns, so the mapper below and
// the SQL cannot drift apart across statements.
const PROFILE_COLUMNS = `
  id, username, full_name, headline, bio, avatar_url, location, timezone,
  is_provider, verification_status, auth_provider, rating_avg, rating_count,
  follower_count, following_count, created_at
`;

/** snake_case row -> the camelCase shape profileRepository.memory.js returns. */
function toProfile(row) {
  // A miss is null, never undefined, to match the memory double.
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    headline: row.headline,
    bio: row.bio,
    avatarUrl: row.avatar_url,
    location: row.location,
    timezone: row.timezone,
    isProvider: row.is_provider,
    verificationStatus: row.verification_status,
    authProvider: row.auth_provider,
    // NUMERIC arrives as a string from node-postgres (it cannot fit every
    // NUMERIC in a JS double); 3,2 always fits, so convert for the client.
    ratingAvg: row.rating_avg === null ? null : Number(row.rating_avg),
    ratingCount: row.rating_count,
    followerCount: row.follower_count,
    followingCount: row.following_count,
    // Same normalisation as userRepository.pg.js: the double stores strings.
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

/** One profile by id; DELETED accounts read as missing, as in 1on1_sb. */
export async function findProfile(id) {
  // Parameterised; the route has already rejected non-UUID ids, so $1 cannot
  // raise 22P02 here.
  const { rows } = await query(
    `SELECT ${PROFILE_COLUMNS} FROM app_user WHERE id = $1 AND account_status <> 'DELETED'`,
    [id]
  );
  // Zero rows maps to null via toProfile.
  return toProfile(rows[0]);
}

/**
 * JS field -> column. An allowlist: only these keys can ever reach the SET
 * clause, so a column name is never built from request input.
 */
const UPDATABLE = Object.freeze({
  fullName: 'full_name',
  headline: 'headline',
  bio: 'bio',
  avatarUrl: 'avatar_url',
  location: 'location',
  timezone: 'timezone',
  isProvider: 'is_provider',
});

/** Apply a validated partial patch; returns the fresh profile or null. */
export async function updateProfile(id, patch) {
  // Only allowlisted keys that the caller actually sent.
  const keys = Object.keys(patch).filter((k) => k in UPDATABLE);
  // Nothing to write is still a valid PATCH — answer with the current state.
  if (keys.length === 0) return findProfile(id);
  // "$2, $3, ..." — $1 is reserved for the id in the WHERE clause.
  const sets = keys.map((k, i) => `${UPDATABLE[k]} = $${i + 2}`);
  // updated_at has no trigger yet (data-model §12), so every UPDATE sets it.
  sets.push('updated_at = now()');
  // RETURNING saves a second round trip to re-read the row.
  const { rows } = await query(
    `UPDATE app_user SET ${sets.join(', ')}
      WHERE id = $1 AND account_status <> 'DELETED'
      RETURNING ${PROFILE_COLUMNS}`,
    [id, ...keys.map((k) => patch[k])]
  );
  // No row → the account vanished or was deleted between auth and here.
  return toProfile(rows[0]);
}

/** Insert an edge; true when created, false when it already existed. */
export async function follow(followerId, followingId) {
  // ON CONFLICT DO NOTHING against pk_follow: idempotent in one statement, no
  // read-then-write race. A skipped insert fires no trigger, so counters do
  // not double-count a repeated follow.
  const { rowCount } = await query(
    `INSERT INTO follow (follower_id, following_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [followerId, followingId]
  );
  // 1 = new edge (HTTP 201), 0 = already following (HTTP 200).
  return rowCount === 1;
}

/** Delete an edge; true when one existed. */
export async function unfollow(followerId, followingId) {
  // The trigger decrements counters only for a row actually deleted.
  const { rowCount } = await query(
    `DELETE FROM follow WHERE follower_id = $1 AND following_id = $2`,
    [followerId, followingId]
  );
  // The API answers 204 either way; the boolean is for tests and logs.
  return rowCount === 1;
}

/** Live existence check, served by pk_follow's index. */
export async function isFollowing(followerId, followingId) {
  // EXISTS stops at the first match and returns a single boolean column.
  const { rows } = await query(
    `SELECT EXISTS (SELECT 1 FROM follow WHERE follower_id = $1 AND following_id = $2) AS f`,
    [followerId, followingId]
  );
  // pg parses the boolean column to a JS boolean.
  return rows[0].f;
}

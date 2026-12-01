/**
 * backend/src/repositories/postRepository.pg.js — posts, comments, likes in SQL.
 *
 * Tables from migration 0020. like_count / comment_count are maintained by
 * triggers (trg_post_like_count, trg_comment_count), so nothing here ever
 * writes a counter — it only inserts, deletes or soft-deletes rows.
 */
// Shared pool helper, read-only.
import { query } from '../db/pool.js';
// Time-ordered ids generated in Node, per the data-model's PK convention.
import { uuidv7 } from '../db/uuidv7.js';

/**
 * The post + author columns every FeedPost read selects. `cursor_ts` is the
 * published_at rendered at full MICROSECOND precision in UTC: a JS Date only
 * keeps milliseconds, and a cursor rounded to ms would skip rows whose
 * published_at falls inside that same millisecond (a gap at page boundaries).
 * `$1` is always the viewer id (NULL when anonymous), for likedByViewer.
 */
const POST_SELECT = `
  SELECT p.id, p.post_type, p.body, p.link_url, p.code_language,
         p.like_count, p.comment_count, p.published_at,
         to_char(p.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
         a.id AS a_id, a.username AS a_username, a.full_name AS a_full_name,
         a.headline AS a_headline, a.avatar_url AS a_avatar_url, a.location AS a_location,
         a.is_provider AS a_is_provider, a.rating_avg AS a_rating_avg, a.rating_count AS a_rating_count,
         -- NULL for anonymous (not false), matching followedByViewer's convention.
         CASE WHEN $1::uuid IS NULL THEN NULL
              ELSE EXISTS (SELECT 1 FROM post_like l WHERE l.post_id = p.id AND l.user_id = $1::uuid)
         END AS liked_by_viewer
    FROM post p
    JOIN app_user a ON a.id = p.author_id
`;

/** Row -> the FeedPost JSON shape (and the cursor fields the route needs). */
function toFeedPost(row) {
  // Misses are null, never undefined, to match the memory double.
  if (!row) return null;
  return {
    id: row.id,
    // UserSummary, as in search results; followedByViewer is not computed for
    // authors (the donor sent null too) — the feed already implies "following".
    author: {
      id: row.a_id,
      username: row.a_username,
      fullName: row.a_full_name,
      headline: row.a_headline,
      avatarUrl: row.a_avatar_url,
      location: row.a_location,
      isProvider: row.a_is_provider,
      ratingAvg: row.a_rating_avg === null ? null : Number(row.a_rating_avg),
      ratingCount: row.a_rating_count,
      followedByViewer: null,
    },
    postType: row.post_type,
    body: row.body,
    linkUrl: row.link_url,
    codeLanguage: row.code_language,
    // No media this wave (S3 presigned upload is a later parcel); the key stays
    // so the ported UI's IMAGE branch type-checks and simply never fires.
    mediaUrl: null,
    likeCount: row.like_count,
    commentCount: row.comment_count,
    // ISO string for display; ms precision is fine here (the cursor uses cursor_ts).
    publishedAt: row.published_at instanceof Date ? row.published_at.toISOString() : row.published_at,
    likedByViewer: row.liked_by_viewer,
    // Internal: stripped by the route before sending. Full-precision keyset key.
    cursorTs: row.cursor_ts,
  };
}

/**
 * THE visibility rule — the single SQL predicate deciding whether viewer $1 may
 * see post p (joined author a). Every read path (single post, feed, and through
 * findVisiblePost every like/comment/delete path) uses this one string, so the
 * feed and the direct-by-id reads cannot drift apart again. (They did: findPost
 * once checked only deleted_at, letting anyone with an id read, like and
 * comment on PRIVATE/FOLLOWERS posts — an IDOR caught in peer review.)
 *
 *   own post                      -> visible
 *   PUBLIC                        -> visible to anyone, anonymous included
 *   FOLLOWERS                     -> visible if the viewer follows the author
 *   PRIVATE                       -> author only
 *   deleted post / DELETED author -> never
 *
 * $1 NULL (anonymous) makes `author_id = $1` and the EXISTS both false, which
 * is exactly "PUBLIC only".
 */
const VISIBLE_TO_VIEWER = `
      p.deleted_at IS NULL
  AND a.account_status <> 'DELETED'
  AND (   p.author_id = $1::uuid
       OR p.visibility = 'PUBLIC'
       OR (p.visibility = 'FOLLOWERS'
           AND EXISTS (SELECT 1 FROM follow f
                        WHERE f.follower_id = $1::uuid AND f.following_id = p.author_id)))
`;

/** Insert a post and return it as its author sees it. */
export async function createPost({ authorId, postType, body, linkUrl, codeLanguage, visibility = 'PUBLIC' }) {
  // Generated before the INSERT so the follow-up read needs no RETURNING juggling.
  const id = uuidv7();
  // published_at/created_at come from DB defaults (now()), one clock for all rows.
  await query(
    `INSERT INTO post (id, author_id, post_type, body, link_url, code_language, visibility)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, authorId, postType, body, linkUrl, codeLanguage, visibility]
  );
  // Re-read through the one SELECT; the author always passes VISIBLE_TO_VIEWER.
  return findVisiblePost(id, authorId);
}

/**
 * One post IF the viewer may see it, else null. Callers answer 404 for null,
 * never 403, so an invisible post is indistinguishable from a missing one
 * (UUIDv7 ids carry a ms timestamp prefix, so they are partly guessable).
 */
export async function findVisiblePost(id, viewerId = null) {
  // $1 viewer (predicate + likedByViewer), $2 post id.
  const { rows } = await query(`${POST_SELECT} WHERE p.id = $2 AND ${VISIBLE_TO_VIEWER}`, [viewerId, id]);
  // null on miss or not visible — deliberately the same answer.
  return toFeedPost(rows[0]);
}

/** Soft delete; likes and comments stay intact for audit. */
export async function softDeletePost(id) {
  // updated_at has no trigger (data-model §12), so it is set here.
  await query(`UPDATE post SET deleted_at = now(), updated_at = now() WHERE id = $1 AND deleted_at IS NULL`, [id]);
}

/**
 * The viewer's timeline: own posts + posts by people they follow, newest first,
 * KEYSET-paginated on (published_at, id).
 *
 * WHY KEYSET, NOT OFFSET: OFFSET re-reads and discards every skipped row, so
 * page 50 costs 50 pages; and a post published while someone scrolls shifts
 * every OFFSET boundary, so they see a duplicate at the top of the next page.
 * A (published_at, id) cursor is an index range seek on ix_post_author that
 * costs the same at any depth and is stable under concurrent inserts. The id
 * tiebreak makes the order total, so equal timestamps can't cause gaps/dupes.
 */
export async function feedPage({ viewerId, cursor, limit }) {
  // $1 viewer (also used by POST_SELECT for likedByViewer).
  const params = [viewerId];
  // Feed = (the shared visibility rule) AND (author is self or followed). The
  // composition is the point: the feed can never show a post that
  // findVisiblePost would refuse.
  let where = `${VISIBLE_TO_VIEWER}
      AND (p.author_id = $1::uuid OR p.author_id IN (SELECT following_id FROM follow WHERE follower_id = $1::uuid))`;
  // Row-value comparison is exactly "strictly after the cursor in DESC order".
  if (cursor) {
    params.push(cursor.ts, cursor.id);
    where += ` AND (p.published_at, p.id) < ($2::timestamptz, $3::uuid)`;
  }
  // One extra row tells us whether another page exists, without a COUNT.
  params.push(limit + 1);
  const { rows } = await query(
    `${POST_SELECT} WHERE ${where} ORDER BY p.published_at DESC, p.id DESC LIMIT $${params.length}`,
    params
  );
  // Drop the probe row from the page.
  const page = rows.slice(0, limit).map(toFeedPost);
  // The cursor is the LAST row shown, only when more exist.
  const last = page[page.length - 1];
  return { content: page, next: rows.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

/** Idempotent like: the PK absorbs a repeat; the trigger counts only real inserts. */
export async function likePost(postId, userId) {
  // ON CONFLICT DO NOTHING against pk_post_like.
  const { rowCount } = await query(
    `INSERT INTO post_like (post_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [postId, userId]
  );
  // 1 = new like (201), 0 = already liked (200).
  return rowCount === 1;
}

/** Idempotent unlike. */
export async function unlikePost(postId, userId) {
  // The trigger decrements only when a row was actually removed.
  const { rowCount } = await query(`DELETE FROM post_like WHERE post_id = $1 AND user_id = $2`, [postId, userId]);
  // For tests/logs; the API answers 204 either way.
  return rowCount === 1;
}

/** Comment columns + author summary, shared by add and list. */
const COMMENT_SELECT = `
  SELECT c.id, c.post_id, c.body, c.created_at,
         a.id AS a_id, a.username AS a_username, a.full_name AS a_full_name,
         a.headline AS a_headline, a.avatar_url AS a_avatar_url, a.location AS a_location,
         a.is_provider AS a_is_provider, a.rating_avg AS a_rating_avg, a.rating_count AS a_rating_count
    FROM comment c
    JOIN app_user a ON a.id = c.author_id
`;

/** Row -> CommentResponse { id, postId, author, body, createdAt }. */
function toComment(row) {
  // Same author shape as posts, so the UI renders both with one component.
  return {
    id: row.id,
    postId: row.post_id,
    author: {
      id: row.a_id,
      username: row.a_username,
      fullName: row.a_full_name,
      headline: row.a_headline,
      avatarUrl: row.a_avatar_url,
      location: row.a_location,
      isProvider: row.a_is_provider,
      ratingAvg: row.a_rating_avg === null ? null : Number(row.a_rating_avg),
      ratingCount: row.a_rating_count,
      followedByViewer: null,
    },
    body: row.body,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

/** Insert a comment; the trigger bumps post.comment_count in the same statement's txn. */
export async function addComment({ postId, authorId, body }) {
  // Node-side UUIDv7, as for posts.
  const id = uuidv7();
  // created_at from the DB default.
  await query(`INSERT INTO comment (id, post_id, author_id, body) VALUES ($1, $2, $3, $4)`, [id, postId, authorId, body]);
  // Read back through the shared SELECT.
  const { rows } = await query(`${COMMENT_SELECT} WHERE c.id = $1`, [id]);
  return toComment(rows[0]);
}

/**
 * Live comments, oldest first, OFFSET-paged. OFFSET is acceptable HERE (unlike
 * the feed): one post's thread is small, it is read in full order, and the
 * ported drawer's "Show more" already speaks page numbers.
 */
export async function listComments(postId, page, size) {
  // Page and total in parallel; same WHERE.
  const [list, count] = await Promise.all([
    query(
      `${COMMENT_SELECT} WHERE c.post_id = $1 AND c.deleted_at IS NULL
        ORDER BY c.created_at ASC, c.id ASC LIMIT $2 OFFSET $3`,
      [postId, size, page * size]
    ),
    query(`SELECT count(*)::int AS n FROM comment WHERE post_id = $1 AND deleted_at IS NULL`, [postId]),
  ]);
  return { content: list.rows.map(toComment), totalElements: count.rows[0].n };
}

/** A live comment on the given post (scoping by post stops cross-post deletes). */
export async function findComment(postId, commentId) {
  const { rows } = await query(
    `SELECT id, author_id FROM comment WHERE id = $1 AND post_id = $2 AND deleted_at IS NULL`,
    [commentId, postId]
  );
  // Only what the authorship check needs.
  return rows[0] ? { id: rows[0].id, authorId: rows[0].author_id } : null;
}

/** Soft delete; trg_comment_count decrements on the deleted_at transition. */
export async function softDeleteComment(commentId) {
  await query(`UPDATE comment SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL`, [commentId]);
}

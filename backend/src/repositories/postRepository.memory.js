/**
 * backend/src/repositories/postRepository.memory.js — IN-MEMORY TEST DOUBLE.
 *
 * Mirrors postRepository.pg.js through the HTTP API so `node --test` needs no
 * database. Counters are COMPUTED from the like/comment collections on read,
 * so the double cannot drift — the property pg gets from its triggers.
 * Must never ship: production guard at the bottom.
 */
// Node's UUIDv7, so ids sort by time exactly as they do in pg.
import { uuidv7 } from '../db/uuidv7.js';
// Author cards and the follow graph come from the profile double; both
// doubles are only ever selected together (USER_REPOSITORY=memory).
import { findProfile, isFollowing } from './profileRepository.memory.js';

/** postId -> stored post (no counters; those are computed). */
const posts = new Map();
/** "postId:userId" — a Set makes a double like a no-op, like pk_post_like. */
const likes = new Set();
/** commentId -> stored comment. */
const comments = new Map();

/**
 * Monotonic ms clock. Two posts created in the same millisecond still get
 * distinct, ordered timestamps, so keyset tests are deterministic.
 * (pg has µs timestamps plus the id tiebreak; this keeps the double honest.)
 */
let lastMs = 0;
// Returns a fresh ISO timestamp strictly later than the previous one.
function nowIso() {
  // Never go backwards, never repeat.
  lastMs = Math.max(Date.now(), lastMs + 1);
  // Fixed-width ISO (always .sssZ), so string comparison is chronological.
  return new Date(lastMs).toISOString();
}

/** A profile -> the UserSummary shape authors carry. */
function toAuthor(p) {
  // followedByViewer null: same as pg (not computed for authors).
  return {
    id: p.id, username: p.username, fullName: p.fullName, headline: p.headline,
    avatarUrl: p.avatarUrl, location: p.location, isProvider: p.isProvider,
    ratingAvg: p.ratingAvg, ratingCount: p.ratingCount, followedByViewer: null,
  };
}

/** Stored post -> FeedPost, as pg's toFeedPost builds it. */
async function toFeedPost(post, viewerId) {
  // Live author card (picks up profile edits, as the pg JOIN does).
  const author = await findProfile(post.authorId);
  // Computed like count — see the header for why not stored.
  let likeCount = 0;
  // Keys are "postId:userId"; a prefix match counts this post's likes.
  for (const key of likes) if (key.startsWith(`${post.id}:`)) likeCount++;
  // Computed count of LIVE comments, matching trg_comment_count's rule.
  let commentCount = 0;
  // Soft-deleted comments are excluded, as in pg.
  for (const c of comments.values()) if (c.postId === post.id && !c.deletedAt) commentCount++;
  // Same key set and order as the pg mapper.
  return {
    id: post.id,
    author: toAuthor(author),
    postType: post.postType,
    body: post.body,
    linkUrl: post.linkUrl,
    codeLanguage: post.codeLanguage,
    mediaUrl: null,
    likeCount,
    commentCount,
    publishedAt: post.publishedAt,
    // null for anonymous, as pg's CASE does.
    likedByViewer: viewerId ? likes.has(`${post.id}:${viewerId}`) : null,
    // Internal keyset key; ms-precision ISO is exact here (nowIso is unique).
    cursorTs: post.publishedAt,
  };
}

/**
 * The memory twin of pg's VISIBLE_TO_VIEWER — the one rule every read uses.
 * Own post: yes. PUBLIC: anyone. FOLLOWERS: followers. PRIVATE: author only.
 * Deleted: never. (The memory store has no DELETED accounts.)
 */
async function canSee(post, viewerId) {
  // Soft-deleted posts are invisible to everyone.
  if (post.deletedAt) return false;
  // Authors always see their own posts.
  if (viewerId && post.authorId === viewerId) return true;
  // Public posts are visible to anyone, anonymous included.
  if (post.visibility === 'PUBLIC') return true;
  // Followers-only needs a signed-in follower.
  if (post.visibility === 'FOLLOWERS') return Boolean(viewerId) && isFollowing(viewerId, post.authorId);
  // PRIVATE (or anything unknown): author only, handled above.
  return false;
}

/** Store a post; returns it as the author sees it. */
export async function createPost({ authorId, postType, body, linkUrl, codeLanguage, visibility = 'PUBLIC' }) {
  // Same columns pg stores; deletedAt null = live.
  const post = { id: uuidv7(), authorId, postType, body, linkUrl, codeLanguage, visibility, publishedAt: nowIso(), deletedAt: null };
  // Persist on the heap.
  posts.set(post.id, post);
  // Author's own view: likedByViewer false, not null.
  return toFeedPost(post, authorId);
}

/** One post IF the viewer may see it, else null (callers answer 404). */
export async function findVisiblePost(id, viewerId = null) {
  // Map miss is undefined; normalised below.
  const post = posts.get(id);
  // Missing, deleted and not-visible all read the same — no existence oracle.
  return post && (await canSee(post, viewerId)) ? toFeedPost(post, viewerId) : null;
}

/** Soft delete. */
export async function softDeletePost(id) {
  // Look up the live record.
  const post = posts.get(id);
  // Idempotent: a second call changes nothing.
  if (post && !post.deletedAt) post.deletedAt = nowIso();
}

/** Same composition, order and keyset semantics as pg's feedPage. */
export async function feedPage({ viewerId, cursor, limit }) {
  // Candidates that pass every filter.
  const visible = [];
  // Full scan — fine for a test double's few hundred rows.
  for (const post of posts.values()) {
    // The shared visibility rule first, exactly as pg composes it.
    if (!(await canSee(post, viewerId))) continue;
    // Then feed membership: self or followed.
    if (post.authorId !== viewerId && !(await isFollowing(viewerId, post.authorId))) continue;
    // Strictly after the cursor in (publishedAt DESC, id DESC) order. ISO
    // strings of equal length compare chronologically; ids are UUIDv7 hex.
    if (cursor && !(post.publishedAt < cursor.ts || (post.publishedAt === cursor.ts && post.id < cursor.id))) continue;
    // Passed every filter.
    visible.push(post);
  }
  // Newest first, id as tiebreak — pg's ORDER BY.
  visible.sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : a.publishedAt > b.publishedAt ? -1 : a.id < b.id ? 1 : -1));
  // The page itself (the limit+1 probe is visible.length > limit below).
  const page = await Promise.all(visible.slice(0, limit).map((p) => toFeedPost(p, viewerId)));
  // The cursor is the last row shown.
  const last = page[page.length - 1];
  // next only when more rows exist, as in pg.
  return { content: page, next: visible.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

/** Idempotent like. */
export async function likePost(postId, userId) {
  // One key per (post, user) pair.
  const key = `${postId}:${userId}`;
  // Already liked: no-op, reported as false (HTTP 200).
  if (likes.has(key)) return false;
  // New like.
  likes.add(key);
  // Reported as created (HTTP 201).
  return true;
}

/** Idempotent unlike. */
export async function unlikePost(postId, userId) {
  // Set.delete already reports whether anything was removed.
  return likes.delete(`${postId}:${userId}`);
}

/** Stored comment -> CommentResponse. */
async function toComment(c) {
  // Same shape as pg's toComment.
  return { id: c.id, postId: c.postId, author: toAuthor(await findProfile(c.authorId)), body: c.body, createdAt: c.createdAt };
}

/** Add a live comment. */
export async function addComment({ postId, authorId, body }) {
  // UUIDv7 + monotonic time, as for posts.
  const c = { id: uuidv7(), postId, authorId, body, createdAt: nowIso(), deletedAt: null };
  // Persist.
  comments.set(c.id, c);
  // Return the API shape.
  return toComment(c);
}

/** Live comments for a post, oldest first, page/size. */
export async function listComments(postId, page, size) {
  // This post's live comments, in pg's order.
  const live = [...comments.values()]
    // Scope to the post; drop soft-deleted.
    .filter((c) => c.postId === postId && !c.deletedAt)
    // createdAt then id ASC — pg's ORDER BY.
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
  // The requested window, mapped to the API shape.
  const content = await Promise.all(live.slice(page * size, page * size + size).map(toComment));
  // Total over all live comments, independent of the window.
  return { content, totalElements: live.length };
}

/** A live comment scoped to its post. */
export async function findComment(postId, commentId) {
  // Lookup by id.
  const c = comments.get(commentId);
  // Wrong post or deleted reads as missing (a 404, never a cross-post delete).
  return c && c.postId === postId && !c.deletedAt ? { id: c.id, authorId: c.authorId } : null;
}

/** Soft delete a comment. */
export async function softDeleteComment(commentId) {
  // Lookup by id.
  const c = comments.get(commentId);
  // Idempotent: only a live comment changes.
  if (c && !c.deletedAt) c.deletedAt = nowIso();
}

// Same refusal as the other memory doubles: never ship a heap store.
if (process.env.NODE_ENV === 'production') {
  // Fails the module graph at boot, before app.listen().
  throw new Error('postRepository.memory.js must not load in production; set USER_REPOSITORY=pg.');
}

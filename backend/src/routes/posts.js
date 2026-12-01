/**
 * backend/src/routes/posts.js — posts, likes and comments.
 *
 *   POST   /api/posts                          create (TEXT/LINK/CODE)     auth
 *   GET    /api/posts/:id                      one post                    optional auth
 *   DELETE /api/posts/:id                      soft delete, author only    auth
 *   POST   /api/posts/:id/like                 like (201 new / 200 again)  auth
 *   DELETE /api/posts/:id/like                 unlike (always 204)         auth
 *   GET    /api/posts/:id/comments             page of comments            optional auth
 *   POST   /api/posts/:id/comments             add comment                 auth
 *   DELETE /api/posts/:id/comments/:commentId  soft delete, author only    auth
 *
 * VISIBILITY: every handler loads the post through findVisiblePost(id, viewer),
 * and a post the viewer may not see answers 404 — exactly like a missing one —
 * on read, like, comment AND delete. A 403 on delete would confirm that a
 * PRIVATE post exists to anyone holding its (partly time-guessable) UUIDv7.
 *
 * SPEC: 1on1_sb PostController / PostService / PostLikeService. New here
 * (the donor had no route for them): the like endpoints, likedByViewer, and
 * comment delete — shaped like follow/unfollow so the client learns one idiom.
 */
// Router mounted at /api/posts.
import { Router } from 'express';
// Shared token verifier, read-only.
import { requireAuth } from '../middleware/requireAuth.js';
// Deliberate errors + async forwarding.
import { HttpError, badRequest, asyncHandler } from '../lib/httpError.js';
// The store seam.
import * as postsRepo from '../repositories/postRepository.js';
// Same size clamp and cursor-stripping as the feed, one definition.
import { parseSize, publicPost } from './feed.js';
// Side-effect notifications; never throws, so it cannot fail a like or comment.
import { notify } from '../services/notify.js';

// Named export, matching the other routers.
export const postsRouter = Router();

/** UUID shape check before any query (a bad id must be 400, not pg 22P02 -> 500). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validate a path id or throw 400; lowercased so memory-store keys match. */
function parseId(raw, name = 'id') {
  // Same message shape as routes/users.js.
  if (!UUID_RE.test(raw)) throw badRequest(`Parameter '${name}' has the wrong format.`);
  return raw.toLowerCase();
}

/** The donor's exact 404 sentence, which the UI shows. */
const postNotFound = () => new HttpError(404, 'Post not found');

/** requireAuth whose 401 means "anonymous" instead of failing (public reads). */
function optionalAuth(req, res, next) {
  // Continue either way; req.user is set only for a valid token.
  requireAuth(req, res, () => next());
}

/** Trim a string field; ""/absent -> null; non-string or too long -> 400. */
function text(body, key, max) {
  // Absent or null: no value.
  const value = body[key];
  if (value === undefined || value === null) return null;
  // A number or object here is a client bug.
  if (typeof value !== 'string') throw badRequest(`${key} must be a string.`);
  // Stored trimmed, as in the donor.
  const trimmed = value.trim();
  // Bounded input; limits are the donor's @Size values.
  if (trimmed.length > max) throw badRequest(`${key} must be at most ${max} characters.`);
  // Empty after trim is "not provided".
  return trimmed || null;
}

/** http(s) only: a javascript: link in a shared feed is stored XSS. */
function isHttpUrl(value) {
  // URL parser, not a prefix test, so odd spellings are caught.
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
}

/** Allowed values for ?visibility — the ck_post_visibility CHECK in 0020. */
const VISIBILITIES = ['PUBLIC', 'FOLLOWERS', 'PRIVATE'];

/** Optional visibility on create; absent means PUBLIC (the column default). */
function parseVisibility(body) {
  // Absent/null: the default.
  if (body.visibility === undefined || body.visibility === null) return 'PUBLIC';
  // Exact enum value or a 400 — never silently widened to PUBLIC.
  if (!VISIBILITIES.includes(body.visibility)) throw badRequest('visibility must be PUBLIC, FOLLOWERS or PRIVATE.');
  // Accepted.
  return body.visibility;
}

/** Validate a create-post body into exactly the columns its type uses. */
function parseNewPost(body) {
  // Must be a JSON object.
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Request body must be a JSON object.');
  // The type decides which fields are required.
  const { postType } = body;
  // Media needs S3 presigned upload (later parcel); blobs never go in Postgres.
  if (postType === 'IMAGE') throw badRequest('Image posts are not available yet.');
  // Everything else outside the three creatable types.
  if (!['TEXT', 'LINK', 'CODE'].includes(postType)) throw badRequest('postType must be TEXT, LINK or CODE.');
  // Shared body field; 10000 is the donor's cap.
  const postBody = text(body, 'body', 10000);
  // Per-type rules with the donor's exact messages.
  if (postType === 'TEXT') {
    if (!postBody) throw badRequest('body is required for a TEXT post');
    // Only the column this type uses is stored (the donor stored all three
    // regardless of type, leaving stray linkUrls on TEXT posts).
    return { postType, body: postBody, linkUrl: null, codeLanguage: null };
  }
  if (postType === 'LINK') {
    // 2048 = the donor's URL cap.
    const linkUrl = text(body, 'linkUrl', 2048);
    if (!linkUrl) throw badRequest('linkUrl is required for a LINK post');
    if (!isHttpUrl(linkUrl)) throw badRequest('linkUrl must be an http(s) URL');
    // Commentary is optional on a link.
    return { postType, body: postBody, linkUrl, codeLanguage: null };
  }
  // CODE: both the code and its language (ck_post_code enforces it in SQL too).
  const codeLanguage = text(body, 'codeLanguage', 40);
  if (!postBody || !codeLanguage) throw badRequest('body and codeLanguage are required for a CODE post');
  return { postType, body: postBody, linkUrl: null, codeLanguage };
}

/* ---------------------------------------------------------------- posts */

postsRouter.post(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Validate before writing.
    const fields = parseNewPost(req.body);
    // Who may see it; parsed after the type checks so body shape is known-good.
    const visibility = parseVisibility(req.body);
    // The token's sub is the author; never a body field.
    const post = await postsRepo.createPost({ authorId: req.user.id, ...fields, visibility });
    // 201 + Location, as the donor did.
    res.status(201).location(`/api/posts/${post.id}`).json(publicPost(post));
  })
);

postsRouter.get(
  '/:id',
  optionalAuth,
  asyncHandler(async (req, res) => {
    // Visibility-scoped; likedByViewer for a signed-in viewer, null otherwise.
    const post = await postsRepo.findVisiblePost(parseId(req.params.id), req.user?.id ?? null);
    if (!post) throw postNotFound();
    res.json(publicPost(post));
  })
);

postsRouter.delete(
  '/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    // Visibility first: an invisible post is a 404 here too (no existence
    // oracle); a second delete is also 404 (donor parity), not 204.
    const post = await postsRepo.findVisiblePost(id, req.user.id);
    if (!post) throw postNotFound();
    // Ownership check against the stored author, never anything client-sent.
    if (post.author.id !== req.user.id) throw new HttpError(403, 'You can only delete your own posts');
    await postsRepo.softDeletePost(id);
    res.status(204).end();
  })
);

/* ---------------------------------------------------------------- likes */

postsRouter.post(
  '/:id/like',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    // Can't like a post you can't see (or a deleted/missing one): 404.
    const post = await postsRepo.findVisiblePost(id, req.user.id);
    // Kept in a variable: its author is the notification's recipient below.
    if (!post) throw postNotFound();
    // Liking your own post is allowed, as in the donor.
    const created = await postsRepo.likePost(id, req.user.id);
    // Only a NEW like notifies; notify() also skips self-likes and dedupes a
    // like/unlike/like loop into one unread notification.
    if (created) await notify({ recipientId: post.author.id, type: 'NEW_LIKE', actorId: req.user.id, entityType: 'POST', entityId: id });
    // Same idiom as follow: 201 new, 200 already; no body (UI is optimistic).
    res.status(created ? 201 : 200).end();
  })
);

postsRouter.delete(
  '/:id/like',
  requireAuth,
  asyncHandler(async (req, res) => {
    // A malformed id is still a client bug.
    const id = parseId(req.params.id);
    // No existence check: "not liked" is already the desired end state.
    await postsRepo.unlikePost(id, req.user.id);
    res.status(204).end();
  })
);

/* ------------------------------------------------------------- comments */

postsRouter.get(
  '/:id/comments',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    // A thread is only as visible as its post.
    if (!(await postsRepo.findVisiblePost(id, req.user?.id ?? null))) throw postNotFound();
    // page: digits only, capped depth like search.
    const rawPage = req.query.page;
    if (rawPage !== undefined && (typeof rawPage !== 'string' || !/^\d{1,4}$/.test(rawPage))) {
      throw badRequest('page must be a non-negative integer.');
    }
    const page = rawPage === undefined ? 0 : Number(rawPage);
    // Same 1..50 clamp as the feed.
    const size = parseSize(req.query.size);
    const { content, totalElements } = await postsRepo.listComments(id, page, size);
    // The donor's PageResponse envelope, which the drawer's "Show more" reads.
    const totalPages = Math.ceil(totalElements / size);
    res.json({ content, page, size, totalElements, totalPages, hasNext: page + 1 < totalPages });
  })
);

postsRouter.post(
  '/:id/comments',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    // Must be an object with a non-blank body (5000 = donor cap).
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw badRequest('Request body must be a JSON object.');
    const body = text(req.body, 'body', 5000);
    if (!body) throw badRequest('body is required');
    // No commenting on posts you can't see (or deleted ones).
    const post = await postsRepo.findVisiblePost(id, req.user.id);
    // Kept: the post's author is who gets notified.
    if (!post) throw postNotFound();
    const comment = await postsRepo.addComment({ postId: id, authorId: req.user.id, body });
    // Entity = the POST (not the comment), so a burst of comments from one
    // person on one post dedupes into a single unread notification.
    await notify({ recipientId: post.author.id, type: 'NEW_COMMENT', actorId: req.user.id, entityType: 'POST', entityId: id });
    res.status(201).json(comment);
  })
);

postsRouter.delete(
  '/:id/comments/:commentId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const commentId = parseId(req.params.commentId, 'commentId');
    // The post must be visible to the caller, or the comment "doesn't exist".
    if (!(await postsRepo.findVisiblePost(id, req.user.id))) throw postNotFound();
    // Scoped to the post, so /posts/A/comments/<comment on B> is a 404.
    const comment = await postsRepo.findComment(id, commentId);
    if (!comment) throw new HttpError(404, 'Comment not found');
    // Comment author only — not even the post's author (brief: author-only).
    if (comment.authorId !== req.user.id) throw new HttpError(403, 'You can only delete your own comments');
    await postsRepo.softDeleteComment(commentId);
    res.status(204).end();
  })
);

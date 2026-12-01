/**
 * backend/src/repositories/postRepository.js — which post/comment/like store.
 *
 * Same seam as ./profileRepository.js and keyed off the SAME selection, for the
 * same reason: pg posts reference app_user rows the pg user store wrote, and
 * the memory double reads users through the memory stores. Selecting them
 * independently would allow a combination whose foreign keys cannot hold.
 *
 * Top-level await for the same boot-time-failure reason documented at length
 * in ./userRepository.js.
 */
// The already-validated choice ('pg' | 'memory'); read-only import.
import { activeRepository } from './userRepository.js';

// Both specifiers are literals so static analysis sees both files.
const implementation = await (activeRepository === 'pg'
  ? import('./postRepository.pg.js')
  : import('./postRepository.memory.js'));

/** createPost({ authorId, postType, body, linkUrl, codeLanguage, visibility }) -> FeedPost */
export const createPost = implementation.createPost;
/** findVisiblePost(id, viewerId|null) -> FeedPost | null. null for missing,
 *  deleted AND not-visible-to-this-viewer alike — the only way routes load a
 *  post, so visibility cannot be skipped on any path. */
export const findVisiblePost = implementation.findVisiblePost;
/** softDeletePost(id) -> void. Caller has already checked authorship. */
export const softDeletePost = implementation.softDeletePost;
/** feedPage({ viewerId, cursor: {ts, id}|null, limit }) -> { content, next: {ts, id}|null } */
export const feedPage = implementation.feedPage;
/** likePost(postId, userId) -> true if a like was created. Idempotent. */
export const likePost = implementation.likePost;
/** unlikePost(postId, userId) -> true if a like was removed. Idempotent. */
export const unlikePost = implementation.unlikePost;
/** addComment({ postId, authorId, body }) -> CommentResponse */
export const addComment = implementation.addComment;
/** listComments(postId, page, size) -> { content, totalElements }, oldest first. */
export const listComments = implementation.listComments;
/** findComment(postId, commentId) -> { id, authorId } | null (live only). */
export const findComment = implementation.findComment;
/** softDeleteComment(commentId) -> void. Caller has already checked authorship. */
export const softDeleteComment = implementation.softDeleteComment;

/**
 * Endpoint wrappers for backend/.../controller/PostController.java.
 *
 * Deliberately absent: like, bookmark and repost. PostController exposes no
 * such endpoint (a PostLikeService exists but nothing routes to it), so the
 * feed shows those counts read-only rather than wiring buttons to nothing.
 */
// Shared transport helpers: auth header, refresh cookie, ApiError/NetworkError mapping.
// usersApi holds the app-wide transport in 1on1 (lib/api exports auth calls only).
import { del, get, post } from "../../lib/usersApi";
// PostResponse is mirrored as FeedPost; the envelope as PageResponse — both already shared.
// FeedPost lives in lib/feedApi, PageResponse in lib/usersApi (1on1 split).
import type { FeedPost } from "../../lib/feedApi";
import type { PageResponse } from "../../lib/usersApi";
// This feature's write/comment shapes.
import type { CommentResponse, PostCreateRequest } from "./types";

// Path segment escaping in one place, so a malformed id can never add segments to the URL.
function postPath(postId: string): string {
  // encodeURIComponent turns "/" and "?" into literals.
  return `/api/posts/${encodeURIComponent(postId)}`;
}

// POST /api/posts → 201 with the created PostResponse (same shape the feed renders).
export function createPost(request: PostCreateRequest) {
  // Server validates per type and answers 400 with a message the composer shows verbatim.
  return post("/api/posts", request) as Promise<FeedPost>;
}

// DELETE /api/posts/{id} → 204. Soft delete; 403 when the caller isn't the author.
export function deletePost(postId: string): Promise<void> {
  // del() resolves with nothing on 2xx and throws ApiError with the server's message otherwise.
  return del(postPath(postId));
}

// GET /api/posts/{id}/comments — public read, oldest first, default size 20.
export function fetchComments(postId: string, page = 0) {
  // Explicit size so "show more" pages line up with the server's paging.
  return get(`${postPath(postId)}/comments`, { page, size: 20 }) as Promise<PageResponse<CommentResponse>>;
}

// POST /api/posts/{id}/comments → 201 with the created CommentResponse.
export function addComment(postId: string, body: string) {
  // Body field name matches CommentCreateRequest.body exactly.
  return post(`${postPath(postId)}/comments`, { body }) as Promise<CommentResponse>;
}

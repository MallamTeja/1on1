/**
 * Feed client: the timeline call, likes, and the feed-side types/helpers that
 * 1on1_sb kept in lib/api.ts + lib/types.ts. In 1on1 those two files are the
 * auth surface only, so — like ./usersApi.ts — the feed gets its own module.
 * Post create/delete and comments stay in features/feed/api.ts, as in the donor.
 */
// One transport for the whole app (bearer token, error mapping); see usersApi.ts.
import { del, get, post } from "./usersApi";
// Post authors are the same card shape search returns.
import type { UserSummary } from "./usersApi";

/** The post types the server can return (ck_post_type in migration 0020). */
export type PostType = "TEXT" | "IMAGE" | "LINK" | "CODE";

/** One post as GET /api/feed, GET/POST /api/posts return it. */
export type FeedPost = {
  id: string;
  author: UserSummary;
  postType: PostType;
  body: string | null;
  linkUrl: string | null;
  codeLanguage: string | null;
  /** Always null this wave (media waits for S3 presigned upload). */
  mediaUrl: string | null;
  likeCount: number;
  commentCount: number;
  publishedAt: string;
  /** null when the request was anonymous; the feed itself is auth-only. */
  likedByViewer: boolean | null;
};

/**
 * One keyset page. No totalElements by design: counting the whole timeline on
 * every scroll is the cost keyset paging exists to avoid.
 */
export type FeedPage = {
  content: FeedPost[];
  size: number;
  hasNext: boolean;
  /** Opaque; pass back unchanged as ?cursor= for the next (older) page. */
  nextCursor: string | null;
};

/** GET /api/feed — own + followed posts, newest first. */
export function fetchFeed(options: { cursor?: string | null; size?: number } = {}) {
  // undefined cursor is dropped from the URL by get(), which means "first page".
  return get("/api/feed", { cursor: options.cursor ?? undefined, size: options.size ?? 20 }) as Promise<FeedPage>;
}

/** POST /api/posts/:id/like — 201 new, 200 already; idempotent, no body. */
export async function likePost(postId: string): Promise<void> {
  // encodeURIComponent: ids are UUIDs, but a path segment is never trusted raw.
  await post(`/api/posts/${encodeURIComponent(postId)}/like`);
}

/** DELETE /api/posts/:id/like — always 204. */
export function unlikePost(postId: string): Promise<void> {
  // Same resource path as like.
  return del(`/api/posts/${encodeURIComponent(postId)}/like`);
}

/** "5m", "3h", "Yesterday", "4d", or a short date — copied from 1on1_sb lib/types.ts. */
export function shortAge(iso: string): string {
  // Unparseable timestamps render as nothing rather than "NaNm".
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  // Whole minutes since the instant.
  const minutes = Math.round((Date.now() - then) / 60000);
  // Under a minute (or a clock slightly ahead): "now".
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  // Hours for the same day.
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  // Days for the last week.
  const days = Math.round(hours / 24);
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days}d`;
  // Older: a locale short date, e.g. "3 Dec".
  return new Date(then).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

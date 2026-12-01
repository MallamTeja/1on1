/**
 * Post-writing and comment shapes, mirrored from backend/.../dto/PostDtos.java.
 * The read shape of a post (PostResponse) is already mirrored as `FeedPost` in
 * lib/types.ts and is reused, not duplicated.
 */
// UserSummary is the comment author's shape too (CommentResponse.author), already mirrored once in lib/types.
// usersApi, not lib/types: in 1on1 lib/types is the auth types file.
import type { UserSummary } from "../../lib/usersApi";

// entity/PostType.java has exactly these four; lib/types' PostType also lists VIDEO/POLL, which the server would reject with a 400 on create.
// IMAGE removed this wave (no media upload yet); TS then flags every IMAGE use below.
export type CreatablePostType = "TEXT" | "LINK" | "CODE";

// PostDtos.PostCreateRequest — null for fields that don't apply to the chosen type, so nothing stale rides along.
/** ck_post_visibility in migration 0020. */
export type PostVisibility = "PUBLIC" | "FOLLOWERS" | "PRIVATE";

export type PostCreateRequest = {
  // @NotNull on the server; picks which other fields PostService.validate requires.
  postType: CreatablePostType;
  // @Size(max = 10_000); required for TEXT and CODE, optional caption otherwise.
  body: string | null;
  // @Size(max = 2048); required and http(s)-only for LINK.
  linkUrl: string | null;
  // @Size(max = 40); required for CODE.
  codeLanguage: string | null;
  // Who may see it (1on1, wave 4). The server's shared visibility predicate
  // enforces it on every read path; absent would mean PUBLIC.
  visibility: PostVisibility;
  // No mediaUrl: image posts wait for S3 presigned upload (later parcel), and the
  // server answers 400 to IMAGE this wave.
};

// PostDtos.CommentResponse — served oldest-first (CommentRepository.findByPostIdOrderByCreatedAtAsc).
export type CommentResponse = {
  // UUID; the React key and the dedupe key.
  id: string;
  // The post it belongs to; unused for rendering but kept to mirror the record exactly.
  postId: string;
  // Compact author card, same as a post's author.
  author: UserSummary;
  // @NotBlank @Size(max = 5_000) on write.
  body: string;
  // ISO instant for the relative age label.
  createdAt: string;
};

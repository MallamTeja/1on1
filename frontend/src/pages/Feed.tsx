/**
 * The feed of posts from the people the viewer follows, plus the viewer's own
 * (PostService.getFeed adds the viewer to the author set).
 *
 * GET /api/feed is real (backend/.../FeedController.java) and always requires
 * a signed-in viewer — there is no anonymous feed. So a failure reads one of
 * two ways: the viewer isn't signed in (401) → point at /login; anything else
 * → the error, with a retry.
 *
 * An empty feed is a real answer, not a failure: it means the viewer follows
 * nobody who has posted. It gets its own empty state and never placeholder
 * posts — showing invented content here would misrepresent the product as
 * populated when it isn't.
 *
 * Writes: the composer (POST /api/posts), a comment thread per post
 * (GET/POST /api/posts/{id}/comments), delete-own-post (DELETE
 * /api/posts/{id}) and — new in 1on1 — like/unlike (POST/DELETE
 * /api/posts/{id}/like) are real. Repost and bookmark have no backend, so the
 * donor's read-only figures for them are gone rather than showing a fixed 0.
 *
 * 1on1 PORT NOTES: the feed is keyset-paginated (GET /api/feed?cursor=), so
 * "Show older posts" appends the next page; poll/image/video rendering is
 * removed because the server cannot create those types this wave.
 */
// useCallback memoises the feed loader; useId gives each post's comment region a stable id; useState holds overlays, paging and per-card UI state.
import { useCallback, useId, useState } from "react";
// Author names/avatars link to profiles client-side.
import { Link } from "react-router-dom";
// Signed-in chrome shared by every app page.
import { AppShell } from "../components/AppShell";
// ApiError lets the page tell "not signed in" (401) from other failures.
import { ApiError } from "../lib/api";
// Feed transport and types: 1on1 keeps them in lib/feedApi (lib/api + lib/types are auth-only).
import { fetchFeed, likePost, shortAge, unlikePost } from "../lib/feedApi";
// The signed-in user's id decides which posts show a Delete control.
import { useAuth } from "../lib/auth";
// The project's fetch-state hook.
import { useResource } from "../lib/useResource";
// Shared helpers: avatar initials, XSS-safe link check.
import { initialsOf, safeHttpUrl } from "../lib/usersApi";
// Read shape of a post.
import type { FeedPost } from "../lib/feedApi";
// Glyphs for the action row; they render aria-hidden, so every use pairs them with text.
// IconRepost/IconBookmark are no longer imported: their figures are removed (see header).
import { IconComment, IconHeart } from "../components/Icons";
// Post composer (feature folder, peer 3).
import { Composer } from "../features/feed/Composer";
// Per-post comment thread (feature folder, peer 3).
import { CommentsDrawer } from "../features/feed/CommentsDrawer";
// Delete call for the viewer's own posts.
import { deletePost } from "../features/feed/api";
// Page styles, `fd-` prefix.
import "./feed.css";

// Type-specific body rendering. React escapes all text, so user content can't inject markup.
function PostBody({ post }: { post: FeedPost }) {
  // Blank-line-separated paragraphs; null body (allowed for LINK/IMAGE) becomes no paragraphs.
  const paragraphs = (post.body ?? "").split(/\n{2,}/).filter(Boolean);

  return (
    <>
      {post.postType === "CODE" ? (
        // A CODE post's body IS the code (PostService requires body + codeLanguage), so it renders once, as code — not as prose then code again.
        <figure className="fd-code-wrap">
          {/* Language label from the post; null-safe since older rows may lack it. */}
          {post.codeLanguage ? <figcaption className="ui-label fd-code-lang">{post.codeLanguage}</figcaption> : null}
          {/* pre keeps indentation; horizontal scroll handled in CSS. */}
          <pre className="fd-code">
            <code>{post.body}</code>
          </pre>
        </figure>
      ) : (
        // Prose: one <p> per paragraph; index keys are fine because paragraphs never reorder.
        paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)
      )}

      {post.postType === "LINK" && post.linkUrl ? (
        // Only http(s) URLs become live links; anything else (e.g. javascript:) is shown inert — stored-XSS guard.
        safeHttpUrl(post.linkUrl) ? (
          // noreferrer also implies noopener: the new tab can't reach back into this one.
          <a
            className="fd-link"
            href={post.linkUrl}
            target="_blank"
            rel="noreferrer"
          >
            {post.linkUrl}
          </a>
        ) : (
          // Visible but not clickable.
          <span className="fd-link fd-link--unsafe">{post.linkUrl}</span>
        )
      ) : null}

      {/* IMAGE / VIDEO / POLL branches removed: the server cannot create those
          types this wave (media waits for S3 presigned upload). */}
    </>
  );
}

// One post. Owns its own comment-drawer and delete state so one card's activity never re-renders the others' UI state.
function PostCard({
  post,
  viewerId,
  onDeleted,
}: {
  // The post to render.
  post: FeedPost;
  // Signed-in user's id, or null while auth is resolving; compared against the author to show Delete.
  viewerId: string | null;
  // Parent drops the post from the list after a successful delete.
  onDeleted: (postId: string) => void;
}) {
  // Stable id linking the Comments toggle to the thread region (aria-controls).
  const drawerId = useId();
  // Thread open/closed; closed by default so the feed doesn't fire a request per post.
  const [open, setOpen] = useState(false);
  // Comments added in this visit; the server already incremented its counter, this mirrors it without a refetch.
  const [addedComments, setAddedComments] = useState(0);
  // Like state, seeded from the server's view; flips optimistically on tap.
  const [liked, setLiked] = useState(post.likedByViewer === true);
  // Count shown next to the heart; moves with `liked`, reverts on failure.
  const [likeCount, setLikeCount] = useState(post.likeCount);
  // A second tap mid-flight would race two calls to opposite end states.
  const [liking, setLiking] = useState(false);
  // Disables Delete while the request is in flight.
  const [deleting, setDeleting] = useState(false);
  // Delete failure (e.g. 403 not yours, network) shown on the card.
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Only the author may delete (PostService.deletePost answers 403 otherwise), so only the author sees the control.
  const isOwn = viewerId !== null && post.author.id === viewerId;
  // Server count at load time plus this visit's additions.
  const commentCount = post.commentCount + addedComments;

  // Optimistic like/unlike; the server is idempotent, so a retry is always safe.
  async function toggleLike() {
    // The state we are moving to.
    const next = !liked;
    // Label and count move first so the tap feels instant.
    setLiked(next);
    // Count follows the label.
    setLikeCount((count) => (next ? count + 1 : Math.max(0, count - 1)));
    // Lock the button until the server answers.
    setLiking(true);
    try {
      // 201/200 on like, 204 on unlike.
      if (next) await likePost(post.id);
      // Unlike path.
      else await unlikePost(post.id);
    } catch {
      // Put it back where the server still has it.
      setLiked(!next);
      // And the count with it.
      setLikeCount((count) => (next ? Math.max(0, count - 1) : count + 1));
    } finally {
      // Re-enable either way.
      setLiking(false);
    }
  }

  // Confirm, then delete.
  async function remove() {
    // Native confirm: a modal, keyboard-accessible confirmation step with zero extra UI code.
    if (!window.confirm("Delete this post? You won't be able to restore it.")) return;
    // Lock the button.
    setDeleting(true);
    // Fresh attempt.
    setDeleteError(null);
    // A failure must leave the post visible with the reason.
    try {
      // 204 on success.
      await deletePost(post.id);
      // Parent removes the card; nothing else to reset since it unmounts.
      onDeleted(post.id);
    } catch (failure) {
      // Server's own wording when it answered (e.g. "You can only delete your own posts").
      setDeleteError(failure instanceof Error ? failure.message : "Couldn't delete the post.");
      // Re-enable so the viewer can retry.
      setDeleting(false);
    }
  }

  return (
    // article: each post is a self-contained item in a feed.
    <article className="fd-post">
      {/* Author row. */}
      <header className="fd-post__head">
        {/* Avatar duplicates the name link's target, so it's hidden from assistive tech and skipped by Tab. */}
        <Link
          to={`/profile/${post.author.id}`}
          className="fd-avatar"
          aria-hidden="true"
          tabIndex={-1}
        >
          {initialsOf(post.author.fullName)}
        </Link>
        {/* Name and role stacked. */}
        <div className="fd-post__who">
          {/* The accessible link to the author's profile. */}
          <Link to={`/profile/${post.author.id}`} className="fd-post__name">
            {post.author.fullName}
          </Link>
          {/* Headline when set, otherwise the handle, so the line is never empty. */}
          <span className="fd-post__role">
            {post.author.headline ?? `@${post.author.username}`}
          </span>
        </div>
        {/* <time> exposes the exact instant behind the short label. */}
        <time className="ui-label fd-post__when" dateTime={post.publishedAt}>
          {shortAge(post.publishedAt)}
        </time>
        {isOwn ? (
          // Own posts only; disabled while the request runs.
          <button
            type="button"
            className="ui-btn ui-btn--ghost ui-btn--sm fd-post__delete"
            onClick={remove}
            disabled={deleting}
          >
            {/* Progress text. */}
            {deleting ? "Deleting…" : "Delete"}
          </button>
        ) : null}
      </header>

      {/* Announced so a failed delete isn't silent. */}
      {deleteError ? (
        <p className="ui-notice fd-post__error" role="alert">
          {deleteError}
        </p>
      ) : null}

      {/* Type-specific content. */}
      <div className="fd-post__body">
        <PostBody post={post} />
      </div>

      {/* Engagement row: like and comments, the two with a backend. */}
      <footer className="fd-post__actions">
        {/* Like toggle. aria-pressed carries the on/off state (and drives the
            filled colour in feed.css); the hidden text names the action. */}
        <button
          type="button"
          className="fd-act"
          onClick={toggleLike}
          disabled={liking}
          aria-pressed={liked}
        >
          <IconHeart size={17} />
          <span className="ui-num">{likeCount}</span>
          <span className="ui-visually-hidden">{liked ? " likes, unlike" : " likes, like"}</span>
        </button>
        {/* Comments: toggles the thread; aria-expanded tells assistive tech the state, aria-controls names the region while it exists. */}
        <button
          type="button"
          className="fd-act"
          aria-expanded={open}
          aria-controls={open ? drawerId : undefined}
          onClick={() => setOpen((wasOpen) => !wasOpen)}
        >
          <IconComment size={17} />
          <span className="ui-num">{commentCount}</span>
          {/* The button's spoken name, since the icon is aria-hidden. */}
          <span className="ui-visually-hidden">{open ? " comments, hide" : " comments, show"}</span>
        </button>
        {/* Repost and bookmark figures removed: no backend behind them in 1on1. */}
      </footer>

      {/* Mounted only while open, so closed posts cost no comment request. */}
      {open ? (
        <CommentsDrawer
          postId={post.id}
          id={drawerId}
          onAdded={() => setAddedComments((count) => count + 1)}
        />
      ) : null}
    </article>
  );
}

// Loading placeholder: three card-shaped shimmers, hidden from assistive tech.
function Skeleton() {
  return (
    <div className="fd-skeleton" aria-hidden="true">
      {/* Three is enough to read as "a list is coming". */}
      <div className="fd-skeleton__card" />
      <div className="fd-skeleton__card" />
      <div className="fd-skeleton__card" />
    </div>
  );
}

// Route component for /feed.
export default function Feed() {
  // Viewer identity for the Delete control.
  const { user } = useAuth();
  // Stable loader so the feed is fetched once per mount.
  const load = useCallback(() => fetchFeed({ size: 20 }), []);
  // Feed fetch state.
  const { status, data, error, reload } = useResource(load);
  // Posts created in this visit, newest first — shown at the top immediately instead of refetching and re-ranking the feed.
  const [created, setCreated] = useState<FeedPost[]>([]);
  // Posts deleted in this visit, hidden without a refetch.
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(() => new Set());

  // Older pages fetched via "Show older posts", appended below the first page.
  const [older, setOlder] = useState<FeedPost[]>([]);
  // Cursor for the NEXT older page once one has been fetched here; undefined
  // means "use the first page's nextCursor".
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  // Locks the button while an older page loads.
  const [loadingMore, setLoadingMore] = useState(false);
  // A failed "older" fetch keeps what is shown and says why.
  const [moreError, setMoreError] = useState<string | null>(null);
  // The cursor "Show older posts" will send, or null when there is no more.
  const nextCursor = cursor !== undefined ? cursor : status === "ready" ? (data?.nextCursor ?? null) : null;

  /** Fetch the next keyset page and append it. */
  async function loadOlder() {
    // Nothing older, or already loading.
    if (!nextCursor || loadingMore) return;
    // Lock the button.
    setLoadingMore(true);
    // Fresh attempt.
    setMoreError(null);
    try {
      // Same size as the first page.
      const page = await fetchFeed({ cursor: nextCursor, size: 20 });
      // Appended: keyset pages are disjoint, so no merge logic is needed.
      setOlder((previous) => [...previous, ...page.content]);
      // null here hides the button.
      setCursor(page.nextCursor);
    } catch (failure) {
      // Server wording when there is one.
      setMoreError(failure instanceof Error ? failure.message : "Couldn't load older posts.");
    } finally {
      // Unlock either way.
      setLoadingMore(false);
    }
  }

  // 401 means "not signed in", which gets a login prompt rather than an error.
  const needsAuth =
    status === "failed" && error instanceof ApiError && error.status === 401;
  // Every other failure gets the message and a retry.
  const otherError = status === "failed" && !needsAuth;

  // Ids already placed, so a created post that also comes back in the feed isn't shown twice.
  const seen = new Set<string>();
  // Created posts first, then the first page, then older pages; minus deletions; deduped by id.
  const posts = [...created, ...(status === "ready" ? (data?.content ?? []) : []), ...older].filter((post) => {
    // Deleted in this visit.
    if (removedIds.has(post.id)) return false;
    // Already placed from the created list.
    if (seen.has(post.id)) return false;
    // First sighting.
    seen.add(post.id);
    // Keep.
    return true;
  });

  return (
    <AppShell>
      {/* Main content column. */}
      <main className="fd-main">
        {/* Page heading row. */}
        <div className="fd-head">
          {/* The route's only h1. */}
          <h1 className="fd-title">Your feed</h1>
          {/* Says where posts come from. */}
          <p className="ui-label">From the people you follow</p>
        </div>

        {/* Composer for signed-in viewers; a 401 means there's no one to post as. */}
        {needsAuth ? null : (
          <Composer onCreated={(post) => setCreated((previous) => [post, ...previous])} />
        )}

        {/* Shimmer while the first load runs. */}
        {status === "loading" ? <Skeleton /> : null}

        {needsAuth ? (
          // Not signed in: explain and offer login.
          <div className="fd-empty">
            <p className="fd-empty__title">Log in to see your feed</p>
            <p className="fd-empty__body">
              Your feed is built from the people you follow, so it only
              exists once you're signed in.
            </p>
            {/* Real navigation to the login route. */}
            <Link className="ui-btn ui-btn--sm" to="/login">
              Log in
            </Link>
          </div>
        ) : null}

        {otherError ? (
          // Any other failure: reason + retry.
          <div className="fd-empty">
            <p className="fd-empty__title">Couldn't load your feed</p>
            <p className="fd-empty__body">
              {error instanceof Error ? error.message : "Something went wrong."}
            </p>
            {/* Re-runs the feed fetch. */}
            <button
              type="button"
              className="ui-btn ui-btn--ghost ui-btn--sm"
              onClick={reload}
            >
              Try again
            </button>
          </div>
        ) : null}

        {status === "ready" && posts.length === 0 ? (
          // Real empty answer — never placeholder posts.
          <div className="fd-empty">
            <p className="fd-empty__title">Nothing here yet</p>
            <p className="fd-empty__body">
              Follow a few people and their posts will show up here — or write
              the first one above.
            </p>
          </div>
        ) : null}

        {/* The list itself. */}
        {posts.map((post) => (
          <PostCard
            key={post.id}
            post={post}
            viewerId={user?.id ?? null}
            onDeleted={(postId) => setRemovedIds((previous) => new Set(previous).add(postId))}
          />
        ))}

        {/* Keyset paging: shown only while the server says older posts exist. */}
        {nextCursor ? (
          <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={loadOlder} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Show older posts"}
          </button>
        ) : null}
        {/* Announced, and the posts already shown stay put. */}
        {moreError ? (
          <p className="ui-notice" role="alert">
            {moreError}
          </p>
        ) : null}
      </main>
    </AppShell>
  );
}

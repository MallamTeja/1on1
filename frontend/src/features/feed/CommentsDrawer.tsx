/**
 * A post's comment thread, opened inline under the post —
 * GET + POST /api/posts/{id}/comments.
 *
 * Mounted only while open, so a closed drawer costs no request. Comments are
 * served oldest-first, so the newest one belongs at the bottom, next to the
 * reply box. As with the notification tray, extra pages and freshly added
 * comments are overlays on the first page rather than a copied state, and
 * the merged list is deduped by id.
 */
// useCallback memoises the loader; useId ties the label to the textarea; useState holds overlays and the draft.
import { useCallback, useId, useState } from "react";
// FormEvent types the submit handler.
import type { FormEvent } from "react";
// Comment authors link to their profile, like post authors do.
import { Link } from "react-router-dom";
// Server-vs-transport distinction for the error line.
import { ApiError } from "../../lib/api";
// The project's fetch-state hook for the first page.
import { useResource } from "../../lib/useResource";
// Shared avatar initials and relative time.
// 1on1 split: initialsOf in usersApi, shortAge in feedApi (lib/types is auth-only).
import { initialsOf } from "../../lib/usersApi";
import { shortAge } from "../../lib/feedApi";
// Comment endpoints.
import { addComment, fetchComments } from "./api";
// Comment shape.
import type { CommentResponse } from "./types";

// Error text for any thrown value.
function messageOf(error: unknown): string {
  // ApiError/NetworkError both extend Error.
  return error instanceof Error ? error.message : "Something went wrong.";
}

// Pages after the first, loaded by "Show more comments".
type MorePages = { items: CommentResponse[]; page: number; hasNext: boolean };

export function CommentsDrawer({
  postId,
  id,
  onAdded,
}: {
  // Which post's thread.
  postId: string;
  // DOM id the post's Comments toggle points at via aria-controls.
  id: string;
  // Lets the post bump its displayed count without refetching itself.
  onAdded: () => void;
}) {
  // Label/textarea pairing.
  const fieldId = useId();
  // Stable per post so useResource fetches once per open.
  const loadFirst = useCallback(() => fetchComments(postId, 0), [postId]);
  // First page and its states.
  const { status, data, error, reload } = useResource(loadFirst);
  // Older-page overlay.
  const [more, setMore] = useState<MorePages | null>(null);
  // Comments posted in this session, appended at the bottom.
  const [added, setAdded] = useState<CommentResponse[]>([]);
  // Reply draft.
  const [draft, setDraft] = useState("");
  // In-flight flag for posting a reply.
  const [sending, setSending] = useState(false);
  // In-flight flag for loading another page.
  const [loadingMore, setLoadingMore] = useState(false);
  // Inline failure from either action.
  const [actionError, setActionError] = useState<string | null>(null);

  // Ids already placed, so a later page containing a just-added comment doesn't render it twice.
  const seen = new Set<string>();
  // Oldest-first: page 0, then later pages, then this session's replies; first occurrence wins.
  const comments = [...(data?.content ?? []), ...(more?.items ?? []), ...added].filter((comment) => {
    // Already placed from an earlier source.
    if (seen.has(comment.id)) return false;
    // First sighting.
    seen.add(comment.id);
    // Keep.
    return true;
  });
  // Latest loaded page decides whether another exists.
  const hasNext = more ? more.hasNext : (data?.hasNext ?? false);
  // @NotBlank on the server — same check here keeps the button honest.
  const canSend = draft.trim() !== "" && !sending;

  // Append the next page; ascending order means each page holds newer comments than the last.
  async function loadMore() {
    // Disable the button.
    setLoadingMore(true);
    // Fresh attempt.
    setActionError(null);
    // Release the flag whatever happens.
    try {
      // Page after the last loaded one.
      const page = (more?.page ?? 0) + 1;
      // Same size as page 0.
      const next = await fetchComments(postId, page);
      // Functional update against current state.
      setMore((previous) => ({ items: [...(previous?.items ?? []), ...next.content], page, hasNext: next.hasNext }));
    } catch (failure) {
      // Visible, retryable.
      setActionError(messageOf(failure));
    } finally {
      // Re-enable.
      setLoadingMore(false);
    }
  }

  // Post a reply.
  async function send(event: FormEvent<HTMLFormElement>) {
    // SPA: no page navigation.
    event.preventDefault();
    // Enter-key submit can bypass the disabled button; re-check here.
    if (!canSend) return;
    // Disable the form.
    setSending(true);
    // Fresh attempt.
    setActionError(null);
    // Failure must re-enable the form and keep the draft.
    try {
      // Raw text, not trimmed: the server's @NotBlank already rejects whitespace-only, and inner formatting is the author's.
      const created = await addComment(postId, draft);
      // Newest goes last in an oldest-first thread.
      setAdded((previous) => [...previous, created]);
      // Clear only after success, so a failed send never loses what was typed.
      setDraft("");
      // Post card bumps its count (the server already did: PostRepository.adjustCommentCount).
      onAdded();
    } catch (failure) {
      // 401 means the session lapsed; anything else, the server's or transport's words.
      setActionError(failure instanceof ApiError && failure.status === 401 ? "Log in again to comment." : messageOf(failure));
    } finally {
      // Re-enable.
      setSending(false);
    }
  }

  return (
    // section + aria-label makes the thread a navigable region; id is the toggle's aria-controls target.
    <section className="fd-comments" id={id} aria-label="Comments">
      {/* role=status announces the load politely. */}
      {status === "loading" ? (
        <p className="ui-label fd-comments__state" role="status">
          Loading comments…
        </p>
      ) : null}

      {/* First-page failure with a retry. */}
      {status === "failed" ? (
        <div className="fd-comments__state">
          {/* The reason. */}
          <p>Couldn't load comments: {messageOf(error)}</p>
          {/* Re-runs the first-page fetch. */}
          <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={reload}>
            Try again
          </button>
        </div>
      ) : null}

      {/* A real empty thread, stated plainly. */}
      {status === "ready" && comments.length === 0 ? (
        <p className="ui-label fd-comments__state">No comments yet. Start the conversation.</p>
      ) : null}

      {/* Thread, oldest at top. */}
      {comments.length > 0 ? (
        <ol className="fd-comments__list">
          {comments.map((comment) => (
            // One comment: avatar, name, age, body.
            <li className="fd-comment" key={comment.id}>
              {/* Avatar is decorative; the name link below carries the same destination for assistive tech. */}
              <Link to={`/profile/${comment.author.id}`} className="fd-avatar fd-avatar--sm" aria-hidden="true" tabIndex={-1}>
                {initialsOf(comment.author.fullName)}
              </Link>
              {/* Text column. */}
              <div className="fd-comment__main">
                {/* Name + age on one line. */}
                <div className="fd-comment__meta">
                  {/* Author profile link. */}
                  <Link to={`/profile/${comment.author.id}`} className="fd-comment__name">
                    {comment.author.fullName}
                  </Link>
                  {/* Exact instant available to tooltips/assistive tech. */}
                  <time className="ui-label" dateTime={comment.createdAt}>
                    {shortAge(comment.createdAt)}
                  </time>
                </div>
                {/* pre-wrap CSS keeps the author's line breaks; React escapes the text, so no injection. */}
                <p className="fd-comment__body">{comment.body}</p>
              </div>
            </li>
          ))}
        </ol>
      ) : null}

      {/* Later pages exist on the server. */}
      {hasNext ? (
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={loadMore} disabled={loadingMore}>
          {/* Progress text. */}
          {loadingMore ? "Loading…" : "Show more comments"}
        </button>
      ) : null}

      {/* Action failures are announced. */}
      {actionError ? (
        <p className="ui-notice" role="alert">
          {actionError}
        </p>
      ) : null}

      {/* Reply box. */}
      <form className="fd-comments__form" onSubmit={send}>
        {/* Label is visually hidden: the placeholder-like context is obvious, but screen readers still need a name. */}
        <label className="ui-visually-hidden" htmlFor={`${fieldId}-reply`}>
          Write a comment
        </label>
        {/* maxLength mirrors @Size(max = 5_000). */}
        <textarea
          id={`${fieldId}-reply`}
          className="ui-field__input fd-textarea"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          maxLength={5000}
          rows={2}
          placeholder="Write a comment…"
          disabled={sending}
        />
        {/* Disabled while blank or sending. */}
        <button type="submit" className="ui-btn ui-btn--sm" disabled={!canSend}>
          {/* Progress text. */}
          {sending ? "Sending…" : "Comment"}
        </button>
      </form>
    </section>
  );
}

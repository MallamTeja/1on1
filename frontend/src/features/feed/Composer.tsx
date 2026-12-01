/**
 * The feed's post composer — POST /api/posts.
 *
 * Offers TEXT, LINK and CODE — the three types 1on1's backend creates
 * (backend/src/routes/posts.js parseNewPost). IMAGE is hidden this wave: it
 * needs S3 presigned upload (a later parcel) and the server answers 400 to it.
 * VIDEO and POLL are not offered — no backend type exists for them.
 *
 * Client-side checks mirror PostService.validate one-for-one, plus one
 * product rule the server doesn't have: a 500-character body limit (see
 * BODY_LIMIT). The server stays the authority and its 400 message is shown
 * verbatim if it disagrees.
 *
 * Also rendered by pages/Dashboard.tsx inside its "New post" dialog, so the
 * exported props stay `{ onCreated }` and the body stays the first textarea
 * (the dialog focuses it on open).
 */
// Form state lives in the component; nothing outside needs it until a post is created.
import { useId, useState } from "react";
// FormEvent types the submit handler.
import type { FormEvent } from "react";
// Distinguish "server said no" from "server never answered" in the error line.
import { ApiError } from "../../lib/api";
// Same http(s)-only check the feed uses before rendering a link — reused so both sides agree on "valid URL".
// usersApi / feedApi instead of lib/types (auth-only in 1on1).
import { safeHttpUrl } from "../../lib/usersApi";
// The created post comes back in the feed's read shape.
import type { FeedPost } from "../../lib/feedApi";
// The create call.
import { createPost } from "./api";
// Request/enum shapes.
import type { CreatablePostType, PostCreateRequest, PostVisibility } from "./types";

// Product limit on the body. The backend allows 10,000 (PostCreateRequest @Size(max = 10_000)); 500 is a deliberate, client-side-only choice: roomier than X's 280, far tighter than LinkedIn's 3,000, so posts stay feed-sized. Counted in UTF-16 units, the same way Java's String.length and @Size count.
const BODY_LIMIT = 500;
// The counter turns to a warning (and shows the number) once this many characters or fewer remain — X's threshold.
const WARN_AT = 20;
// Ring radius in a 22-unit SVG box: 11 centre minus half the 2.5 stroke minus a hair, so the stroke never clips.
const RING_R = 9.5;
// Circumference: the dash length that represents "100% used".
const RING_C = 2 * Math.PI * RING_R;

// Per-type copy for the one extra field each non-TEXT type needs; null means "no extra field".
const EXTRA_FIELD: Record<CreatablePostType, { label: string; type: "url" | "text"; maxLength: number; placeholder: string } | null> = {
  // TEXT needs only the body.
  TEXT: null,
  // linkUrl: @Size(max = 2048), http(s) only.
  LINK: { label: "Link URL", type: "url", maxLength: 2048, placeholder: "https://…" },
  // codeLanguage: @Size(max = 40).
  CODE: { label: "Language", type: "text", maxLength: 40, placeholder: "e.g. TypeScript…" },
  // No IMAGE entry: image posts are hidden until S3 presigned upload exists.
};

// Body label per type: the body's role changes (content vs caption vs code), so the label should say which.
const BODY_LABEL: Record<CreatablePostType, string> = {
  // Required content.
  TEXT: "What's on your mind?",
  // Optional commentary on the link.
  LINK: "Say something about it (optional)",
  // Required code.
  CODE: "Code",
};

// Mirrors PostService.validate (plus the product limit): returns why the draft can't be sent, or null when it can.
function problemWith(type: CreatablePostType, body: string, extra: string): string | null {
  // The product limit applies to every type's body, so it's checked before the per-type rules.
  if (body.length > BODY_LIMIT) return `Trim this to ${BODY_LIMIT} characters or fewer.`;
  // Blank = empty after trimming, same as the server's isBlank.
  const hasBody = body.trim() !== "";
  // One switch per type, same order as the server's.
  switch (type) {
    // "body is required for a TEXT post"
    case "TEXT":
      return hasBody ? null : "Write something first.";
    // "linkUrl is required…" + "must be an http(s) URL"
    case "LINK":
      return safeHttpUrl(extra.trim()) ? null : "Add a link that starts with http:// or https://.";
    // "body and codeLanguage are required for a CODE post"
    case "CODE":
      return hasBody && extra.trim() !== "" ? null : "Add the code and its language.";
  }
}

// Parent receives the created post so it can show it immediately without refetching the whole feed.
export function Composer({ onCreated }: { onCreated: (post: FeedPost) => void }) {
  // Unique ids tie labels to inputs even if two composers ever render.
  const fieldId = useId();
  // Selected post type; TEXT is the common case.
  const [postType, setPostType] = useState<CreatablePostType>("TEXT");
  // Body text (content, caption or code depending on type).
  const [body, setBody] = useState("");
  // Audience; PUBLIC is the default because the feed is for sharing.
  const [visibility, setVisibility] = useState<PostVisibility>("PUBLIC");
  // The single type-specific field (link URL, language or image URL).
  const [extra, setExtra] = useState("");
  // Blocks double submit while the request is in flight.
  const [submitting, setSubmitting] = useState(false);
  // Server/transport failure text; validation hints are derived, not stored.
  const [error, setError] = useState<string | null>(null);
  // Set when Post is pressed on an invalid draft, so the hint shows even before anything was typed (the button stays enabled; see submit).
  const [tried, setTried] = useState(false);

  // Config for the extra field, or null for TEXT.
  const extraField = EXTRA_FIELD[postType];
  // Recomputed every render from current input — no stale "valid" flag to keep in sync.
  const problem = problemWith(postType, body, extra);
  // Hints once the viewer has typed or tried to post, so an untouched form isn't shouting at them.
  const touched = body !== "" || extra !== "" || tried;
  // Characters left under the product limit; negative once over, which the counter shows as-is (X style).
  const left = BODY_LIMIT - body.length;
  // Three counter states, derived each render: calm, warning near the limit, error past it.
  const level = left < 0 ? "over" : left <= WARN_AT ? "warn" : "ok";
  // TEXT and CODE can't be sent without a body; LINK treats it as optional commentary.
  const needsBody = postType === "TEXT" || postType === "CODE";
  // Post is disabled for the two cases the counter and the empty box already explain visually; a bad URL instead shows a hint on press (see submit).
  const blocked = submitting || level === "over" || (needsBody && body.trim() === "");

  // Submit handler: send, then reset on success.
  async function submit(event: FormEvent<HTMLFormElement>) {
    // SPA: no full-page form post.
    event.preventDefault();
    // Mirrors the disabled button, so an Enter-key submit can't bypass it.
    if (blocked) return;
    // Remaining problems (a missing or non-http URL): reveal the hint instead of a silently dead button.
    if (problem) {
      // Turns on the hint line below.
      setTried(true);
      // Nothing is sent.
      return;
    }
    // Disable controls.
    setSubmitting(true);
    // Clear the previous failure.
    setError(null);
    // Unused fields go as null so nothing from a previously selected type rides along.
    const request: PostCreateRequest = {
      // Selected type.
      postType,
      // Raw body, not trimmed: CODE indentation is meaningful. Blank goes as null.
      body: body.trim() === "" ? null : body,
      // Only LINK carries a link.
      linkUrl: postType === "LINK" ? extra.trim() : null,
      // Only CODE carries a language.
      codeLanguage: postType === "CODE" ? extra.trim() : null,
      // The chosen audience; enforced server-side on every read.
      visibility,
    };
    // Network or validation failures must re-enable the form.
    try {
      // 201 with the PostResponse.
      const created = await createPost(request);
      // Clear the draft so the next post starts empty.
      setBody("");
      // Clear the type-specific field too.
      setExtra("");
      // Back to the common type.
      setPostType("TEXT");
      // Audience is deliberately NOT reset: someone posting followers-only
      // usually keeps doing so, and a silent reset to PUBLIC would overshare.
      // Fresh form: no hint until the next attempt.
      setTried(false);
      // Parent prepends it to the feed.
      onCreated(created);
    } catch (failure) {
      // ApiError carries the server's message (e.g. a 400 from validate); anything else is a transport problem.
      setError(failure instanceof ApiError ? failure.message : "Couldn't reach the server. Try again.");
    } finally {
      // Re-enable whatever happened.
      setSubmitting(false);
    }
  }

  return (
    // aria-label names the form landmark for screen-reader navigation.
    <form className="fd-composer" onSubmit={submit} aria-label="Create a post">
      {/* Body field first: writing is the point, and the Dashboard dialog focuses the first textarea on open. */}
      <div className="ui-field">
        {/* Label text changes with type so it says what the field is for. */}
        <label className="ui-field__label" htmlFor={`${fieldId}-body`}>
          {BODY_LABEL[postType]}
        </label>
        {/* No maxLength at 500: like X, you can type past the limit and see how far over you are; 10,000 is the server's hard cap. Monospace for CODE so indentation lines up while typing. */}
        <textarea
          id={`${fieldId}-body`}
          className={postType === "CODE" ? "ui-field__input fd-textarea fd-textarea--code" : "ui-field__input fd-textarea"}
          value={body}
          onChange={(event) => setBody(event.target.value)}
          maxLength={10000}
          rows={postType === "CODE" ? 6 : 3}
          disabled={submitting}
          spellCheck={postType !== "CODE"}
          aria-invalid={level === "over" ? true : undefined}
        />
      </div>

      {/* The one type-specific field, when the type has one. */}
      {extraField ? (
        <div className="ui-field">
          {/* Visible label. */}
          <label className="ui-field__label" htmlFor={`${fieldId}-extra`}>
            {extraField.label}
          </label>
          {/* type="url" gives mobile keyboards a URL layout; validation still runs through problemWith. */}
          <input
            id={`${fieldId}-extra`}
            className="ui-field__input"
            type={extraField.type}
            value={extra}
            onChange={(event) => setExtra(event.target.value)}
            maxLength={extraField.maxLength}
            placeholder={extraField.placeholder}
            disabled={submitting}
            // Meaningful name for form tooling; matches the request field it feeds.
            name={postType === "LINK" ? "linkUrl" : "codeLanguage"}
            // Not an identity field: browser autofill suggestions would only get in the way.
            autoComplete="off"
            // URLs and language names aren't prose; red squiggles there are noise.
            spellCheck={false}
          />
        </div>
      ) : null}

      {error ? (
        // role=alert: a failed post must be announced.
        <p className="fd-composer__msg fd-composer__msg--error" role="alert">
          {error}
        </p>
      ) : touched && problem ? (
        // Polite hint explaining what's missing.
        <p className="fd-composer__msg" aria-live="polite">
          {problem}
        </p>
      ) : null}

      {/* Toolbar row, X style: what kind of post on the left, how much room is left and Post on the right. */}
      <div className="fd-composer__foot">
        {/* Visually hidden: the select's visible value ("Text", "Link"…) already says what it is; screen readers still get a name. */}
        <label className="ui-visually-hidden" htmlFor={`${fieldId}-type`}>
          Post type
        </label>
        {/* Changing type keeps the body (captions carry over) but clears the type-specific field, which means something else per type. */}
        <select
          id={`${fieldId}-type`}
          className="ui-field__input fd-composer__type"
          value={postType}
          onChange={(event) => {
            // Value is one of the options below, all CreatablePostType.
            setPostType(event.target.value as CreatablePostType);
            // A link URL is not a language; drop it.
            setExtra("");
          }}
          disabled={submitting}
        >
          {/* Option values are the exact enum constants the server expects. */}
          <option value="TEXT">Text</option>
          <option value="LINK">Link</option>
          <option value="CODE">Code</option>
          {/* "Image (by URL)" omitted: image posts wait for S3 presigned upload. */}
        </select>

        {/* Audience picker (1on1 addition). Visually hidden label for the same
            reason as Post type: the visible option text says what it is. */}
        <label className="ui-visually-hidden" htmlFor={`${fieldId}-visibility`}>
          Who can see this post
        </label>
        {/* Same control styling as the type select, so the toolbar reads as one row. */}
        <select
          id={`${fieldId}-visibility`}
          className="ui-field__input fd-composer__type"
          value={visibility}
          onChange={(event) => setVisibility(event.target.value as PostVisibility)}
          disabled={submitting}
        >
          {/* Values are the exact ck_post_visibility constants. */}
          <option value="PUBLIC">Public</option>
          <option value="FOLLOWERS">Followers</option>
          <option value="PRIVATE">Only me</option>
        </select>

        {/* Counter and button travel together to the right edge. */}
        <div className="fd-composer__send">
          {/* Only once there's something typed, like X: an empty ring is noise. */}
          {body.length > 0 ? (
            // Modifier class picks the ring colour: spruce, clay near the limit, brick past it.
            <span className={`fd-ring fd-ring--${level}`}>
              {/* Decorative: the number beside it and the live region carry the meaning. */}
              <svg className="fd-ring__svg" width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
                {/* Full grey track, so the filled arc reads as a share of a whole. */}
                <circle className="fd-ring__track" cx="11" cy="11" r={RING_R} fill="none" strokeWidth="2.5" />
                {/* Filled arc: the dash offset hides the unused share; capped at 100% so an over-limit draft shows a full ring, not a wrapped one. Rotated so it starts at 12 o'clock. */}
                <circle
                  className="fd-ring__bar"
                  cx="11"
                  cy="11"
                  r={RING_R}
                  fill="none"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeDasharray={RING_C}
                  strokeDashoffset={RING_C * (1 - Math.min(body.length / BODY_LIMIT, 1))}
                  transform="rotate(-90 11 11)"
                />
              </svg>
              {/* The number appears only near or past the limit — the ring alone is enough when there's room. */}
              {level === "ok" ? null : <span className="fd-ring__count ui-num">{left}</span>}
            </span>
          ) : null}
          {/* Always mounted, so screen readers register it before it speaks. Its text only changes at the two thresholds, so it announces twice at most — never once per keystroke. */}
          <span className="ui-visually-hidden" aria-live="polite">
            {level === "over"
              ? `Over the ${BODY_LIMIT}-character limit.`
              : level === "warn"
                ? `${WARN_AT} or fewer characters left.`
                : ""}
          </span>
          {/* Disabled while sending, over the limit, or empty when a body is required; a bad URL shows a hint on press instead (see submit). */}
          <button type="submit" className="ui-btn ui-btn--sm" disabled={blocked}>
            {/* Progress text while sending. */}
            {submitting ? "Posting…" : "Post"}
          </button>
        </div>
      </div>
    </form>
  );
}

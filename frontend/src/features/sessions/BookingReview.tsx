// Wave 7: "Leave a review" inside a COMPLETED booking's detail.
// Local form state; useCallback keeps the loader stable for useResource.
import { useCallback, useState } from "react";
// Same filled star the profile uses, so a rating looks the same everywhere.
import { IconStar } from "../../components/Icons";
// The repo's fetch-state hook: loading / ready / failed + reload.
import { useResource } from "../../lib/useResource";
// Booking-review endpoints and the shared ReviewResponse type.
import { createReview, fetchBookingReviews, type ReviewResponse } from "../../lib/reviewsApi";
// Feature styles (ss- prefix).
import "./sessions.css";

/** 1..5, the only ratings the server accepts. */
const STARS = [1, 2, 3, 4, 5] as const;

/** Read-only stars + body for a review that already exists. */
function ReviewReadOnly({ review }: { review: ReviewResponse }) {
  return (
    <div className="ss-note" data-testid="review-mine">
      {/* Label says whose review this is; edits don't exist by design. */}
      <p className="ui-label">Your review</p>
      {/* Text alternative for the decorative stars. */}
      <p className="ss-stars-static" aria-label={`You rated ${review.rating} out of 5`}>
        {/* Filled stars up to the rating, dimmed after, so 3/5 reads at a glance. */}
        {STARS.map((n) => (
          <span key={n} className={n <= review.rating ? "is-on" : undefined} aria-hidden="true">
            <IconStar size={16} />
          </span>
        ))}
      </p>
      {/* Rating-only reviews have no body; render nothing rather than "null". */}
      {review.body ? <p className="ss-review__body">{review.body}</p> : null}
    </div>
  );
}

/**
 * Fetches this booking's reviews (only while the detail is open — the parent
 * mounts this inside BookingDetail) and shows either the viewer's review or
 * the form to leave one.
 */
export function BookingReview({ bookingId, viewerId }: { bookingId: string; viewerId: string }) {
  // Keyed on the booking, so another detail refetches.
  const load = useCallback(() => fetchBookingReviews(bookingId), [bookingId]);
  // Same fetch-state contract as the rest of the page.
  const { status, data, reload } = useResource(load);
  // Chosen star count; 0 = none yet, which keeps submit disabled.
  const [rating, setRating] = useState(0);
  // Optional text, capped at the server's 2000 chars by maxLength.
  const [body, setBody] = useState("");
  // True for the POST round trip, to lock the form.
  const [sending, setSending] = useState(false);
  // Server wording on failure (409 already reviewed, 403 not a party, …).
  const [error, setError] = useState<string | null>(null);
  // The 201 response; once set, the thank-you replaces the form.
  const [created, setCreated] = useState<ReviewResponse | null>(null);

  // Loading: a short placeholder line instead of nothing.
  if (status === "loading") {
    // role=status announces it without moving focus.
    return (
      <p className="ss-muted" role="status">
        Loading reviews…
      </p>
    );
  }
  // Failure: the form can't know if you already reviewed, so retry first.
  if (status === "failed") {
    // role=alert so the failure is announced.
    return (
      <div className="ss-actions__row" role="alert">
        {/* Plain cause; a retry fixes the usual network blip. */}
        <p className="ss-error">Couldn't load reviews for this session.</p>
        {/* One click to try again. */}
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={reload}>
          Try again
        </button>
      </div>
    );
  }

  // Just submitted: thank the user with the number they chose.
  if (created) {
    // role=status so the confirmation is read out after submit.
    return (
      <p className="ss-thanks" role="status" data-testid="review-thanks">
        Thanks — you rated {created.rating}★
      </p>
    );
  }
  // Any review written by the viewer means the form must not show (no edits).
  const mine = data?.content.find((review) => review.reviewerId === viewerId);
  // Already reviewed: show it read-only.
  if (mine) return <ReviewReadOnly review={mine} />;

  /** POST the review; on 201 swap the form for the thank-you. */
  async function submit() {
    // Lock the form for the round trip.
    setSending(true);
    // A retry shouldn't show the previous failure.
    setError(null);
    try {
      // Blank body is left out so the server stores null, not "".
      const review = await createReview(bookingId, body.trim() ? { rating, body: body.trim() } : { rating });
      // The server's copy is the truth (it derives the reviewee).
      setCreated(review);
    } catch (err) {
      // ApiError carries the server's message; show it verbatim.
      setError(err instanceof Error ? err.message : "That didn't work. Try again.");
    } finally {
      // Unlock whether it worked or not.
      setSending(false);
    }
  }

  return (
    <form
      className="ss-form ss-review"
      onSubmit={(e) => {
        // SPA: no page reload on submit.
        e.preventDefault();
        // Guard: submit is disabled at 0, but Enter in a field could still fire.
        if (rating > 0) submit();
      }}
    >
      {/* fieldset + legend give the radios a group name for screen readers. */}
      <fieldset className="ss-stars" disabled={sending}>
        <legend className="ui-field__label">Leave a review</legend>
        {/* Native radios: arrow keys, one tab stop and checked state come free. */}
        <div className="ss-stars__row">
          {STARS.map((n) => (
            <label
              key={n}
              // Lit up to the chosen rating, so the row reads as "N of 5".
              className={`ss-star${n <= rating ? " is-on" : ""}`}
              // Smoke hook on the visible hit target; clicking it checks the radio.
              data-testid={`review-star-${n}`}
            >
              <input
                type="radio"
                className="ui-visually-hidden"
                // One name = one radio group, so only one can be checked.
                name={`review-rating-${bookingId}`}
                value={n}
                checked={rating === n}
                onChange={() => setRating(n)}
                // The star is an icon, so the accessible name is spelled out.
                aria-label={`${n} star${n === 1 ? "" : "s"}`}
              />
              {/* Decorative: the radio's aria-label already names it. */}
              <IconStar size={24} />
            </label>
          ))}
        </div>
      </fieldset>
      {/* Visible label keeps the field's purpose clear without a placeholder. */}
      <label className="ui-field__label" htmlFor={`ss-review-body-${bookingId}`}>
        What was it like? (optional)
      </label>
      <textarea
        id={`ss-review-body-${bookingId}`}
        className="ui-field__input ss-form__text"
        rows={3}
        // Mirrors the server's 2000-char cap.
        maxLength={2000}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        disabled={sending}
      />
      {/* No edits later, so say it before the click, not after. */}
      <p className="ui-field__hint">Reviews can't be edited after you post them.</p>
      {/* Send sits alone: there is nothing to back out of. */}
      <div className="ss-actions__row">
        {/* Disabled until a star is chosen, so the click always means something. */}
        <button type="submit" className="ui-btn ui-btn--sm" disabled={sending || rating === 0} data-testid="review-submit">
          {sending ? "Posting…" : "Post review"}
        </button>
      </div>
      {/* role=alert so a failed post is announced, not just painted. */}
      {error ? (
        <p className="ss-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

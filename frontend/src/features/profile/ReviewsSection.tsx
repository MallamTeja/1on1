// useCallback memoises the loader so useResource fetches once per profile.
import { useCallback } from "react";
// Each review links to its author's profile.
import { Link } from "react-router-dom";
// Shared fetch-state hook (project standard for load/fail/retry).
import { useResource } from "../../lib/useResource";
// Same star glyph the profile hero uses for the average, for visual consistency.
import { IconStar } from "../../components/Icons";
// Public reviews for a user.
import { fetchReviews } from "./api";

/**
 * Public reviews on a profile (GET /api/users/{userId}/reviews).
 *
 * ReviewResponse carries only `reviewerId`, not a name — fetching every
 * reviewer's profile would be N extra requests per page view, so each review
 * links to its author instead. If names matter, the fix is server-side: add a
 * UserSummary to ReviewResponse, the way OfferingResponse carries `provider`.
 */
export function ReviewsSection({ userId }: { userId: string }) {
  // Stable per profile id, so navigating between profiles refetches.
  const load = useCallback(() => fetchReviews(userId), [userId]);
  // reload backs the Retry button.
  const { status, data, reload } = useResource(load);

  // Secondary section: no placeholder while it loads.
  if (status === "loading") return null;
  // A failure gets a retry, not silence — the hero's "(n reviews)" would
  // otherwise promise reviews that never appear.
  if (status === "failed") {
    return (
      <section className="pf-card" aria-labelledby="pf-reviews-title">
        <h2 className="pf-card__title" id="pf-reviews-title">
          Reviews
        </h2>
        <div className="pf-empty-block">
          <p>Reviews couldn't be loaded.</p>
          <button type="button" className="ui-btn ui-btn--sm ui-btn--ghost" onClick={reload}>
            Retry
          </button>
        </div>
      </section>
    );
  }
  // The rows (empty when none); `?? []` guards the impossible no-data ready state.
  const reviews = data?.content ?? [];
  // No reviews: the hero already says "No reviews yet", so no second empty card.
  if (reviews.length === 0) return null;

  return (
    <section className="pf-card" aria-labelledby="pf-reviews-title">
      <div className="pf-card__head">
        <h2 className="pf-card__title" id="pf-reviews-title">
          Reviews
        </h2>
        {/* totalElements, not the page length: says how many exist overall. */}
        <span className="ui-label">{data?.totalElements ?? reviews.length} total</span>
      </div>
      <ul className="pf-reviews">
        {reviews.map((review) => (
          <li className="pf-review" key={review.id}>
            {/* The rating as text for screen readers; stars are decoration. */}
            <p className="pf-review__rating" aria-label={`Rated ${review.rating} out of 5`}>
              {/* rating is 1–5 (ck_review_rating), so this draws 1–5 stars. */}
              {Array.from({ length: review.rating }, (_, i) => (
                <IconStar key={i} size={14} />
              ))}
            </p>
            {/* Rating-only reviews have no body; render nothing rather than "null". */}
            {review.body ? <p className="pf-review__body">{review.body}</p> : null}
            <p className="pf-item__date">
              {/* Locale date: the review's age matters more than its exact time. */}
              {new Date(review.createdAt).toLocaleDateString(undefined, {
                day: "numeric",
                month: "short",
                year: "numeric",
              })}
              {" · "}
              {/* Only an id is available (see the component comment). */}
              <Link to={`/user/${review.reviewerId}`}>View reviewer</Link>
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

// useRef: the phone "Filters" toggle takes focus back when the panel closes on submit.
import { useCallback, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { AppShell } from "../components/AppShell";
// usersApi, not lib/api + lib/types: in 1on1 those hold the auth surface only.
import { followUser, initialsOf, searchPeople, unfollowUser } from "../lib/usersApi";
import { useResource } from "../lib/useResource";
import { useAuth } from "../lib/auth";
import type { UserSummary } from "../lib/usersApi";
import "./search.css";

/* No QUICK_SEARCHES chips (the donor had four, e.g. "React · 3+ years · free
   sessions"): GET /api/users/search matches a NAME substring, so those phrases
   could only ever return "No one matched". They return when search grows
   skill/availability matching. */

// No `skill` filter: skill tables are a later parcel and the server answers
// 400 "Skill search is not available yet." to a skill param.
type Filters = { location: string; providersOnly: boolean };
// Starting point and the "clear everything" target.
const EMPTY_FILTERS: Filters = { location: "", providersOnly: false };

function PersonCard({ person }: { person: UserSummary }) {
  const { user } = useAuth();
  const navigate = useNavigate();

  /* Seeded from the server's own view of the edge. `followedByViewer` is null
     for an anonymous viewer, which reads the same as "not following". */
  const [following, setFollowing] = useState(person.followedByViewer === true);
  const [inFlight, setInFlight] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  async function toggleFollow() {
    /* Signed out, this request can only come back 401, and the viewer would be
       left watching a button that did nothing. Send them somewhere useful
       instead of spending the round trip. */
    if (!user) {
      navigate("/login");
      return;
    }

    const next = !following;
    setFollowing(next); // optimistic: the label moves first
    setInFlight(true);
    setFailed(null);

    try {
      if (next) await followUser(person.id);
      else await unfollowUser(person.id);
    } catch (error) {
      setFollowing(!next); // put it back where the server still has it
      setFailed(error instanceof Error ? error.message : "That didn't work.");
    } finally {
      setInFlight(false);
    }
  }

  return (
    <article className="dc-card">
      <div className="dc-card__head">
        {/* Duplicate of the name link below, so hidden from assistive tech and skipped by Tab (was focusable while aria-hidden, a WCAG trap). Inline styles moved to search.css. */}
        <Link to={`/profile/${person.id}`} className="dc-avatar" aria-hidden="true" tabIndex={-1}>
          {initialsOf(person.fullName)}
        </Link>
        <div className="dc-card__who">
          {/* The accessible link to the profile; styling lives in .dc-card__name. */}
          <Link to={`/profile/${person.id}`} className="dc-card__name">
            {person.fullName}
          </Link>
          {person.headline ? (
            <span className="dc-card__role">{person.headline}</span>
          ) : null}
        </div>
      </div>

      <div className="dc-card__meta">
        {person.location ? <span>{person.location}</span> : null}
        {/* Loose != is deliberate, and stays even though the backend now sends
            an explicit null (application.yml, default-property-inclusion):
            it is correct whether the key arrives as null or is missing, and a
            strict !== null here is what white-screened this page once. */}
        {person.ratingAvg != null ? (
          <span>
            <span className="ui-num">{person.ratingAvg.toFixed(1)}</span>
            {" · "}
            {person.ratingCount} review{person.ratingCount === 1 ? "" : "s"}
          </span>
        ) : (
          <span>No reviews yet</span>
        )}
      </div>

      <div className="dc-card__foot">
        {person.isProvider ? (
          <span className="ui-pill">Offers sessions</span>
        ) : (
          <span />
        )}
        <button
          type="button"
          className={`ui-btn ui-btn--sm${following ? " ui-btn--ghost" : ""}`}
          onClick={toggleFollow}
          /* The server is idempotent, but a second tap mid-flight would still
             race two calls to opposite conclusions about the end state. */
          disabled={inFlight}
          aria-pressed={following}
          /* 24 cards each showing the word "Follow" are indistinguishable
             without the name attached. */
          aria-label={`${following ? "Unfollow" : "Follow"} ${person.fullName}`}
        >
          {following ? "Following" : "Follow"}
        </button>
      </div>

      {failed ? (
        <p className="dc-card__error" role="status">
          {failed}
        </p>
      ) : null}
    </article>
  );
}

function Skeleton() {
  return (
    <div className="dc-skeleton" aria-hidden="true">
      <div className="dc-skeleton__card" />
      <div className="dc-skeleton__card" />
      <div className="dc-skeleton__card" />
      <div className="dc-skeleton__card" />
    </div>
  );
}

export default function Search() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";

  // `draft` is what the filter inputs show live; `filters` is what was last
  // submitted and actually drives the request, so typing a skill doesn't
  // refetch on every keystroke.
  const [draft, setDraft] = useState<Filters>(EMPTY_FILTERS);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);

  const load = useCallback(
    () =>
      searchPeople({
        q,
        location: filters.location,
        providersOnly: filters.providersOnly,
        size: 24,
      }),
    [q, filters],
  );
  const { status, data, error, reload } = useResource(load);

  const people: UserSummary[] = status === "ready" ? (data?.content ?? []) : [];

  // Below 768 the filter form hides behind a toggle so results start near the
  // top of a phone screen; closed by default because the top-bar query is the
  // main way in. Ignored by CSS at tablet width and up, where the form always shows.
  const [filtersOpen, setFiltersOpen] = useState(false);
  // Focus lands here when submit closes the panel, so keyboard and screen-reader
  // users are not dropped on <body> after the button they pressed disappears.
  const filtersToggleRef = useRef<HTMLButtonElement>(null);

  // Counts the SUBMITTED filters, not the draft: the toggle label should say
  // what is shaping the results now, not what is half-typed in a closed panel.
  const activeFilterCount =
    // A non-empty location narrows the results.
    (filters.location.trim() ? 1 : 0) +
    // And the providers-only checkbox.
    (filters.providersOnly ? 1 : 0);
  // Separates "nothing matched what you asked for" (offer a reset) from
  // "there is nobody to show at all" (a reset would do nothing).
  const hasCriteria = q.trim() !== "" || activeFilterCount > 0;

  // The server reports the full match count; the page only asks for 24, so
  // without this the cap is silent and 46 matches look like 24.
  const total = status === "ready" ? (data?.totalElements ?? people.length) : 0;
  // hasNext is the server's own word that more pages exist; trust it over arithmetic.
  const truncated = status === "ready" && data?.hasNext === true;
  // One sentence per state for the live region, so screen-reader users hear
  // the outcome of a search they cannot see land.
  const statusText =
    status === "loading"
      ? // Says what is loading, not just that something is.
        "Searching…"
      : status === "ready" && people.length > 0
        ? truncated
          ? // Honest about the cap until the page grows pagination.
            `Showing ${people.length} of ${total} people`
          : // Singular/plural, so "1 people" never ships.
            `${total} ${total === 1 ? "person" : "people"}`
        : status === "ready"
          ? // Spoken only; the empty block below says it visibly.
            "No one matched"
          : // The error block announces itself with role="alert".
            "";
  // Visible only when it adds information; otherwise it stays mounted (a live
  // region must exist before its text changes) but takes no layout space.
  const statusVisible = status === "loading" || people.length > 0;

  function submitFilters(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFilters(draft);
    reload();
    // On a phone the results sit under the form; closing it shows them at once.
    setFiltersOpen(false);
    // The submit button just vanished on a phone; hand focus to the toggle that
    // reopens the panel. A no-op on desktop, where the toggle is display:none.
    filtersToggleRef.current?.focus();
  }

  // The one-click way out of a zero-result search (empty-states rule): drops the
  // query and every filter, draft included, so the inputs don't contradict the results.
  function clearAll() {
    // Inputs empty out, so what the form shows matches what was searched.
    setDraft(EMPTY_FILTERS);
    // Drives the refetch: a new filters object means a new loader in useResource.
    setFilters(EMPTY_FILTERS);
    // Removes ?q=, the same param the top-bar search box writes.
    setParams({});
  }

  return (
    <AppShell>
      <main className="dc-main">
        <div className="dc-head">
          <h1 className="dc-title">Discover people</h1>
          {/* dc-head__sub: echoes the user's own query, which can be one long
              unbroken string, so it gets a wrap rule the shared label lacks. */}
          <p className="ui-label dc-head__sub">
            {/* "by name" rather than the donor's "by skill … availability":
                say only what the search can actually do today. */}
            {q ? `Results for "${q}"` : "Find people by name and location"}
          </p>
        </div>

        {/* Phone-only disclosure for the filter form; display:none from 768 up,
            where the form is always visible and the button would do nothing. */}
        <button
          type="button"
          ref={filtersToggleRef}
          className="ui-btn ui-btn--ghost ui-btn--sm dc-filters-toggle"
          onClick={() => setFiltersOpen((open) => !open)}
          // Tells assistive tech the button shows and hides a region.
          aria-expanded={filtersOpen}
          // Names that region, so the relationship is explicit.
          aria-controls="dc-filters"
        >
          {/* The count says filters are shaping the results even while the panel is shut. */}
          {activeFilterCount > 0 ? `Filters (${activeFilterCount})` : "Filters"}
        </button>

        <form
          id="dc-filters"
          // The --open modifier only matters below 768, where a closed form is hidden.
          className={`dc-filters${filtersOpen ? " dc-filters--open" : ""}`}
          onSubmit={submitFilters}
        >
          {/* Skill field omitted until skills are searchable (see Filters). */}
          <label className="dc-filter" htmlFor="dc-location">
            <span className="ui-field__label">Location</span>
            <input
              className="ui-field__input"
              id="dc-location"
              name="location"
              type="text"
              // Example placeholders end in an ellipsis (web-interface guidelines).
              placeholder="e.g. Bengaluru…"
              autoComplete="off"
              value={draft.location}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, location: event.target.value }))
              }
            />
          </label>

          <label className="dc-toggle" htmlFor="dc-providers-only">
            <input
              type="checkbox"
              id="dc-providers-only"
              name="providersOnly"
              checked={draft.providersOnly}
              onChange={(event) =>
                setDraft((prev) => ({
                  ...prev,
                  providersOnly: event.target.checked,
                }))
              }
            />
            <span>Offers sessions</span>
          </label>

          <button type="submit" className="ui-btn ui-btn--sm dc-filters__submit">
            Search
          </button>
        </form>

        {/* Always mounted: a live region only announces changes it was already
            present for. Visible as a count when it says something the page
            doesn't; otherwise visually hidden but still read aloud. */}
        <p
          className={statusVisible ? "ui-label dc-count" : "ui-visually-hidden"}
          role="status"
        >
          {statusText}
        </p>

        {status === "loading" ? <Skeleton /> : null}

        {status === "failed" ? (
          // role="alert": a failed search is urgent enough to interrupt, and the
          // status line above stays silent for this state to avoid a double read.
          <div className="dc-empty" role="alert">
            <p className="dc-empty__title">Couldn't run that search</p>
            <p className="dc-empty__body">
              {error instanceof Error ? error.message : "Something went wrong."}
            </p>
            <button
              type="button"
              className="ui-btn ui-btn--ghost ui-btn--sm"
              onClick={reload}
            >
              Try again
            </button>
          </div>
        ) : null}

        {/* Filtered-zero: something the viewer asked for ruled everyone out,
            so name it and give a one-click way back to everyone. */}
        {status === "ready" && people.length === 0 && hasCriteria ? (
          <div className="dc-empty">
            <p className="dc-empty__title">
              {/* Quoting the query shows exactly what found nothing; filters alone get a generic line. */}
              {q.trim() ? `No one matched "${q.trim()}"` : "No one matched these filters"}
            </p>
            <p className="dc-empty__body">
              {/* Concrete next moves, in the order most likely to help. */}
              {/* "part of the name" replaces the donor's "broader skill": name is what q matches. */}
              Check the spelling, try part of the name or a nearby city, or clear
              everything to see all people.
            </p>
            <button type="button" className="ui-btn ui-btn--sm" onClick={clearAll}>
              {/* Verb-first and literal: the button does exactly this. */}
              Clear search and filters
            </button>
          </div>
        ) : null}

        {/* True zero: no query, no filters, still nobody. A reset would do
            nothing, so this explains instead of offering a dead button. */}
        {status === "ready" && people.length === 0 && !hasCriteria ? (
          <div className="dc-empty">
            <p className="dc-empty__title">No profiles to show yet</p>
            <p className="dc-empty__body">
              {/* Says what will fill the space, so the blank reads as "early", not "broken". */}
              People appear here once they join and fill in a profile.
            </p>
          </div>
        ) : null}

        {people.length > 0 ? (
          <div className="dc-grid">
            {people.map((person) => (
              <PersonCard key={person.id} person={person} />
            ))}
          </div>
        ) : null}
      </main>
    </AppShell>
  );
}

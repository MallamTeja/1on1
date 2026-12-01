// Link: the one live action on this page (your profile) is client-side navigation.
import { Link } from "react-router-dom";
// The signed-in chrome every logged-in page renders inside.
import { AppShell } from "../components/AppShell";
// Arrow glyph on the profile call-to-action, same as the donor's "See all" links.
import { IconArrowRight } from "../components/Icons";
// Page styles, ported byte-for-byte from 1on1_sb; every class below is .db-*.
import "./dashboard.css";

/*
 * PORT NOTE — 1on1_sb pages/Dashboard.tsx, reduced to what 1on1 can serve.
 *
 * The donor's layout and class names are kept so the page looks the same, but
 * every data panel it drew depends on an endpoint that arrives in a LATER wave:
 *
 *   feed preview + "New post" (Composer)   GET /api/feed, POST /api/posts      Feed/Search wave
 *   Discover chips                         skill/availability search           later (name search only today)
 *   Upcoming, Requests to answer           GET /api/bookings/me, transitions   Offerings/Sessions/Bookings wave
 *   Your availability                      GET /api/users/:id/offerings        Offerings/Sessions/Bookings wave
 *
 * Each card shows the empty state that is TRUE today — none of those records
 * can exist yet — and never placeholder data. When a wave lands, re-port that
 * panel from the donor (its useResource loader, CardError, PostPreview,
 * NewPostDialog and the features/sessions helpers) rather than growing this
 * stub. The donor imported features/feed, features/sessions and feed.css for
 * those panels; none of that is pulled in here.
 */
export default function Dashboard() {
  return (
    // The aside prop gives the donor's right-hand column of cards.
    <AppShell
      aside={
        // Same wrapper class as the donor so the column keeps its spacing.
        <aside className="db-side">
          {/* Upcoming: no bookings table exists yet, so nothing can be scheduled. */}
          <section className="db-card db-card--empty">
            {/* No "All sessions" link: /sessions has no route this wave. */}
            <header className="db-card__head">
              <h2 className="db-card__title">Upcoming</h2>
            </header>
            {/* True today; the donor's Discover link is dropped with /search. */}
            <p className="db-empty">Nothing scheduled.</p>
          </section>

          {/* Requests: same reason — booking requests need the bookings wave. */}
          <section className="db-card db-card--empty">
            <header className="db-card__head">
              <h2 className="db-card__title">Requests to answer</h2>
            </header>
            {/* The donor's own empty copy, which is accurate here. */}
            <p className="db-empty">No requests waiting on you.</p>
          </section>

          {/* Availability: offerings arrive with the Offerings/Sessions/Bookings wave. */}
          <section className="db-card db-card--empty">
            <h2 className="db-card__title">Your availability</h2>
            {/* Says why there is no "Publish" button, instead of a dead link. */}
            <p className="db-empty">
              Publishing session slots isn't available yet. Your profile is
              where people will find them once it is.
            </p>
          </section>
        </aside>
      }
    >
      {/* Main column: the donor's feed area. */}
      <main className="db-feed">
        <div className="db-feed__head">
          {/* Title block kept verbatim; the "New post" button is left out
              until POST /api/posts exists. */}
          <div className="db-feed__heading">
            <h1 className="db-feed__title">Your feed</h1>
            <p className="ui-label">From the people you follow</p>
          </div>
        </div>

        {/* Empty feed, stated plainly: finding and following people works
            today (Discover), showing their posts needs the Feed wave. */}
        <p className="db-empty">
          Posts from people you follow will appear here once posting opens. You
          can already find people on{" "}
          {/* Real route since wave 2 (Search). */}
          <Link to="/search">Discover</Link> and follow them.
        </p>

        {/* The one working destination from here: your own profile (read,
            edit, follower counts). Same ghost-button styling as the donor's
            "See all on Feed" link it replaces. */}
        <Link className="ui-btn ui-btn--ghost ui-btn--sm db-feed__all" to="/profile">
          View your profile
          <IconArrowRight size={16} />
        </Link>
      </main>
    </AppShell>
  );
}

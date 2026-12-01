// useEffect is gone with the unread-count fetch (see unreadCount below).
import { useState } from "react";
import type { ReactNode } from "react";
import { Link, NavLink, useNavigate, useSearchParams } from "react-router-dom";
import { Brand } from "./Brand";
// AiPanel is not imported: the assistant is parked this wave (Gemini vs
// AWS-only is undecided), so its drawer and trigger are left out below.
import { useAuth } from "../lib/auth";
// logout revokes the refresh-token family server-side before we forget it here.
// From usersApi, not lib/api: 1on1's api.ts exports only the auth calls, and
// initialsOf lives beside the profile types instead of in lib/types.ts.
import { initialsOf, logout } from "../lib/usersApi";
import {
  IconBell,
  IconCalendar,
  IconCompass,
  IconHome,
  // The sign-out glyph for the top-bar logout button.
  IconLogout,
  IconMessage,
  IconSearch,
  IconUser,
} from "./Icons";
import "./appShell.css";

/**
 * The signed-in chrome: top bar with the assistant trigger in its right-hand
 * cluster, left nav rail, and the assistant drawer sliding in from the
 * right. Every signed-in page renders inside it, so the navigation and the
 * search box exist in exactly one place.
 */

type NavEntry = {
  icon: typeof IconHome;
  label: string;
  to?: string;
  /**
   * Marks the one entry whose badge is the unread-notification count. Both nav
   * badges used to be hardcoded strings ("2" sessions, "5" notifications) that
   * every signed-in page showed as if they were real. Notifications has a real
   * endpoint, so it reads from it; Sessions has no count endpoint yet (booking
   * is still being built), so it carries no badge rather than a made-up one.
   */
  showsUnread?: boolean;
  /**
   * The entry goes to the same route as the top bar's search field (/search),
   * so below 480px, where the bottom nav can only fit five readable labels,
   * it is the slot that gives way (appShell.css, .app-nav__slot--dup). Same
   * "one control per job" rule as .app-top__dup.
   */
  dupOfSearch?: boolean;
};

const NAV: NavEntry[] = [
  { icon: IconHome, label: "Home", to: "/dashboard" },
  // No `to` yet: /feed arrives with the Feed/Search wave. Without a route a
  // link would hit App.tsx's catch-all and bounce to the landing page.
  { icon: IconCompass, label: "Feed" },
  // dupOfSearch: the top-bar search will submit to /search. No `to` until the
  // Feed/Search wave ports that page.
  { icon: IconSearch, label: "Discover", dupOfSearch: true },
  // No `to` until the Offerings/Sessions/Bookings wave ports SessionsPage.
  { icon: IconCalendar, label: "Sessions" },
  // No `to` on purpose: the backend has no direct-messages endpoint, so this
  // stays a disabled entry rather than a link to a page that can't work.
  { icon: IconMessage, label: "Messages" },
  // No `to` until the Notifications wave ports the tray; showsUnread stays so
  // the badge lights up the day both the route and the count endpoint land.
  { icon: IconBell, label: "Notifications", showsUnread: true },
  { icon: IconUser, label: "Profile", to: "/profile" },
];

export function AppShell({
  children,
  aside,
}: {
  children: ReactNode;
  /** The right-hand column. Omit it and the main content takes the width. */
  aside?: ReactNode;
}) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [query, setQuery] = useState(params.get("q") ?? "");
  // setSession(null) is how logout forgets the in-memory token and user.
  const { user, setSession } = useAuth();
  const displayName = user?.fullName ?? "";
  const initials = user ? initialsOf(user.fullName) : "";
  // Disables the logout button so a double click can't fire two requests.
  const [loggingOut, setLoggingOut] = useState(false);

  // The unread badge count. Fixed at 0 this wave: GET
  // /api/notifications/unread-count arrives with the Notifications wave, and a
  // badge must never show a number the server did not send. Restore the donor's
  // fetch + "notifications:changed" listener effect when that endpoint exists.
  const unreadCount = 0;

  /**
   * Revoke the refresh-token family server-side, then forget the session
   * here regardless of how that call went: a network failure must not leave
   * someone stuck signed in on a shared machine.
   */
  async function handleLogout() {
    // Lock the button for the duration of the request.
    setLoggingOut(true);
    // Set only when the server didn't confirm; shown on /login.
    let notice: string | null = null;
    try {
      // 204 on success; idempotent, so a retry after a flaky network is safe.
      await logout();
    } catch {
      // The HTTP-only refresh cookie can only be revoked and cleared by the
      // server. If this failed, a reload would quietly restore the session —
      // on a shared computer that matters, so say it instead of hiding it.
      notice =
        "You're signed out in this tab, but 1on1 couldn't confirm it with the server. On a shared computer, log in and out again once you're back online.";
    }
    // Clear the in-memory token and user first (review finding 4), so nothing
    // that renders during the navigation can still act as the old user.
    setSession(null);
    // Plain /login, never ?next=: the next person to sign in shouldn't land on
    // the previous user's page. Router state carries the notice, not the URL.
    navigate("/login", { replace: true, state: notice ? { notice } : null });
  }

  function submitSearch(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = query.trim();
    navigate(trimmed ? `/search?q=${encodeURIComponent(trimmed)}` : "/search");
  }

  return (
    <div className="app">
      <header className="app-top">
        <Brand to="/dashboard" />

        <form className="app-search" role="search" onSubmit={submitSearch}>
          <IconSearch size={18} />
          <label className="ui-visually-hidden" htmlFor="app-q">
            Search 1on1
          </label>
          <input
            id="app-q"
            type="search"
            placeholder="Search people, skills, companies, availability"
            autoComplete="off"
            // Disabled until the Feed/Search wave ports /search; submitting
            // now would hit the catch-all route and dump the user on "/".
            disabled
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <kbd className="app-search__kbd">/</kbd>
        </form>

        <div className="app-top__right">
          {/* The "Ask the assistant" button and the bell link are left out
              this wave: the assistant is parked, and /notifications has no
              route until the Notifications wave. */}
          <Link
            to="/profile"
            // Duplicate of the bottom nav's Profile below 768px (see app-top__dup).
            className="app-avatar app-avatar--me app-top__dup"
            aria-label="View your profile"
          >
            {initials}
          </Link>
          {/* In the top bar rather than the rail footer: the footer is hidden
              on narrow screens (appShell.css), and logout must always be reachable. */}
          <button
            type="button"
            className="app-icon-btn"
            onClick={handleLogout}
            disabled={loggingOut}
            aria-label="Log out"
            title="Log out"
          >
            <IconLogout size={19} />
          </button>
        </div>
      </header>
      <hr className="ui-rule" />

      <div className={`app-body${aside ? "" : " app-body--wide"}`}>
        <nav className="app-rail" aria-label="Main">
          <ul className="app-nav">
            {NAV.map(({ icon: Glyph, label, to, showsUnread, dupOfSearch }) => {
              const badge =
                showsUnread && unreadCount > 0 ? String(unreadCount) : null;
              // The <li> is the flex item of the bottom nav, so the slot
              // classes live here: sizing an <a> inside it can't stop a slot
              // from growing to its label, and hiding the <a> alone would
              // leave an empty <li> holding a sixth of the bar.
              const slotClass = [
                // Base hook: every slot gets an equal share of the bottom bar.
                "app-nav__slot",
                // A placeholder with no route: shown only in the labelled rail.
                to ? "" : "app-nav__slot--soon",
                // Same destination as the top-bar search: dropped below 480px.
                dupOfSearch ? "app-nav__slot--dup" : "",
              ]
                // Drop the empty strings so the attribute stays clean.
                .filter(Boolean)
                // One space-separated className string.
                .join(" ");
              return (
                <li key={label} className={slotClass}>
                  {to ? (
                    <NavLink
                      className={({ isActive }) =>
                        `app-nav__item${isActive ? " app-nav__item--on" : ""}`
                      }
                      to={to}
                      end
                      // Hover hint for the icon-only rail; the hidden label
                      // already gives screen readers the same name.
                      title={label}
                    >
                      <Glyph size={19} />
                      {/* Class hook: the icon rail (768–1023px) hides it
                          visually but keeps it as the link's accessible name. */}
                      <span className="app-nav__label">{label}</span>
                      {badge ? (
                        <span className="app-nav__badge ui-num">
                          {badge}
                          {/* Below 768 this entry replaces the top-bar bell,
                              whose name says "N unread"; without this word
                              the nav entry would read as just "Notifications 3". */}
                          <span className="ui-visually-hidden"> unread</span>
                        </span>
                      ) : null}
                    </NavLink>
                  ) : (
                    // TODO(messages): becomes a NavLink once a direct-messages
                    // backend exists. Until then it is a visible placeholder.
                    // No href: the old href="#messages" was still reachable by
                    // Tab, and Enter on it jumped to a dead #messages anchor
                    // (pointer-events:none only blocks the mouse). Without an
                    // href the browser never focuses or activates it.
                    <a
                      className="app-nav__item"
                      // A link role keeps it announced as the nav entry it will
                      // become; aria-disabled says it can't be used yet.
                      role="link"
                      aria-disabled="true"
                      // No title: the entry is only shown in the labelled
                      // rail (>=1024px), where the visible "Soon" says it.
                    >
                      <Glyph size={19} />
                      {/* Class hook: the icon rail (768–1023px) hides it
                          visually but keeps it as the link's accessible name. */}
                      <span className="app-nav__label">{label}</span>
                      {/* Visible "not yet" marker (antislop R-26: a placeholder
                          needs a label the user can see, not just grey text). */}
                      <span className="app-nav__soon">Soon</span>
                    </a>
                  )}
                </li>
              );
            })}
          </ul>

          <div className="app-rail__foot">
            <p className="ui-label">You</p>
            <p className="app-rail__name">{displayName}</p>
            {/* The old "Not offering sessions yet." was hardcoded and wrong for
                anyone who already offers sessions; the signed-in UserResponse
                has no isProvider flag to choose the copy, so the line now just
                points at the manager, which works for both cases. */}
            <p className="app-rail__meta">
              {/* Plain text, not the donor's Link to /offerings: that page lands
                  with the Offerings/Sessions/Bookings wave. */}
              Publishing availability arrives soon.
            </p>
          </div>
        </nav>

        {children}

        {aside ? <div className="app-aside">{aside}</div> : null}
      </div>

      {/* <AiPanel> drawer omitted: the assistant is parked this wave. */}
    </div>
  );
}

// useEffect drives the scroll reset and the fallback delay; useState holds the
// fallback's visibility; lazy + Suspense split the signed-in pages into chunks.
import { Suspense, lazy, useEffect, useState } from "react";
// Navigate is the declarative redirect (renders and then navigates), which is
// what the catch-all route needs; useLocation is how ScrollToTop observes the
// path without owning it.
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
// The public front door stays STATIC: it is the first paint for every new
// visitor, so putting it behind a lazy boundary would add a round trip exactly
// where load time matters most.
import Landing from "./pages/Landing";
// Login and Register are lazy: a Landing visitor needs neither for first paint,
// and the chunk is fetched in the time it takes to click "Log in".
const Login = lazy(() => import("./pages/Login"));
const Register = lazy(() => import("./pages/Register"));
// Public landing spot for the OAuth round trip; only reached after a redirect.
const OAuthCallback = lazy(() => import("./pages/OAuthCallback"));
// Signed-in pages are LAZY (route-level code splitting, wave 3): the bundle
// crossed Vite's 500 kB warning, and none of these pages is needed to render
// the landing page or the auth forms. Each becomes its own chunk, fetched the
// first time its route renders. Default exports are what lazy() requires.
const Dashboard = lazy(() => import("./pages/Dashboard"));
// /profile, /profile/:id and /user/:id share this one chunk.
const Profile = lazy(() => import("./pages/Profile"));
// People search (wave 2); the top-bar search box and the Discover nav submit here.
const Search = lazy(() => import("./pages/Search"));
// The timeline (wave 3): own + followed posts, keyset-paged.
const Feed = lazy(() => import("./pages/Feed"));
// Layout route that admits only signed-in users; named export (auth parcel).
import { RequireAuth } from "./components/RequireAuth";
// Catches a render crash so one broken page shows a recovery card, not a blank tab.
import { ErrorBoundary } from "./components/ErrorBoundary";

/** Every route change starts at the top of the new page. */
function ScrollToTop() {
  // Only `pathname` is destructured: re-scrolling on a ?query or #hash change
  // would fight the browser's own anchor handling and undo a deep link.
  const { pathname } = useLocation();
  useEffect(() => {
    // The History API preserves scroll offset across a client-side navigation,
    // so without this you land halfway down a fresh page. Native full-page
    // loads reset scroll for free, which is why this is a SPA-only problem.
    window.scrollTo(0, 0);
  }, [pathname]);
  // Renders nothing — it exists purely for its effect. A component is the right
  // shape for it (rather than a hook called in App) because it isolates the
  // re-render that a location change triggers to this leaf, leaving the route
  // tree beside it untouched.
  return null;
}

/**
 * Suspense fallback that stays invisible for the first 300 ms. A lazy chunk on
 * a warm cache or a fast link arrives well inside that, so the common case
 * shows no flash at all; only a genuinely slow load gets a visible message.
 */
function DelayedFallback() {
  // Hidden until the timer fires.
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    // 300 ms: below that a loading message reads as flicker, not feedback.
    const timer = setTimeout(() => setVisible(true), 300);
    // The chunk arrived first: cancel, so nothing ever renders.
    return () => clearTimeout(timer);
  }, []);
  // role=status so a slow load is announced; ui-label is the shared muted style.
  return visible ? (
    <p className="ui-label" role="status" style={{ padding: "var(--space-8) var(--gutter)" }}>
      Loading…
    </p>
  ) : null;
}

// The ported routes so far. The catch-all still sends everything else home:
// /sessions, /notifications, /offerings and the meeting room
// arrive with later waves.
export default function App() {
  // Read here so the ErrorBoundary below can be keyed on it.
  const { pathname } = useLocation();
  return (
    // A fragment, not a wrapper <div>. An extra element here would insert a
    // layout box between <body> and each page root, and the landing grid sizes
    // itself against the viewport — a stray block would change its measurement.
    <>
      <ScrollToTop />
      {/* key={pathname}: a new route remounts the boundary, clearing a caught
          error, so navigating away from a crashed page actually recovers
          (an error boundary otherwise stays tripped until remount). */}
      <ErrorBoundary key={pathname}>
      {/* Inside the boundary, so a chunk that fails to load (deploy rolled
          mid-session, offline) is caught as an error instead of a blank page. */}
      <Suspense fallback={<DelayedFallback />}>
      <Routes>
        {/* The public front door, and the only route that stays reachable
          * without an account once the authenticated screens are ported.
          */}
        <Route path="/" element={<Landing />} />
        {/* Login and Register are separate routes rather than one tabbed
          * screen so each has its own shareable URL and its own browser-history
          * entry; Google's OAuth failure redirect also needs a real path to
          * come back to (/login?error=<code>).
          */}
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        {/* Public: it is where a sign-in round trip lands, before any session
          * exists in memory, so it cannot sit behind the guard.
          */}
        <Route path="/oauth2/callback" element={<OAuthCallback />} />
        {/* A pathless layout route: RequireAuth renders <Outlet/> for a
          * signed-in user and redirects to /login otherwise, so every child
          * is guarded by one element instead of a wrapper per page.
          */}
        <Route element={<RequireAuth />}>
          {/* Where Landing's and Login's "signed in" paths point. */}
          <Route path="/dashboard" element={<Dashboard />} />
          {/* /profile = me; /profile/:id and /user/:id are the same page for
            * someone else — the donor links to both forms, so both resolve.
            */}
          <Route path="/profile" element={<Profile />} />
          <Route path="/profile/:id" element={<Profile />} />
          <Route path="/user/:id" element={<Profile />} />
          {/* Guarded like the API it calls: GET /api/users/search requires a
            * session, so an anonymous visit could only ever show a 401. */}
          <Route path="/search" element={<Search />} />
          {/* Guarded: GET /api/feed is auth-only (it is "people I follow"). */}
          <Route path="/feed" element={<Feed />} />
        </Route>
        {/* `replace` keeps the bad URL out of the history stack, so Back from
          * here returns to wherever the user actually came from instead of
          * re-entering the redirect and bouncing them forward again.
          */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </Suspense>
      </ErrorBoundary>
    </>
  );
}

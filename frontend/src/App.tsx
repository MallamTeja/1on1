// useEffect drives the scroll reset below; it is the only hook this file needs
// because App itself holds no state — routing state lives in the Router.
import { useEffect } from "react";
// Navigate is the declarative redirect (renders and then navigates), which is
// what the catch-all route needs; useLocation is how ScrollToTop observes the
// path without owning it.
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
// Static imports, not React.lazy. Three small pages behind a lazy boundary
// would trade one extra network round trip and a loading flash for a bundle
// saving measured in single-digit kB — not worth it until the unported screens
// (dashboard, feed, search, profile, meeting room) actually land.
import Landing from "./pages/Landing";
import Login from "./pages/Login";
import Register from "./pages/Register";
// Public landing spot for the OAuth round trip; built by the auth parcel.
import OAuthCallback from "./pages/OAuthCallback";
// The logged-in landing (this wave). Static imports for the same reason as above:
// two more pages do not justify a lazy boundary and its loading flash yet.
import Dashboard from "./pages/Dashboard";
import Profile from "./pages/Profile";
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

// The ported routes so far. The catch-all still sends everything else home:
// /feed, /search, /sessions, /notifications, /offerings and the meeting room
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
        </Route>
        {/* `replace` keeps the bad URL out of the history stack, so Back from
          * here returns to wherever the user actually came from instead of
          * re-entering the redirect and bouncing them forward again.
          */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      </ErrorBoundary>
    </>
  );
}

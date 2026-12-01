// Navigate does the redirect, Outlet renders the guarded child route, and
// useLocation captures where the visitor was trying to go.
import { Navigate, Outlet, useLocation } from "react-router-dom";
// The single source of "who is signed in" — the guard never reads tokens itself.
import { useAuth } from "../lib/auth";

/**
 * Layout route that admits signed-in users and sends everyone else to /login.
 *
 * The access token lives in memory only, so a hard reload starts with no user.
 * AuthProvider already trades the refresh cookie for a new session on mount
 * and holds `loading` true until that settles — the guard waits on that
 * instead of calling refreshSession() itself. A second, concurrent refresh
 * would race the single-use cookie rotation (see the `started` ref in
 * auth.tsx), which is exactly what logs people out on reload.
 */
// Named export: it is a layout route used as <Route element={<RequireAuth />}>.
export function RequireAuth() {
  // `loading` is true until the mount-time cookie restore has answered.
  const { user, loading } = useAuth();
  // The full current location, so Login can send the user back after signing in.
  const location = useLocation();

  // Still restoring: deciding now would bounce a valid session to /login.
  if (loading) {
    // Announced to screen readers only; the restore takes well under a second,
    // so a visible spinner would just flash.
    return (
      // Visually hidden live region: heard, not seen.
      <p className="ui-visually-hidden" role="status">
        Restoring your session
      </p>
    );
  }

  // Restore finished with nobody signed in: send them to log in.
  if (!user) {
    // Router state, not a ?next= query: it never reaches the server or the
    // address bar, so it cannot be crafted into an open redirect by a link.
    // `replace` keeps the guarded URL out of history, so Back from /login
    // doesn't loop straight into this redirect again.
    return <Navigate to="/login" replace state={{ from: location }} />;
  }

  // Signed in: render whichever guarded child route matched.
  return <Outlet />;
}

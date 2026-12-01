// useEffect only: where to go next is derived from auth state, so no local state is needed.
import { useEffect } from "react";
// useNavigate leaves the page; useSearchParams reads a ?error= that lands here instead of /login.
import { useNavigate, useSearchParams } from "react-router-dom";
// The wordmark keeps this brief interstitial recognisably part of 1on1.
import { Brand } from "../components/Brand";
// The single source of "who is signed in"; this page never touches tokens itself.
import { useAuth } from "../lib/auth";
// Page-scoped styles, namespaced .oa- so they cannot leak into other routes.
import "./oauthCallback.css";

/**
 * Where Google sign-in lands. backend/src/routes/googleAuth.js has already set
 * the HTTP-only refresh cookie and redirected here with nothing in the URL, so
 * the only job left is to trade that cookie for an access token and move on.
 * Failures normally go straight to /login?error=<code>; Login.tsx owns the copy
 * for every code, so this page forwards to it rather than keeping a second map.
 */
// Default export to match the other pages, which App.tsx imports by default.
export default function OAuthCallback() {
  // Read-only: a stray ?error= is forwarded, never rewritten here.
  const [params] = useSearchParams();
  // Imperative navigation, because leaving depends on an async restore settling.
  const navigate = useNavigate();
  // This page is a full page load (the backend redirects here), so
  // AuthProvider's mount-time restore is already trading the fresh cookie.
  // Waiting on its outcome — instead of calling refreshSession() here too —
  // keeps it to one refresh on one single-use cookie.
  const { user, loading } = useAuth();
  // A backend failure code, should one ever be sent here rather than to /login.
  const errorCode = params.get("error");

  // Leave as soon as the restore has an answer, one way or the other.
  useEffect(() => {
    // A backend failure wins: hand its code to Login, which knows the wording.
    if (errorCode) {
      // encodeURIComponent because the code came from the URL and could be anything.
      // `replace` keeps this interstitial out of history so Back doesn't land here again.
      navigate(`/login?error=${encodeURIComponent(errorCode)}`, { replace: true });
      // Nothing else to decide once we are forwarding an error.
      return;
    }
    // Still restoring: deciding now would bounce a valid session to /login.
    if (loading) return;
    // Restore settled with a user: the cookie exchange worked.
    // ponytail: fixed landing, no return-path handoff yet; add one when Login stashes a "from" across the Google round trip.
    if (user) navigate("/dashboard", { replace: true });
    // Restore settled without a user: the cookie exchange failed, which Login
    // reports with the same generic message as any other broken handshake.
    else navigate("/login?error=google_failed", { replace: true });
  }, [errorCode, loading, user, navigate]);

  // Only ever visible for the length of one refresh call, so it is a holding card, not a form.
  return (
    // Full-viewport centring wrapper.
    <div className="oa">
      {/* The card that carries the brand and the progress line. */}
      <div className="oa-card">
        {/* Same mark as every other page, so the redirect doesn't feel like a foreign site. */}
        <Brand />
        {/* Decorative progress bar; the status line below is what screen readers hear. */}
        <div className="oa-spinner" aria-hidden="true" />
        {/* Names the step, so a slow API doesn't look like a hang. */}
        <h1 className="oa-title">Finishing your Google sign-in</h1>
        {/* Sets the expectation that this resolves by itself. */}
        <p className="oa-body">
          Trading the sign-in cookie for a session. This takes a moment.
        </p>
        {/* role="status" announces the wait to assistive tech without moving focus. */}
        <p className="ui-visually-hidden" role="status">
          Signing you in
        </p>
      </div>
    </div>
  );
}

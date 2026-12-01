/**
 * Client entry point — the only file `index.html` names in a <script> tag, so
 * every module the browser ever executes is reachable from this one graph.
 * There is no vendor split and no second bundle by design: at this size a
 * single chunk costs less than the extra round trip a split would add.
 */
// StrictMode is a development-only wrapper that deliberately mounts every
// component twice (mount -> cleanup -> remount) to expose effects that are not
// idempotent. It wraps the whole tree rather than being applied per-component
// because a partial adoption hides exactly the bugs it exists to surface. It is
// also the direct reason lib/auth.tsx needs its `started` ref: the session
// refresh must survive being invoked twice. It compiles out of production.
import { StrictMode } from "react";
// createRoot, not the legacy ReactDOM.render. React 18's concurrent renderer is
// only reachable through the root API; render() still works but opts the whole
// app out of concurrent features and is a migration we would owe later anyway.
import { createRoot } from "react-dom/client";
// BrowserRouter uses the real History API, so a route is a shareable path like
// /login rather than /#/login. The cost is a server-side rewrite — see
// frontend/vercel.json, which sends unknown paths back to index.html so a deep
// link does not 404. A HashRouter would need no rewrite but would put a `#` in
// every URL a user copies, which is the worse trade for a public product.
import { BrowserRouter } from "react-router-dom";
// Tokens and shared primitives load FIRST so page stylesheets, which have the
// same single-class specificity, win their overrides on source order.
//
// This import's POSITION is load-bearing, and nothing warns you if it moves.
// Every `ui-` primitive in index.css and every page rule in landing.css /
// authShell.css is a single-class selector, so their specificity is identical
// (0,1,0). CSS breaks a specificity tie by document order — the last matching
// rule wins. Page stylesheets are pulled in transitively by the page modules,
// which are reached through `./App` below, so keeping this line above that
// import is what puts the primitives first and lets pages override them. Swap
// the two lines and every page-level override silently loses to the primitive
// it was written to replace: no error, no warning, just a different design.
import "./index.css";
import App from "./App";
// The session provider. Imported after index.css for the same cascade reason —
// it reaches authShell.css through the pages it wraps.
import { AuthProvider } from "./lib/auth";

// The non-null assertion is a deliberate assertion, not laziness: index.html
// ships a literal <div id="root">, so a null here means the HTML shell itself
// is broken and there is no useful recovery. Throwing at boot names the problem
// immediately; the alternative — bailing out quietly — renders nothing and
// leaves you debugging a blank white page with a clean console.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* Router sits OUTSIDE the auth provider. The provider does not call any
        router hook today, but an auth layer is the natural place for a
        redirect-on-expiry to land, and useNavigate throws outside a Router —
        nesting it this way now means adding that later is a one-line change
        instead of a re-shuffle of the whole tree. */}
    <BrowserRouter>
      {/* Auth above the routes so every page reads one shared session object,
          and so the one-shot refresh in AuthProvider runs once per page load
          rather than once per route change. Mounting it per-route would rotate
          the single-use refresh cookie on every navigation. */}
      <AuthProvider>
        <App />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);

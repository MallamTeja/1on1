// Type-only: every slot below takes arbitrary JSX from the page that owns it.
import type { ReactNode } from "react";
// Client-side navigation for the "back" affordance — a plain <a href="/"> would
// reload the document and discard the in-memory access token from lib/api.ts.
import { Link } from "react-router-dom";
import { Brand } from "./Brand";
// Hand-written inline SVG from the local icon set. There is no icon library and
// no image assets in this project, so an icon is always a component import.
import { IconChevronLeft, IconGoogle } from "./Icons";
// The shell owns the Google button, so it is the shell that needs the URL
// builder — the pages never touch the OAuth entry point themselves.
import { googleAuthorizeUrl } from "../lib/api";
// Page-scoped styles, imported by the component that needs them rather than
// globally, so the `.au-` namespace travels with its markup. This lands AFTER
// src/index.css in the bundle because main.tsx imports index.css first — that
// ordering is what lets these single-class rules override the `ui-` primitives.
import "./authShell.css";

/**
 * Login and Register share one shell so the two screens are unmistakably the
 * same product: a spruce panel carrying a real piece of the product on the
 * left, the form on white to the right.
 *
 * Everything variable is a prop, including the marketing panel's contents. The
 * alternative — one component per screen with the chrome duplicated — is how
 * the two pages drift apart, and the drift always shows up as a 2px difference
 * nobody notices until both are on screen at once.
 */
export function AuthShell({
  // Small caps line above the heading ("Welcome back" / "Get started"). Named
  // for its typographic role rather than its content so it reads the same in
  // both pages' call sites.
  eyebrow,
  title,
  sub,
  // The whole left-hand panel body as JSX, not a string. Each page fills it
  // with genuine product furniture — real SlotBlocks — because a screenshot or
  // an illustration would go stale the moment the product moved on.
  panel,
  // Fine print pinned under the panel. A separate prop from `panel` so it keeps
  // its own typographic treatment and bottom alignment regardless of how tall
  // the panel body above it grows.
  panelFine,
  // The form itself. Passed as children rather than a `form` prop because it is
  // the primary content, and children is the idiom a reader expects for that.
  children,
  // The "no account yet?" / "already have one?" cross-link. The shell renders it
  // but does not know which direction it points.
  footer,
}: {
  // All three are plain strings: they are copy, and letting them be JSX would
  // invite per-page markup into a shell whose job is to look identical.
  eyebrow: string;
  title: string;
  sub: string;
  panel: ReactNode;
  panelFine: string;
  children: ReactNode;
  footer: ReactNode;
}) {
  return (
    <div className="au">
      {/* <aside>, not <div>: the panel is complementary content beside the form,
        * so it is correctly skippable by assistive tech. It is also the reason
        * it can be visually reordered below without confusing the reading
        * order — see `.au-main { order: -1 }` in authShell.css.
        */}
      <aside className="au-panel">
        {/* tone="dark" because this panel is spruce; the wordmark inherits its
          * colour through `currentColor`, so this prop is the only thing that
          * needs to change between the two contexts.
          */}
        <Brand tone="dark" />
        <div className="au-panel__body">{panel}</div>
        {/* Two classes doing two jobs: `ui-label` is the shared small-caps type
          * treatment from index.css, `au-panel__fine` is this panel's
          * positioning. Keeping them separate is what stops the shared
          * primitive from acquiring page-specific layout.
          */}
        <p className="ui-label au-panel__fine">{panelFine}</p>
      </aside>

      {/* <main> marks the form as the page's primary landmark, so "skip to
        * main content" lands on the thing the user came to do rather than on
        * the marketing panel that precedes it in the DOM.
        */}
      <main className="au-main">
        <div className="au-card">
          <Link className="au-back" to="/">
            {/* Size passed explicitly rather than inherited from font-size: the
              * chevron has to optically match the label beside it, and 16px
              * next to this text is a drawn decision, not the type size.
              */}
            <IconChevronLeft size={16} />
            Back to 1on1
          </Link>

          {/* A real <header> inside the card so the eyebrow, h1 and subtitle are
            * one titling group rather than three loose paragraphs.
            */}
          <header className="au-head">
            <p className="ui-label">{eyebrow}</p>
            {/* The only <h1> on these screens. The page title belongs to the
              * form, not to the marketing panel, which is why the panel has no
              * heading of its own competing for it.
              */}
            <h1 className="au-title">{title}</h1>
            <p className="au-sub">{sub}</p>
          </header>

          {children}

          {/* The "or" divider sits between the password form and Google, which
            * fixes email+password as the primary path and Google as the
            * alternative. That order is the auth contract, not a layout
            * preference: Google sign-in is additive and must never present as
            * the default way in.
            */}
          <div className="au-or">
            <span className="ui-label">or</span>
          </div>

          {/* A full-page navigation, not a fetch — Google has to see the
              browser. The backend sets the refresh cookie on its callback and
              returns here with no token in the URL; a failure comes back as
              /login?error=<code>. */}
          <button
            // type="button" is essential. This sits inside the auth card
            // alongside a real form, and a <button> defaults to type="submit" —
            // without this it would submit the login form as well as navigating
            // to Google, firing a spurious credential request on every click.
            type="button"
            className="au-google"
            // location.assign, not href =, because it reads as the deliberate
            // hand-off it is; and not react-router's navigate, which would try
            // to resolve an off-origin OAuth URL as a client-side route.
            onClick={() => window.location.assign(googleAuthorizeUrl())}
          >
            <IconGoogle size={18} />
            Continue with Google
          </button>

          <p className="au-foot">{footer}</p>
        </div>
      </main>
    </div>
  );
}

import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { Link } from "react-router-dom";
import "./errorBoundary.css";

/**
 * Catches a throw during render so one broken component degrades to a message
 * the user can act on, instead of unmounting the whole app to a white screen.
 *
 * Worth being precise about what this does and does not cover, because both P0
 * crashes were described as "the missing error boundary" and only one of them
 * actually was:
 *
 *   - Covered: a component throwing on unexpected data. /search did exactly
 *     this on `ratingAvg.toFixed()` and took every route down with it.
 *   - Covered: a lazy chunk that fails to load or throws while evaluating.
 *     App.tsx loads MeetingRoom via React.lazy, and lazy module evaluation
 *     happens during render, so it reaches a boundary.
 *   - NOT covered: a module-eval throw in a statically imported module. That
 *     is what `global is not defined` was — it fires before React exists, so
 *     no boundary can see it. vite.config.ts's `global` polyfill is still the
 *     only thing standing between that import chain and a blank page.
 *
 * Deliberately not a logging or retry framework: it re-throws nothing, reports
 * to the console, and offers the two recoveries that actually work.
 */

type Props = { children: ReactNode };
type State = { error: Error | null };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // No telemetry here, but swallowing it silently would make this boundary
    // worse than the white screen it replaces — the stack is the only lead
    // anyone debugging this will have.
    console.error("Unhandled render error:", error, info.componentStack);
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="eb">
        <div className="eb__panel" role="alert">
          <h1 className="eb__title">This page hit an error</h1>
          <p className="eb__body">
            Something on this screen stopped working. The rest of the app is
            fine — go back to the dashboard, or reload to try this page again.
          </p>
          <p className="eb__detail">{error.message}</p>
          <div className="eb__actions">
            <Link className="ui-btn ui-btn--sm" to="/dashboard">
              Back to dashboard
            </Link>
            <button
              type="button"
              className="ui-btn ui-btn--ghost ui-btn--sm"
              onClick={() => window.location.reload()}
            >
              Reload this page
            </button>
          </div>
        </div>
      </div>
    );
  }
}

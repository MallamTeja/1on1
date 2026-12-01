// useEffect runs the loader; useState holds the tagged result and the retry counter.
import { useEffect, useState } from "react";

// The public shape every page destructures — unchanged, many pages depend on it.
type State<T> = {
  status: "loading" | "ready" | "failed";
  data?: T;
  error?: unknown;
};

/**
 * A settled result, tagged with the loader and attempt that produced it.
 * The tag is the stale-render fix: when a page's params change, its
 * useCallback hands us a NEW loader, but the stored result still belongs to
 * the OLD one for at least a render. Comparing tags tells the two apart.
 */
export type Tagged<T> = State<T> & {
  // Which loader produced this result (identity comparison).
  from?: () => Promise<T>;
  // Which retry produced it, so reload() also reads as loading until it lands.
  attempt?: number;
};

/**
 * What the page should see right now. A result from a different loader or
 * attempt is stale — it describes the previous params (user A's sessions
 * under user B's URL) — so it reads as "loading" with no data instead.
 * Pure and exported so lib/useResource.check.ts can test it without React.
 */
export function currentView<T>(stored: Tagged<T>, load: () => Promise<T>, attempt: number): State<T> {
  // Same loader and same attempt: this result is about the current request.
  if (stored.from === load && stored.attempt === attempt) {
    // Strip the tag so callers see the same shape as before.
    return { status: stored.status, data: stored.data, error: stored.error };
  }
  // Anything else is stale or not yet loaded.
  return { status: "loading" };
}

/**
 * Minimal async loader: enough for a page that fetches once and can retry.
 * Pass a loader memoised with useCallback — it is the dependency.
 *
 * Root-cause fix (found by peer 2): this hook used to return the PREVIOUS
 * loader's state for one render whenever params changed, which showed stale
 * data on every params-driven page. "Loading" is now derived from the tag
 * mismatch during render, so there is no stale frame and no synchronous
 * setState in the effect.
 */
export function useResource<T>(load: () => Promise<T>) {
  // Starts untagged, so the first render derives "loading".
  const [stored, setStored] = useState<Tagged<T>>({ status: "loading" });
  // Bumped by reload(); part of the tag so a retry shows "loading" again.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // Ignore a response that lands after the params changed or the page left.
    let live = true;
    load()
      // Tag the result with the exact loader + attempt that asked for it.
      .then((data) => {
        if (live) setStored({ status: "ready", data, from: load, attempt });
      })
      .catch((error: unknown) => {
        if (live) setStored({ status: "failed", error, from: load, attempt });
      });
    // Cleanup flips the flag for the superseded request.
    return () => {
      live = false;
    };
  }, [load, attempt]);

  // Derived each render: stale results never reach the page.
  return { ...currentView(stored, load, attempt), reload: () => setAttempt((n) => n + 1) };
}

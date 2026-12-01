/**
 * The bell: unread count, how it stays fresh, and the one event name the tray
 * and the shell agree on. The tray's own calls (list, read, read-all) live in
 * features/notifications/api.ts, as in 1on1_sb.
 *
 * WHY POLLING (and the seam for replacing it)
 *   Realtime is deferred: Vercel rewrites cannot proxy WebSockets, and the
 *   https page cannot open ws:// to the box until TLS exists. So the count is
 *   POLLED — every 45 s while the tab is visible, paused while hidden (a
 *   background tab polling all day is wasted requests and battery), and
 *   refreshed immediately on focus/visibility and on NOTIFICATIONS_CHANGED.
 *   REALTIME SEAM: when the Socket.IO wave lands, replace the interval inside
 *   useUnreadCount() with a subscription to "your count changed" (the backend
 *   side is setNotificationPublisher() in services/notify.js). Callers keep
 *   calling useUnreadCount(enabled) and change nothing.
 */
// Hooks for the polling lifecycle.
import { useEffect, useState } from "react";
// App-wide transport (apiRequest underneath: bearer token + 401 refresh/retry).
import { get } from "./usersApi";

/** Fired on window after any read-state change; AppShell refetches on it. */
export const NOTIFICATIONS_CHANGED_EVENT = "notifications:changed";

/** Tell the bell its number is stale (tray actions call this). */
export function announceNotificationsChanged(): void {
  // A plain Event: listeners refetch the count themselves, no payload needed.
  window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED_EVENT));
}

/** GET /api/notifications/unread-count -> the number. */
export async function fetchUnreadCount(): Promise<number> {
  // The donor's UnreadCountResponse shape.
  const body = (await get("/api/notifications/unread-count")) as { unreadCount: number };
  // Defensive: a malformed body shows 0, never NaN in the badge.
  return typeof body?.unreadCount === "number" ? body.unreadCount : 0;
}

/** How often a visible tab re-checks. 45 s: inside the brief's 30-60 s window. */
const POLL_MS = 45_000;

/**
 * The bell number for the signed-in user; 0 when `enabled` is false (signed
 * out — the endpoint would only 401). Failures are silent: a badge that can't
 * load shows nothing rather than pushing an error into every page's chrome.
 */
export function useUnreadCount(enabled: boolean): number {
  // Last known count from the server; never a guessed number.
  const [count, setCount] = useState(0);
  useEffect(() => {
    // Signed out: no polling, and the effect cleanup below has nothing to undo.
    if (!enabled) return;
    // Guards against a late response landing after unmount or sign-out.
    let live = true;
    // The interval handle while visible; null while paused.
    let timer: ReturnType<typeof setInterval> | null = null;
    /** One fetch; silent on failure (see above). */
    const refresh = () => {
      // Hidden tabs don't fetch — the visibility handler refreshes on return.
      if (document.visibilityState !== "visible") return;
      // Only a still-mounted hook may write the number.
      fetchUnreadCount().then((n) => { if (live) setCount(n); }).catch(() => {});
    };
    /** Start or stop the interval to match tab visibility. */
    const syncTimer = () => {
      // Visible and not yet polling: refresh now (fresh on return), then poll.
      if (document.visibilityState === "visible" && timer === null) {
        refresh();
        timer = setInterval(refresh, POLL_MS);
      // Hidden: stop polling entirely until the tab comes back.
      } else if (document.visibilityState !== "visible" && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    // Initial state: poll if visible.
    syncTimer();
    // Pause/resume with the tab.
    document.addEventListener("visibilitychange", syncTimer);
    // Window focus (e.g. alt-tab back) refreshes even if visibility never changed.
    window.addEventListener("focus", refresh);
    // The tray just changed read state: refetch at once.
    window.addEventListener(NOTIFICATIONS_CHANGED_EVENT, refresh);
    // Teardown: stop everything this effect started.
    return () => {
      live = false;
      if (timer !== null) clearInterval(timer);
      document.removeEventListener("visibilitychange", syncTimer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener(NOTIFICATIONS_CHANGED_EVENT, refresh);
    };
  }, [enabled]);
  // Signed out always reads 0, even if a stale count is still in state.
  return enabled ? count : 0;
}

/**
 * Direct messages (wave 6): wire types, REST calls, the nav-badge hook and
 * the live-delivery hook. Backend: backend/src/routes/messages.js, mounted at
 * /api/conversations.
 *
 * DELIVERY MODEL
 *   REST is the source of truth. The socket ('dm:message' on the user's own
 *   room) only makes delivery instant. Prod realtime is blocked on TLS, so
 *   every screen also POLLS while its socket is down — useDmSocket() (in
 *   features/messages, so socket.io-client stays out of AppShell's chunk)
 *   reports `connected` precisely so callers can switch polling on and off.
 */
// Hooks for the badge poll.
import { useEffect, useState } from "react";
// App-wide transport (bearer token + single-flight 401 refresh underneath).
import { get, post } from "./usersApi";

/** The other person in a thread; id null when their account was deleted. */
export type DmUser = { id: string | null; fullName: string; headline: string | null; avatarUrl: string | null };

/** One stored message, as REST returns it and the socket pushes it. */
export type DirectMessage = { id: string; conversationId: string; senderId: string; text: string; sentAt: string };

/** One inbox row. */
export type ConversationSummary = {
  id: string;
  otherUser: DmUser;
  /** Preview line; null only in theory (the inbox hides empty threads). */
  lastMessage: Omit<DirectMessage, "conversationId"> | null;
  lastMessageAt: string;
  /** Their messages newer than my read pointer. */
  unreadCount: number;
};

/** Thread header. */
export type ConversationDetail = { id: string; otherUser: DmUser };

/** Keyset page envelope shared with feed/notifications. */
export type DmPage<T> = { content: T[]; size: number; hasNext: boolean; nextCursor: string | null };

/** Same cap as the server (and ck_conversation_message_body). */
export const MAX_MESSAGE_LENGTH = 4000;

/** Fired on window after any read-state change; the nav badge refetches on it. */
export const MESSAGES_CHANGED_EVENT = "messages:changed";

/** Tell the nav badge its number is stale. */
export function announceMessagesChanged(): void {
  // Payload-free: listeners refetch themselves.
  window.dispatchEvent(new Event(MESSAGES_CHANGED_EVENT));
}

/** GET /api/conversations — the inbox, latest activity first. */
export function fetchConversations(cursor?: string) {
  // cursor undefined is left out of the URL by get().
  return get("/api/conversations", { cursor }) as Promise<DmPage<ConversationSummary>>;
}

/** GET /api/conversations/:id — header; 404 if it is not yours. */
export function fetchConversation(id: string) {
  // encodeURIComponent: the id comes from the URL bar.
  return get(`/api/conversations/${encodeURIComponent(id)}`) as Promise<ConversationDetail>;
}

/** GET /api/conversations/:id/messages — newest first. */
export function fetchThread(id: string, cursor?: string, size = 50) {
  // 50 = the server's page cap.
  return get(`/api/conversations/${encodeURIComponent(id)}/messages`, { cursor, size }) as Promise<DmPage<DirectMessage>>;
}

/** POST /api/conversations/:id/messages — resolves with the stored message. */
export function sendDirectMessage(id: string, text: string) {
  // The server validates again; this is the only write path.
  return post(`/api/conversations/${encodeURIComponent(id)}/messages`, { text }) as Promise<DirectMessage>;
}

/** POST /api/conversations/:id/read — move my read pointer to the newest message. */
export async function markConversationRead(id: string): Promise<void> {
  // 204; the badge is told afterwards so it drops at once.
  await post(`/api/conversations/${encodeURIComponent(id)}/read`);
  announceMessagesChanged();
}

/**
 * Get-or-create the 1:1 thread with `userId` and return its id — the helper
 * for a "Message" button on someone's Profile (peer 1's file; the orch wires
 * it). Idempotent: either side, any number of clicks, one thread. Callers can
 * also just link to /messages/with/:userId, which calls this and redirects.
 */
export async function openConversation(userId: string): Promise<string> {
  // 404 unknown user, 400 yourself; the caller shows the error.
  const c = (await post("/api/conversations", { userId })) as ConversationDetail;
  return c.id;
}

/** GET /api/conversations/unread-count -> the number. */
export async function fetchDmUnreadCount(): Promise<number> {
  const body = (await get("/api/conversations/unread-count")) as { unreadCount: number };
  // A malformed body shows 0, never NaN in the badge.
  return typeof body?.unreadCount === "number" ? body.unreadCount : 0;
}

/** Badge poll interval: same 45 s as the bell. */
const BADGE_POLL_MS = 45_000;

/**
 * Unread-message count for the nav badge. Polled while the tab is visible,
 * refreshed on focus and on MESSAGES_CHANGED; 0 when signed out. Silent on
 * failure (chrome must not show errors). Same shape as useUnreadCount().
 */
export function useDmUnreadCount(enabled: boolean): number {
  // Last server answer; never a guess.
  const [count, setCount] = useState(0);
  useEffect(() => {
    // Signed out: nothing to poll.
    if (!enabled) return;
    // Drops late responses after unmount.
    let live = true;
    /** One fetch, skipped while hidden. */
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      fetchDmUnreadCount().then((n) => { if (live) setCount(n); }).catch(() => {});
    };
    // Immediate first read, then the interval (hidden ticks are no-ops).
    refresh();
    const timer = setInterval(refresh, BADGE_POLL_MS);
    // Back to the tab, or read state changed: refetch now.
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener(MESSAGES_CHANGED_EVENT, refresh);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener(MESSAGES_CHANGED_EVENT, refresh);
    };
  }, [enabled]);
  // Signed out always reads 0.
  return enabled ? count : 0;
}

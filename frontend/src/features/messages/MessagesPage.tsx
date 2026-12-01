/**
 * /messages, /messages/:conversationId and /messages/with/:userId — 1:1 DMs.
 *
 * Inbox-pattern page: conversation list on the left, the open thread on the
 * right (one pane at a time below 768px). 1on1_sb had no DM screen, so this
 * is new UI in the app's existing visual language.
 *
 * LIVE + POLLING: the page holds ONE socket (useDmSocket). Pushed messages go
 * to the open thread and refresh the inbox. While the socket is down — prod
 * today (TLS pending), or any blip — the thread polls every 5 s and the inbox
 * every 15 s, visible tab only. On every reconnect both refetch once, so
 * nothing sent during the gap is missed.
 */
// Hooks: state, memoised loaders, effects, and a ref-held push listener.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, RefObject } from "react";
// Route params, redirects for /with/:userId, and in-app links.
import { Link, useNavigate, useParams } from "react-router-dom";
// Signed-in chrome.
import { AppShell } from "../../components/AppShell";
// Status-aware errors (404 = not your conversation).
import { ApiError } from "../../lib/api";
// The signed-in user decides which bubbles are "mine".
import { useAuth } from "../../lib/auth";
// "3m", "2h" — the feed's compact age format.
import { shortAge } from "../../lib/feedApi";
// Avatar initials, shared helper.
import { initialsOf } from "../../lib/usersApi";
// Transport, types and the two hooks.
import {
  MAX_MESSAGE_LENGTH,
  fetchConversation,
  fetchConversations,
  fetchThread,
  markConversationRead,
  openConversation,
  sendDirectMessage,
} from "../../lib/messagesApi";
// The page's one socket (kept out of lib/ so AppShell's chunk stays socket-free).
import { useDmSocket } from "./useDmSocket";
import type { ConversationDetail, ConversationSummary, DirectMessage } from "../../lib/messagesApi";
// Page styles, `dm-` prefix.
import "./messages.css";

/** Poll cadence while the socket is down: a thread is a conversation, the inbox is a list. */
const THREAD_POLL_MS = 5_000;
const INBOX_POLL_MS = 15_000;

/** A push listener the open thread registers; the page calls it on 'dm:message'. */
type PushListener = (message: DirectMessage) => void;

/** Oldest-first merge by id: polling, pushes and our own sends may overlap. */
function mergeMessages(current: DirectMessage[], incoming: DirectMessage[]): DirectMessage[] {
  // Map by id: a message seen twice renders once.
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  // (sentAt, id) ascending — the server's keyset order, reversed for reading.
  return [...byId.values()].sort((a, b) => (a.sentAt === b.sentAt ? (a.id < b.id ? -1 : 1) : a.sentAt < b.sentAt ? -1 : 1));
}

/** Runs `fn` now-ish and every `ms` while `active` and the tab is visible. */
function usePoll(active: boolean, ms: number, fn: () => void) {
  useEffect(() => {
    // Socket up: pushes cover delivery, no polling.
    if (!active) return;
    // Hidden tabs skip the tick; the next visible tick catches up.
    const timer = setInterval(() => { if (document.visibilityState === "visible") fn(); }, ms);
    return () => clearInterval(timer);
  }, [active, ms, fn]);
}

/** Circle with initials; no image hosting yet. */
function Avatar({ name }: { name: string }) {
  // aria-hidden: the name is always printed beside it.
  return <span className="dm-avatar" aria-hidden="true">{initialsOf(name)}</span>;
}

/** The conversation list. */
function Inbox({ items, error, activeId }: { items: ConversationSummary[] | null; error: string | null; activeId?: string }) {
  // First load still in flight.
  if (items === null && !error) return <p className="ui-label dm-state" role="status">Loading conversations…</p>;
  // Failure: say so; the poll/push retries on its own.
  if (error) return <p className="ui-notice" role="alert">{error}</p>;
  // A real empty answer, not a failure.
  if (items && items.length === 0) {
    return <p className="dm-state">No messages yet. When you message someone, or someone messages you, the conversation shows up here.</p>;
  }
  return (
    <ul className="dm-list">
      {items!.map((c) => (
        <li key={c.id}>
          <Link
            to={`/messages/${c.id}`}
            className={`dm-row${c.id === activeId ? " dm-row--on" : ""}${c.unreadCount > 0 ? " dm-row--unread" : ""}`}
            // The open thread is announced as the current one.
            aria-current={c.id === activeId ? "page" : undefined}
          >
            <Avatar name={c.otherUser.fullName} />
            <span className="dm-row__body">
              <span className="dm-row__top">
                <span className="dm-row__name">{c.otherUser.fullName}</span>
                <span className="dm-row__age ui-num">{shortAge(c.lastMessageAt)}</span>
              </span>
              {/* One-line preview; CSS truncates. React escapes the text. */}
              <span className="dm-row__preview">{c.lastMessage?.text ?? ""}</span>
            </span>
            {c.unreadCount > 0 ? (
              <span className="dm-row__badge ui-num">
                {c.unreadCount}
                {/* Spoken: "3 unread", not just "3". */}
                <span className="ui-visually-hidden"> unread</span>
              </span>
            ) : null}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** One open thread. Keyed by id in the parent, so switching threads resets all state. */
function Thread({ id, myId, connected, listenerRef, onActivity }: {
  id: string;
  myId: string;
  connected: boolean;
  listenerRef: RefObject<PushListener | null>;
  onActivity: () => void;
}) {
  // Header (other person); null while loading.
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  // Oldest first, as read.
  const [messages, setMessages] = useState<DirectMessage[]>([]);
  // Cursor for "Load older"; null = start of thread reached (or not loaded).
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  // Load failure (404 = not yours / gone).
  const [error, setError] = useState<string | null>(null);
  // Composer state.
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // Scroll container, pinned to the newest message.
  const scrollRef = useRef<HTMLDivElement>(null);
  // Label/field association.
  const fieldId = useId();

  /** Merge, and mark read if the other person said something new. */
  const absorb = useCallback((incoming: DirectMessage[]) => {
    setMessages((prev) => mergeMessages(prev, incoming));
    // Their new line while we are looking at the thread = read.
    if (incoming.some((m) => m.senderId !== myId)) {
      markConversationRead(id).then(onActivity).catch(() => {});
    }
  }, [id, myId, onActivity]);

  /** Fetch the newest page and merge it (first load, poll tick, reconnect). */
  const loadLatest = useCallback((first = false) => {
    fetchThread(id)
      .then((page) => {
        // Server order is newest first.
        absorb([...page.content].reverse());
        // Only the first load sets the "older" cursor; later merges keep the deeper one.
        if (first) setOlderCursor(page.hasNext ? page.nextCursor : null);
        setError(null);
      })
      .catch((err) => {
        // 404 is final; other errors are retried by the poll.
        setError(err instanceof ApiError && err.status === 404 ? "This conversation doesn't exist or isn't yours." : "Couldn't load messages. Retrying…");
      });
  }, [id, absorb]);

  // First load: header + newest page.
  useEffect(() => {
    fetchConversation(id).then(setDetail).catch(() => {});
    loadLatest(true);
  }, [id, loadLatest]);

  // Every socket (re)connect: one catch-up fetch for anything sent during the gap.
  useEffect(() => { if (connected) loadLatest(); }, [connected, loadLatest]);

  // Socket down: poll.
  const pollLatest = useCallback(() => loadLatest(), [loadLatest]);
  usePoll(!connected, THREAD_POLL_MS, pollLatest);

  // Receive pushes for THIS thread through the page's single socket.
  useEffect(() => {
    listenerRef.current = (m) => { if (m.conversationId === id) absorb([m]); };
    return () => { listenerRef.current = null; };
  }, [id, absorb, listenerRef]);

  // Keep the newest message in view as the list grows.
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  /** "Load older messages": next page behind the cursor, prepended by the merge. */
  function loadOlder() {
    if (!olderCursor) return;
    fetchThread(id, olderCursor)
      .then((page) => {
        setMessages((prev) => mergeMessages(prev, [...page.content].reverse()));
        setOlderCursor(page.hasNext ? page.nextCursor : null);
      })
      .catch(() => setError("Couldn't load older messages."));
  }

  /** Send the draft; the stored row comes back and is merged like any other. */
  async function submit(event?: FormEvent) {
    event?.preventDefault();
    const text = draft;
    // Blank is refused by the server too; don't even ask.
    if (text.trim() === "" || sending) return;
    setSending(true);
    setSendError(null);
    try {
      const saved = await sendDirectMessage(id, text);
      setMessages((prev) => mergeMessages(prev, [saved]));
      // Cleared only on success, so a failed send keeps the text.
      setDraft("");
      // Inbox order changed.
      onActivity();
    } catch (err) {
      setSendError(err instanceof ApiError ? err.message : "Couldn't send. Check your connection and try again.");
    } finally {
      setSending(false);
    }
  }

  /** Enter sends, Shift+Enter is a newline (chat convention). */
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // isComposing: don't send mid-IME composition (CJK input).
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }

  // Over the cap: the button disables and the counter turns red.
  const over = draft.length > MAX_MESSAGE_LENGTH;

  return (
    <section className="dm-thread" aria-label={detail ? `Conversation with ${detail.otherUser.fullName}` : "Conversation"}>
      <header className="dm-thread__head">
        {/* Narrow screens show one pane; this returns to the list. */}
        <Link to="/messages" className="dm-back">← All messages</Link>
        {detail ? (
          <>
            <Avatar name={detail.otherUser.fullName} />
            {/* Deleted accounts have no profile to open. */}
            {detail.otherUser.id ? (
              <Link to={`/profile/${detail.otherUser.id}`} className="dm-thread__name">{detail.otherUser.fullName}</Link>
            ) : (
              <span className="dm-thread__name">{detail.otherUser.fullName}</span>
            )}
          </>
        ) : null}
        {/* Honest delivery state: live via socket, or checking every few seconds. */}
        <span className="dm-live ui-label" role="status">{connected ? "Live" : "Checking for new messages every few seconds"}</span>
      </header>

      <div className="dm-scroll" ref={scrollRef}>
        {olderCursor ? (
          <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm dm-older" onClick={loadOlder}>Load older messages</button>
        ) : null}
        {error ? <p className="ui-notice" role="alert">{error}</p> : null}
        {messages.length === 0 && !error ? <p className="dm-state">No messages yet. Say hello.</p> : null}
        {/* aria-live: new messages are read out as they arrive. */}
        <ol className="dm-messages" aria-live="polite">
          {messages.map((m) => (
            <li key={m.id} className={`dm-msg${m.senderId === myId ? " dm-msg--mine" : ""}`}>
              {/* white-space: pre-wrap in CSS keeps the sender's line breaks. */}
              <p className="dm-msg__text">{m.text}</p>
              <time className="dm-msg__time ui-num" dateTime={m.sentAt}>{shortAge(m.sentAt)}</time>
            </li>
          ))}
        </ol>
      </div>

      <form className="dm-composer" onSubmit={submit}>
        <label className="ui-visually-hidden" htmlFor={fieldId}>Message</label>
        <textarea
          id={fieldId}
          className="ui-field__input dm-composer__input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          rows={2}
          placeholder="Write a message"
          aria-invalid={over ? true : undefined}
          // Disabled until the thread is known to be ours.
          disabled={error !== null && messages.length === 0}
        />
        <div className="dm-composer__foot">
          {/* Counter only near the cap, where it matters. */}
          <span className={`ui-num dm-count${over ? " dm-count--over" : ""}`}>
            {draft.length > MAX_MESSAGE_LENGTH - 200 ? `${draft.length}/${MAX_MESSAGE_LENGTH}` : ""}
          </span>
          {sendError ? <span className="dm-send-error" role="alert">{sendError}</span> : null}
          <button type="submit" className="ui-btn ui-btn--sm" disabled={sending || over || draft.trim() === ""}>
            {sending ? "Sending…" : "Send"}
          </button>
        </div>
      </form>
    </section>
  );
}

/** /messages/with/:userId — get-or-create the thread, then replace the URL. */
function OpenWith({ userId }: { userId: string }) {
  const navigate = useNavigate();
  // Shown only if the open fails (unknown user, yourself).
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    // replace: Back must not bounce through this redirect again.
    openConversation(userId)
      .then((cid) => navigate(`/messages/${cid}`, { replace: true }))
      .catch((err) => setError(err instanceof ApiError ? err.message : "Couldn't open the conversation."));
  }, [userId, navigate]);
  return error ? <p className="ui-notice" role="alert">{error}</p> : <p className="ui-label dm-state" role="status">Opening conversation…</p>;
}

export default function MessagesPage() {
  // Which thread (if any) the URL names.
  const { conversationId, userId } = useParams();
  // RequireAuth guarantees a user here.
  const { user } = useAuth();
  // Inbox state lives here: pushes and the thread both refresh it.
  const [inbox, setInbox] = useState<ConversationSummary[] | null>(null);
  const [inboxError, setInboxError] = useState<string | null>(null);
  // The open thread's push listener (set by <Thread>).
  const listenerRef = useRef<PushListener | null>(null);

  /** Refetch the first inbox page. */
  const loadInbox = useCallback(() => {
    fetchConversations()
      .then((page) => { setInbox(page.content); setInboxError(null); })
      .catch(() => setInboxError("Couldn't load your conversations. Retrying…"));
  }, []);

  /** One socket for the page: hand pushes to the open thread, refresh the list. */
  const onPush = useCallback((m: DirectMessage) => {
    listenerRef.current?.(m);
    loadInbox();
  }, [loadInbox]);
  const connected = useDmSocket(onPush);

  // First load, and a catch-up on every reconnect.
  useEffect(() => { loadInbox(); }, [loadInbox, connected]);
  // Socket down: poll the list.
  usePoll(!connected, INBOX_POLL_MS, loadInbox);

  // Which pane narrow screens show.
  const showThread = Boolean(conversationId || userId);

  return (
    <AppShell>
      <main className={`dm-main${showThread ? " dm-main--thread" : ""}`}>
        <section className="dm-inbox" aria-labelledby="dm-title">
          <h1 id="dm-title" className="dm-title">Messages</h1>
          <Inbox items={inbox} error={inboxError} activeId={conversationId} />
        </section>
        {userId ? (
          <section className="dm-thread"><OpenWith userId={userId} /></section>
        ) : conversationId && user ? (
          <Thread key={conversationId} id={conversationId} myId={user.id} connected={connected} listenerRef={listenerRef} onActivity={loadInbox} />
        ) : (
          <section className="dm-thread dm-thread--empty"><p className="dm-state">Choose a conversation to read it.</p></section>
        )}
      </main>
    </AppShell>
  );
}

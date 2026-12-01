/**
 * /notifications — the caller's notification tray.
 *
 * 1on1 PORT: REST only. The donor also merged a STOMP push stream into this
 * list; realtime is deferred here (no WebSocket through Vercel, no wss:// to
 * the box yet), so new items appear on the next visit or reload, and the bell
 * stays fresh by polling (lib/notificationsApi.ts useUnreadCount — the
 * realtime seam lives there). Paging is keyset (nextCursor), not page numbers.
 *
 * State is kept as overlays on top of the first page (pushed items, extra
 * pages, locally-read ids) instead of copying the fetched page into state:
 * copying needs a sync effect, and a sync effect is where stale-overwrite bugs
 * live. The overlays are derived into the rendered list on every render.
 *
 * After every change to read state, and on every push, this page fires
 * `notifications:changed` on window — peer 4's AppShell listens and refetches
 * the unread badge, so the badge never needs its own socket.
 */
// useCallback memoises the loader (useResource's dependency); useState holds the overlays.
import { useCallback, useState } from "react";
// Client-side navigation to the entity a notification points at.
import { Link } from "react-router-dom";
// Same signed-in chrome as every other app page.
import { AppShell } from "../../components/AppShell";
// The project's one fetch-state pattern (loading/ready/failed + reload) — reused rather than hand-rolled.
import { useResource } from "../../lib/useResource";
// Shared relative-time formatter so "2h" reads the same here as on the feed.
import { shortAge } from "../../lib/feedApi";
// The bell's event, named once in lib/notificationsApi so both sides spell it alike.
import { announceNotificationsChanged } from "../../lib/notificationsApi";
// Endpoint wrappers for NotificationController.
import { fetchNotifications, markAllNotificationsRead, markNotificationRead } from "./api";
// DTO and enum shapes, mirrored from the Java records.
import type { NotificationEntityType, NotificationResponse, NotificationType } from "./types";
// Page-scoped styles, `nt-` prefix.
import "./notifications.css";

// Contract with AppShell's bell; the event name itself lives in lib/notificationsApi.
function announceChanged() {
  // Delegates so the name is spelled in exactly one place app-wide.
  announceNotificationsChanged();
}

// Error text for inline notices; ApiError/NetworkError both extend Error and carry the server's or transport's wording.
function messageOf(error: unknown): string {
  // Anything thrown that isn't an Error (shouldn't happen) still gets a readable sentence.
  return error instanceof Error ? error.message : "Something went wrong.";
}

// Payload values are `unknown` (emitters decide keys); this returns a usable string or null so callers can `??` a fallback.
function payloadText(payload: Record<string, unknown>, key: string): string | null {
  // Read once; payload may be a server-empty Map.of() so a missing key is normal.
  const value = payload[key];
  // Blank strings count as missing so a fallback like "Someone" still kicks in.
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

// The two words most sentences need, resolved once per item from the payload snapshot.
type Words = { actor: string; session: string };

// Exhaustive over NotificationType: a backend enum addition mirrored in types.ts fails compilation here until it gets a sentence.
const SENTENCE: Record<NotificationType, (words: Words) => string> = {
  // FollowService emits this with actorName/actorUsername.
  NEW_FOLLOWER: (w) => `${w.actor} started following you`,
  // No emitter yet; the commentExcerpt key is reserved for it.
  NEW_COMMENT: (w) => `${w.actor} commented on your post`,
  // PostLikeService emits this with postExcerpt.
  NEW_LIKE: (w) => `${w.actor} liked your post`,
  // No emitter yet.
  REPOST: (w) => `${w.actor} reposted your post`,
  // No emitter yet.
  MENTION: (w) => `${w.actor} mentioned you`,
  // No emitter and no DM backend; kept so the type stays exhaustive.
  NEW_MESSAGE: (w) => `${w.actor} sent you a message`,
  // SessionBookingService: payload carries sessionTitle (a title snapshot).
  SESSION_REQUESTED: (w) => `${w.actor} requested ${w.session}`,
  // Same emitter and payload as above.
  SESSION_ACCEPTED: (w) => `${w.actor} accepted ${w.session}`,
  // "declined" reads kinder than "rejected" for the person receiving it.
  SESSION_REJECTED: (w) => `${w.actor} declined ${w.session}`,
  // Same emitter and payload.
  SESSION_RESCHEDULED: (w) => `${w.actor} rescheduled ${w.session}`,
  // A reminder has no meaningful actor, so it leads with the session.
  SESSION_REMINDER: (w) => `Reminder: ${w.session} is coming up`,
  // Same emitter and payload.
  SESSION_CANCELLED: (w) => `${w.actor} cancelled ${w.session}`,
  // Same emitter and payload.
  SESSION_COMPLETED: (w) => `${w.actor} marked ${w.session} as completed`,
  // System kinds below have no actor to name.
  PAYMENT_CONFIRMED: () => "Your payment was confirmed",
  // No emitter yet.
  REFUND_PROCESSED: () => "Your refund was processed",
  // No emitter yet.
  CERTIFICATE_ISSUED: () => "A certificate was issued to you",
  // No emitter yet.
  BADGE_AWARDED: () => "You earned a new badge",
  // No emitter yet.
  AI_TASK_COMPLETE: () => "Your AI task finished",
  // No emitter yet.
  MODERATION_ACTION: () => "A moderator reviewed your content",
};

// Exhaustive over NotificationEntityType; null means "no page to open", and the item renders as plain text with only a Mark-read control.
const LINK: Record<NotificationEntityType, (item: NotificationResponse) => string | null> = {
  // A follower: entityId is the follower's id (FollowService); actorId is the same person, used if the pointer is missing.
  USER: (item) => {
    // Prefer the pointer, fall back to the actor — both name the same user for NEW_FOLLOWER.
    const id = item.entityId ?? item.actorId;
    // /profile/:id is the existing public-profile route in App.tsx.
    return id ? `/profile/${id}` : null;
  },
  // There is no single-post page; the post lives in the feed.
  POST: () => "/feed",
  // A comment also lives under its post in the feed.
  COMMENT: () => "/feed",
  // Deep link to the booking itself: SessionsPage reads ?booking= and fetches GET /api/bookings/{id}. Null-guarded so a pointer-less row still lands on the list.
  BOOKING: (item) => (item.entityId ? `/sessions?booking=${encodeURIComponent(item.entityId)}` : "/sessions"),
  // entityId here is a PAYMENT id, not a booking id — passing it as ?booking= would 404 in SessionsPage, so this stays the plain list until payments carry their booking id.
  PAYMENT: () => "/sessions",
  // Same reason: a MEETING id isn't a booking id, and meetings are entered from their booking on /sessions.
  MEETING: () => "/sessions",
  // Certifications render on the viewer's own profile.
  CERTIFICATION: () => "/profile",
  // Badges, likewise.
  BADGE: () => "/profile",
  // Reviews received show on the viewer's own profile.
  REVIEW: () => "/profile",
  // 1on1: an offering notification opens the offerings manager (peer 1's page).
  OFFERING: () => "/offerings",
  // Unused by 1on1: NEW_MESSAGE points at its CONVERSATION (below); a lone message has no page.
  MESSAGE: () => null,
  // A DM thread (wave 6): entityId is the conversation id; null-guarded to the inbox.
  CONVERSATION: (item) => (item.entityId ? `/messages/${encodeURIComponent(item.entityId)}` : "/messages"),
};

// A push may race the first-page fetch and arrive in both; the first occurrence (newest source) wins.
function dedupeById(list: NotificationResponse[]): NotificationResponse[] {
  // Ids seen so far in this pass.
  const seen = new Set<string>();
  // filter keeps order, which is already newest-first from both sources.
  return list.filter((item) => {
    // A repeat is the same row from another source — drop it.
    if (seen.has(item.id)) return false;
    // First sighting: remember it so later copies are dropped.
    seen.add(item.id);
    // Keep the first copy.
    return true;
  });
}

// One row of the tray. Kept in this file: it's used once and shares the maps above.
function NotificationItem({
  item,
  read,
  onRead,
}: {
  // The row to render.
  item: NotificationResponse;
  // Server `read` OR locally marked; resolved by the parent so the overlay logic lives in one place.
  read: boolean;
  // Parent owns the request and the badge event.
  onRead: () => void;
}) {
  // Payload snapshot is the render source of truth (actor may since be deleted — NotificationDtos' class comment).
  const actor = payloadText(item.payload, "actorName") ?? "Someone";
  // Quote the title so it reads as a name inside the sentence; generic wording when absent.
  const title = payloadText(item.payload, "sessionTitle");
  // Booking sentences need a noun even when the snapshot is missing.
  const session = title ? `“${title}”` : "your session";
  // `?.` guards a future enum constant the client hasn't mirrored yet: the item still renders instead of throwing.
  const sentence = SENTENCE[item.notificationType]?.({ actor, session }) ?? "You have a new notification";
  // The one type-specific excerpt key a notification may carry (NotificationDtos' payload-key convention).
  const excerpt =
    payloadText(item.payload, "commentExcerpt") ??
    payloadText(item.payload, "postExcerpt") ??
    payloadText(item.payload, "messageExcerpt");
  // A null entityType (system notification) has nowhere to go.
  const href = item.entityType ? (LINK[item.entityType]?.(item) ?? null) : null;

  // Shared inner content so the linked and unlinked variants can't drift apart.
  const content = (
    <>
      {/* Screen readers don't see the dot, so unread state is also spoken. */}
      {read ? null : <span className="ui-visually-hidden">Unread: </span>}
      {/* The sentence is the item's main line. */}
      <span className="nt-item__text">{sentence}</span>
      {/* Excerpt only when the emitter snapshotted one. */}
      {excerpt ? <span className="nt-item__excerpt">{excerpt}</span> : null}
      {/* <time> gives assistive tech and tooltips the exact instant behind "2h". */}
      <time className="ui-label nt-item__when" dateTime={item.createdAt} title={new Date(item.createdAt).toLocaleString()}>
        {shortAge(item.createdAt)}
      </time>
    </>
  );

  return (
    // The modifier drives the unread tint/dot; a class beats inline styles so CSS owns the look.
    <li className={read ? "nt-item" : "nt-item nt-item--unread"}>
      {/* Decorative unread marker; the spoken equivalent is inside `content`. */}
      {read ? null : <span className="nt-item__dot" aria-hidden="true" />}
      {href ? (
        // Opening the target counts as reading it, so the tap both navigates and marks read.
        <Link className="nt-item__body" to={href} onClick={read ? undefined : onRead}>
          {content}
        </Link>
      ) : (
        // No target: plain block, same layout.
        <div className="nt-item__body">{content}</div>
      )}
      {read ? null : (
        // Lets the viewer clear an item without leaving the page; aria-label disambiguates the repeated button text per row.
        <button
          type="button"
          className="ui-btn ui-btn--ghost ui-btn--sm nt-item__mark"
          onClick={onRead}
          aria-label={`Mark as read: ${sentence}`}
        >
          Mark read
        </button>
      )}
    </li>
  );
}

// The extra pages fetched by "Load more", kept apart from page 0 so useResource still owns the first load.
// `cursor` is the keyset position for the NEXT page (null = no more).
type MorePages = { items: NotificationResponse[]; cursor: string | null };

// Default export: App.tsx lazy-loads this route (fan-out rules §2.2).
export default function NotificationsPage() {
  // Stable identity so useResource fetches once, not on every render.
  const loadFirst = useCallback(() => fetchNotifications(), []);
  // First page + its loading/error state + retry.
  const { status, data, error, reload } = useResource(loadFirst);
  // Pages 1..n from "Load more"; null until the first extra page is requested.
  const [more, setMore] = useState<MorePages | null>(null);
  // Ids marked read in this visit; overlays the server `read` flag without mutating fetched data.
  const [readIds, setReadIds] = useState<ReadonlySet<string>>(() => new Set());
  // One in-flight bulk action at a time, so "Load more" and "Mark all read" can't interleave.
  const [busy, setBusy] = useState<"more" | "all" | null>(null);
  // Failures of actions (not of the first load, which has its own state) surface inline.
  const [actionError, setActionError] = useState<string | null>(null);

  // First page + later pages. Keyset pages are disjoint, but dedupe stays as a cheap guard.
  const items = dedupeById([...(data?.content ?? []), ...(more?.items ?? [])]);
  // Where "Load more" continues from: the latest fetched page's cursor.
  const nextCursor = more ? more.cursor : (data?.nextCursor ?? null);
  // A cursor exists exactly when the server said there is more.
  const hasNext = nextCursor !== null;

  // Mark one row read. Awaited before updating so the UI never claims a read the server didn't record.
  async function markOne(id: string) {
    // Clear a stale failure so the notice reflects only this attempt.
    setActionError(null);
    // The request can fail (offline, 404 if the row is gone) — surface it rather than swallow it.
    try {
      // Idempotent server-side; a repeat tap is harmless.
      await markNotificationRead(id);
      // New Set so React sees a new reference and re-renders.
      setReadIds((previous) => new Set(previous).add(id));
      // Badge count dropped by one.
      announceChanged();
    } catch (failure) {
      // Inline notice with the server's own wording.
      setActionError(messageOf(failure));
    }
  }

  // Flip every unread row server-side, then reflect it locally for everything currently shown.
  async function markAll() {
    // Blocks double submits and the competing "Load more".
    setBusy("all");
    // Fresh attempt, fresh notice.
    setActionError(null);
    // Server failure must not leave the button stuck — hence finally.
    try {
      // Server marks rows on unloaded pages too; those arrive already read when fetched later.
      await markAllNotificationsRead();
      // Mark exactly what's on screen; a push landing afterwards stays unread, as it should.
      setReadIds(new Set(items.map((item) => item.id)));
      // Badge goes to zero.
      announceChanged();
    } catch (failure) {
      // Same inline surface as other actions.
      setActionError(messageOf(failure));
    } finally {
      // Re-enable controls whatever happened.
      setBusy(null);
    }
  }

  // Fetch the next page and append it.
  async function loadMore() {
    // Disables the button and shows progress.
    setBusy("more");
    // Fresh attempt, fresh notice.
    setActionError(null);
    // A failed page fetch must still release the busy flag.
    try {
      // Continue strictly after the last row shown.
      const next = await fetchNotifications({ cursor: nextCursor });
      // Functional update: appends to whatever is there now, not to a stale closure.
      setMore((previous) => ({
        // Older rows go after the ones already shown.
        items: [...(previous?.items ?? []), ...next.content],
        // null when the server says this was the last page.
        cursor: next.nextCursor,
      }));
    } catch (failure) {
      // Inline notice; the button stays so the viewer can retry.
      setActionError(messageOf(failure));
    } finally {
      // Re-enable controls.
      setBusy(null);
    }
  }

  return (
    <AppShell>
      {/* Main landmark for the page's content column. */}
      <main className="nt-main">
        {/* Title row with the bulk action on the right. */}
        <div className="nt-head">
          {/* Page heading; the route has no other h1. */}
          <h1 className="nt-title">Notifications</h1>
          {items.length > 0 ? (
            // Always enabled when there are rows: unread rows may sit on pages not loaded yet, which only the server can see.
            <button
              type="button"
              className="ui-btn ui-btn--ghost ui-btn--sm"
              onClick={markAll}
              disabled={busy !== null}
            >
              {/* Progress text so the click visibly registered. */}
              {busy === "all" ? "Marking…" : "Mark all read"}
            </button>
          ) : null}
        </div>

        {/* role=alert announces action failures without moving focus. */}
        {actionError ? (
          <p className="ui-notice" role="alert">
            {actionError}
          </p>
        ) : null}

        {/* role=status: polite announcement that something is loading. */}
        {status === "loading" && items.length === 0 ? (
          <p className="ui-label nt-state" role="status">
            Loading notifications…
          </p>
        ) : null}

        {/* First-load failure: the reason plus a retry, same shape as Feed's error state. */}
        {status === "failed" ? (
          <div className="nt-empty">
            {/* Says what failed. */}
            <p className="nt-empty__title">Couldn't load notifications</p>
            {/* Says why, in the server's or transport's words. */}
            <p className="nt-empty__body">{messageOf(error)}</p>
            {/* useResource's reload re-runs the first-page fetch. */}
            <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={reload}>
              Try again
            </button>
          </div>
        ) : null}

        {/* A real empty answer, not a failure — no placeholder rows (no faking). */}
        {status === "ready" && items.length === 0 ? (
          <div className="nt-empty">
            {/* Plain statement of the state. */}
            <p className="nt-empty__title">No notifications yet</p>
            {/* Tells the viewer what will show up here. Follows, likes and comments emit today (routes/users.js, routes/posts.js). */}
            <p className="nt-empty__body">
              New followers, likes and comments on your posts, and updates to sessions you book appear here.
            </p>
            {/* An empty tray is a starting point, not a dead end: booking a session is the surest way to get updates here. Label matches the "Discover" nav item and the /search page's own "Discover people" heading. */}
            <Link className="ui-btn ui-btn--sm" to="/search">
              Discover people
            </Link>
          </div>
        ) : null}

        {/* Rendered whenever there's anything. */}
        {items.length > 0 ? (
          <ul className="nt-list">
            {items.map((item) => (
              // `read` merges the server flag with this visit's local marks.
              <NotificationItem
                key={item.id}
                item={item}
                read={item.read || readIds.has(item.id)}
                onRead={() => void markOne(item.id)}
              />
            ))}
          </ul>
        ) : null}

        {/* Only when the server says there's more. */}
        {hasNext ? (
          <button
            type="button"
            className="ui-btn ui-btn--ghost ui-btn--sm nt-more"
            onClick={loadMore}
            disabled={busy !== null}
          >
            {/* Progress text while the page is in flight. */}
            {busy === "more" ? "Loading…" : "Load more"}
          </button>
        ) : null}
      </main>
    </AppShell>
  );
}

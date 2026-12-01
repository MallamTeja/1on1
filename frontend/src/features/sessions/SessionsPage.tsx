// Ported from 1on1_sb features/sessions/SessionsPage.tsx. 1on1 changes: import
// paths, and payment + cancellation/refund facts in the booking detail.
// useCallback memoises loaders (useResource re-runs when the loader changes).
import { useCallback, useState } from "react";
// URL holds tab/filter/page/selection so back, refresh and deep links all work.
import { Link, useSearchParams } from "react-router-dom";
// Same nav + top bar as every signed-in route.
import { AppShell } from "../../components/AppShell";
// The product's repeated time block — a booking row is one bounded slot.
import { SlotBlock } from "../../components/SlotBlock";
// Viewer id decides which side of each booking we're on.
import { useAuth } from "../../lib/auth";
// The repo's fetch-state hook: loading / ready / failed + reload.
import { useResource } from "../../lib/useResource";
// Enum mirror, for typing the status filter.
// 1on1: BookingStatus lives in sessionsApi (lib/types.ts is auth-only).
import type { BookingStatus } from "../../lib/sessionsApi";
// Endpoint wrappers for this feature.
import { fetchBooking, fetchMyBookings } from "./api";
// Shared action buttons (also used on the Dashboard).
import { BookingActions } from "./BookingActions";
// Wave 7: leave/read a review on a completed booking.
import { BookingReview } from "./BookingReview";
// Server-rule mirror + display helpers.
import {
  STATUS_VIEW,
  counterpartOf,
  formatDay,
  formatPrice,
  formatTime,
  pillClass,
  sideOf,
  slotVariantOf,
} from "./bookingView";
// Feature DTOs.
import type { BookingResponseFull, BookingSide } from "./types";
// 1on1: the meeting room link for a booking (peer 2's module, read-only import).
import { fetchMeetingForBooking } from "../../lib/meetingApi";

/**
 * 1on1: "Join call" for a booking whose meeting is live. Rendered only inside
 * an opened detail, so a list of 20 rows does not make 20 meeting requests.
 * Renders nothing while loading or when the server says no room (404).
 */
function JoinCall({ bookingId }: { bookingId: string }) {
  // Loader keyed on the booking, so a different detail refetches.
  const load = useCallback(() => fetchMeetingForBooking(bookingId), [bookingId]);
  // Same fetch-state hook as the rest of the page.
  const { status, data } = useResource(load);
  // No room (yet) or still loading: show nothing rather than a dead link.
  if (status !== "ready" || !data) return null;
  // A real route link, so it opens in-app and survives a refresh.
  return (
    <Link className="ui-btn ui-btn--sm" to={`/meeting/${data.meetingId}`} data-testid="booking-join-call">
      Join call
    </Link>
  );
}
// Page styles, `ss-` prefix.
import "./sessions.css";

/** Every status, in lifecycle order, for the filter's options. */
const STATUSES = Object.keys(STATUS_VIEW) as BookingStatus[];

/** Narrow an untrusted `?status=` value to the enum; junk means "all". */
function asStatus(value: string | null): BookingStatus | undefined {
  // hasOwn avoids matching inherited keys like "toString".
  return value !== null && Object.hasOwn(STATUS_VIEW, value) ? (value as BookingStatus) : undefined;
}

/**
 * Booking ids are server-side UUIDs (SessionBooking.id), so anything else in
 * `?booking=` can't name a booking and is never worth a request.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The expanded view of one booking. Fetches GET /api/bookings/{id} itself so a
 * deep link (e.g. from a notification) works even when the booking isn't on
 * the current list page, and so actions always start from a fresh read.
 */
function BookingDetail({
  id,
  viewerId,
  standalone,
  onChange,
}: {
  // Booking to load.
  id: string;
  // Signed-in user id, for side + actions.
  viewerId: string;
  // Deep-linked booking with no list row above it: show its own summary.
  standalone: boolean;
  // Lets the list row reflect a status change made here.
  onChange: (updated: BookingResponseFull) => void;
}) {
  // Loader keyed on id; a new id refetches.
  const load = useCallback(() => fetchBooking(id), [id]);
  // Same loading/failed contract as every other page.
  const { status, data, error, reload } = useResource(load);
  // The server's answer to our last action beats the earlier fetch.
  const [latest, setLatest] = useState<BookingResponseFull | null>(null);

  // Loading: a polite status line, not a spinner, matching the page's quiet style.
  if (status === "loading") {
    // role=status announces it without stealing focus.
    return (
      <p className="ss-detail ss-muted" role="status" id={`ss-detail-${id}`}>
        Loading booking…
      </p>
    );
  }
  // Failed or empty: say so and offer a retry; a 403/404 means not ours.
  if (status === "failed" || !data) {
    // role=alert so the failure is announced.
    return (
      <div className="ss-detail" role="alert" id={`ss-detail-${id}`}>
        {/* The wrapper's message ("Request failed with 403") names the cause. */}
        <p className="ss-error">
          Couldn't load this booking. {error instanceof Error ? error.message : ""}
        </p>
        {/* Transient failures deserve a one-click retry. */}
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={reload}>
          Try again
        </button>
      </div>
    );
  }

  // Newest known state of this booking.
  const booking = latest ?? data;
  // Our side, from the booking itself — a deep link may not match the open tab.
  const side = sideOf(booking, viewerId);
  // The other party; fall back to the provider for a read-only stranger view.
  const other = counterpartOf(booking, side ?? "requester");
  // Ranked candidate times, shown while the provider is still deciding.
  const slots = [...booking.preferredSlots].sort((a, b) => a.priority - b.priority);

  return (
    // id matches the row toggle's aria-controls.
    <div className="ss-detail" id={`ss-detail-${id}`}>
      {/* Deep link: no row above, so carry the summary here. */}
      {standalone ? (
        <SlotBlock
          time={formatTime(booking.scheduledStartAt)}
          duration={`${booking.durationMinutes} min`}
          title={booking.title}
          meta={`With ${other.fullName} · ${formatDay(booking.scheduledStartAt)}`}
          variant={slotVariantOf(booking.status)}
          badge={<span className={pillClass(booking.status)}>{STATUS_VIEW[booking.status].label}</span>}
        />
      ) : null}

      {/* Definition list: label/value pairs are exactly what dl is for. */}
      <dl className="ss-facts">
        {/* Full window, so the end time is visible without arithmetic. */}
        <div>
          <dt className="ui-label">When</dt>
          <dd className="ui-num">
            {formatDay(booking.scheduledStartAt)} · {formatTime(booking.scheduledStartAt)}–
            {formatTime(booking.scheduledEndAt)}
          </dd>
        </div>
        {/* Wave 7: a pending proposal sits beside the agreed time, which still stands. */}
        {booking.proposedStartAt ? (
          <div data-testid="booking-proposed-time">
            <dt className="ui-label">Proposed new time</dt>
            <dd className="ui-num">
              {/* Viewer's own zone, same format as "When" so the two compare at a glance. */}
              {formatDay(booking.proposedStartAt)} · {formatTime(booking.proposedStartAt)}
              {/* End is server-derived; omitted rather than guessed if absent. */}
              {booking.proposedEndAt ? `–${formatTime(booking.proposedEndAt)}` : ""}
            </dd>
          </div>
        ) : null}
        {/* Link to their profile: who they are matters before accepting. */}
        <div>
          <dt className="ui-label">{side === "provider" ? "Requested by" : "Hosted by"}</dt>
          <dd>
            <Link to={`/profile/${other.id}`}>{other.fullName}</Link>
            {other.headline ? <span className="ss-muted"> · {other.headline}</span> : null}
          </dd>
        </div>
        {/* The booking's own price snapshot, not the offering's current price. */}
        <div>
          <dt className="ui-label">Price</dt>
          <dd className="ui-num">
            {formatPrice(booking.priceAmount, booking.currency)}
            {/* 1on1: the mock payment status, so "Paid" vs "Refunded" is visible. */}
            {booking.payment ? <span className="ss-muted"> · {booking.payment.status.toLowerCase().replace(/_/g, " ")}</span> : null}
          </dd>
        </div>
        {/* 1on1: what the server decided on cancel — the refund is the question people ask. */}
        {booking.cancellation ? (
          <div data-testid="booking-refund">
            <dt className="ui-label">Refund</dt>
            <dd className="ui-num">
              {/* Amounts in the booking's own currency; fee shown only when one applied. */}
              {formatPrice(booking.cancellation.refundAmount, booking.currency)} refunded
              {booking.cancellation.feeAmount > 0 ? ` · ${formatPrice(booking.cancellation.feeAmount, booking.currency)} fee` : ""}
              {/* The policy rule that applied, in the server's own words. */}
              <span className="ss-muted"> · {booking.cancellation.ruleLabel}</span>
            </dd>
          </div>
        ) : null}
        {/* Only worth a line once it has happened. */}
        {booking.rescheduleCount > 0 ? (
          <div>
            <dt className="ui-label">Rescheduled</dt>
            <dd className="ui-num">
              {booking.rescheduleCount} time{booking.rescheduleCount === 1 ? "" : "s"}
            </dd>
          </div>
        ) : null}
      </dl>

      {/* What the requester wants out of it — the main input to accept/decline. */}
      {booking.requesterNote ? (
        <div className="ss-note">
          <p className="ui-label">Note from the requester</p>
          <p>{booking.requesterNote}</p>
        </div>
      ) : null}

      {/* Provider's note, when they left one. */}
      {booking.providerNote ? (
        <div className="ss-note">
          <p className="ui-label">Note from the host</p>
          <p>{booking.providerNote}</p>
        </div>
      ) : null}

      {/* The ranked times matter only while the request is open. */}
      {booking.status === "REQUESTED" && slots.length > 0 ? (
        <div className="ss-note">
          <p className="ui-label">Preferred times</p>
          {/* Ordered list: the rank is the meaning. */}
          <ol className="ss-slots">
            {slots.map((slot) => (
              <li key={slot.id} className="ui-num">
                {formatDay(slot.startAt)} · {formatTime(slot.startAt)}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {/* Wave 7: proposedBy says who asked, so name the next step for this viewer. */}
      {booking.status === "RESCHEDULED" ? (
        <p className="ui-notice">
          {/* Unknown proposer (pre-wave-7 server) falls back to the general rule. */}
          {booking.proposedBy == null
            ? "A new time was proposed. Whoever didn't propose it accepts or declines it."
            : booking.proposedBy === viewerId
              ? `You proposed a new time. ${other.fullName} accepts or declines it; until then the current time stands.`
              : `${other.fullName} proposed a new time. Accept it or decline to keep the current time.`}
        </p>
      ) : null}

      {/* Wave 7: reviews open once the session is done; mounted only inside an
          open detail, so the list never fires one reviews request per row. */}
      {booking.status === "COMPLETED" && side !== null ? (
        <BookingReview bookingId={booking.id} viewerId={viewerId} />
      ) : null}

      {/* 1on1: the call link only while the session is on; key on status so an
          accept made in this panel mounts it (and fetches) right away. */}
      {booking.status === "ACCEPTED" || booking.status === "IN_PROGRESS" ? (
        <JoinCall key={booking.status} bookingId={booking.id} />
      ) : null}

      {/* Actions are derived from status + side; renders nothing when closed. */}
      <BookingActions
        booking={booking}
        viewerId={viewerId}
        onChange={(updated) => {
          // Keep this panel current…
          setLatest(updated);
          // …and the row's pill above it.
          onChange(updated);
        }}
      />
    </div>
  );
}

/** /sessions — the signed-in user's bookings, from either side of the table. */
export default function SessionsPage() {
  // Viewer identity; the route is behind RequireAuth, so this is set in practice.
  const { user } = useAuth();
  // Empty string matches no booking party, so a missing user shows no actions.
  const viewerId = user?.id ?? "";
  // URL is the source of truth for every view setting.
  const [params, setParams] = useSearchParams();
  // Default tab: sessions I booked — the common case for most accounts.
  const side: BookingSide = params.get("side") === "provider" ? "provider" : "requester";
  // Validated filter; anything unknown falls back to "all".
  const statusFilter = asStatus(params.get("status"));
  // Raw `?page=`: a missing param is Number(null) = 0, junk is NaN.
  const rawPage = Number(params.get("page"));
  // 0-based like Spring's Pageable; NaN/negative become 0.
  // isFinite first: Math.trunc(NaN) is NaN and Infinity survives max(); trunc
  // stops "1.5" from showing "Page 2.5" and being sent as a fractional page.
  const page = Number.isFinite(rawPage) ? Math.max(0, Math.trunc(rawPage)) : 0;
  // Untrusted: hand-edited links and old notifications both land here.
  const bookingParam = params.get("booking");
  // The expanded booking, if any.
  // A non-UUID means "none selected", so junk never reaches GET /api/bookings/{id}.
  const selected = bookingParam !== null && UUID_RE.test(bookingParam) ? bookingParam : null;

  // Loader identity changes with the inputs, which is what triggers a refetch.
  const load = useCallback(
    // One page of one side, optionally filtered by status.
    () => fetchMyBookings(side, { status: statusFilter, page }),
    // Exactly the inputs the request depends on.
    [side, statusFilter, page],
  );
  // Shared fetch-state hook; `status` renamed to avoid clashing with the filter.
  const { status: loadState, data, error, reload } = useResource(load);
  // Rows changed by an action since the last fetch, by id — avoids a full
  // reload (and a collapsed panel) after every click.
  const [patched, setPatched] = useState<Record<string, BookingResponseFull>>({});

  /** Write some params; null deletes. Patches reset because the list refetches. */
  function update(next: Record<string, string | null>, replace = false) {
    // Copy: URLSearchParams is mutable and shared with the router.
    const copy = new URLSearchParams(params);
    // Apply each change.
    for (const [key, value] of Object.entries(next)) {
      // null means "remove", so defaults stay out of the URL.
      if (value === null) copy.delete(key);
      // Anything else is set verbatim.
      else copy.set(key, value);
    }
    // Detail toggles use replace so Back doesn't step through every expand.
    setParams(copy, { replace });
  }

  /** Load a different list (tab, filter or page) with nothing expanded. */
  function refilter(next: Record<string, string | null>) {
    // A fresh list makes old patches stale.
    setPatched({});
    // Defaults first so the caller can still set `page` (the pager does).
    update({ page: null, booking: null, ...next });
  }

  // Merge action results over the fetched page.
  const rows = loadState === "ready" && data ? data.content.map((b) => patched[b.id] ?? b) : [];
  // A deep-linked booking that isn't on this page still gets shown, on top.
  const selectedOffPage = selected !== null && loadState === "ready" && !rows.some((b) => b.id === selected);
  // Records an action's result so the row's pill and stripe update in place.
  const patch = (updated: BookingResponseFull) => setPatched((prev) => ({ ...prev, [updated.id]: updated }));

  return (
    // No aside: the list wants the full width for its detail panels.
    <AppShell>
      <main className="ss-main">
        {/* Title row; the label says what the two tabs mean. */}
        <header className="ss-head">
          <h1 className="ss-title">Sessions</h1>
          <p className="ui-label">Everything you've booked and everything booked with you</p>
        </header>

        {/* Controls: which side of the table, and which status. */}
        <div className="ss-controls">
          {/* Segmented control: two native toggle buttons, no ARIA tab plumbing. */}
          <div className="ss-seg" role="group" aria-label="Which sessions">
            {/* Bookings I made as the requester. */}
            <button
              type="button"
              className="ss-seg__btn"
              aria-pressed={side === "requester"}
              onClick={() => refilter({ side: null })}
            >
              Sessions I booked
            </button>
            {/* Bookings others made with me as the provider. */}
            <button
              type="button"
              className="ss-seg__btn"
              aria-pressed={side === "provider"}
              onClick={() => refilter({ side: "provider" })}
            >
              Sessions I host
            </button>
          </div>

          {/* Native select: keyboard + screen reader support for free. */}
          <label className="ss-filter">
            {/* Visible label for the select. */}
            <span className="ui-field__label">Status</span>
            <select
              className="ui-field__input"
              value={statusFilter ?? ""}
              onChange={(e) => refilter({ status: e.target.value || null })}
            >
              {/* "" = no `status` param = every status. */}
              <option value="">All statuses</option>
              {/* One option per enum value, human-labelled. */}
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_VIEW[s].label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* Deep link to a booking not on this page: show it before the list. */}
        {selectedOffPage && selected ? (
          <section className="ss-selected" aria-label="Selected booking">
            {/* Lets the user dismiss the deep-linked panel. */}
            <button
              type="button"
              className="ui-btn ui-btn--ghost ui-btn--sm ss-selected__close"
              onClick={() => update({ booking: null }, true)}
            >
              Close
            </button>
            {/* standalone: no row above, so the detail carries its own summary.
                key: switching A to B must remount, or A's `latest` (and its
                action buttons) would survive under B's URL. */}
            <BookingDetail key={selected} id={selected} viewerId={viewerId} standalone onChange={patch} />
          </section>
        ) : null}

        {/* Loading: placeholder rows hold the layout steady. */}
        {loadState === "loading" ? (
          <div className="ss-skeleton">
            {/* Announced once; the boxes themselves are decorative. */}
            <span className="ui-visually-hidden" role="status">
              Loading sessions
            </span>
            {/* Three rows approximate a typical first page. */}
            <div className="ss-skeleton__row" aria-hidden="true" />
            <div className="ss-skeleton__row" aria-hidden="true" />
            <div className="ss-skeleton__row" aria-hidden="true" />
          </div>
        ) : null}

        {/* Failed: say what broke and offer a retry. */}
        {loadState === "failed" ? (
          <div className="ss-empty" role="alert">
            <p className="ss-empty__title">Couldn't load your sessions</p>
            {/* NetworkError vs ApiError message tells offline from server error. */}
            <p className="ss-muted">{error instanceof Error ? error.message : "Something went wrong."}</p>
            {/* One-click retry for transient failures. */}
            <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={reload}>
              Try again
            </button>
          </div>
        ) : null}

        {/* Empty: the next step depends on which side the user is looking at. */}
        {loadState === "ready" && rows.length === 0 ? (
          <div className="ss-empty">
            {/* A filtered empty list is a different situation from no bookings at all. */}
            {statusFilter ? (
              <p className="ss-empty__title">No {STATUS_VIEW[statusFilter].label.toLowerCase()} sessions</p>
            ) : side === "requester" ? (
              <>
                <p className="ss-empty__title">You haven't booked anyone yet</p>
                {/* Discover is where people with open time are found. */}
                <Link className="ui-btn ui-btn--ghost ui-btn--sm" to="/search">
                  Find someone to learn from
                </Link>
              </>
            ) : (
              <>
                <p className="ss-empty__title">Nobody has booked you yet</p>
                {/* Peer 4's offerings page is where bookable time gets published. */}
                <Link className="ui-btn ui-btn--ghost ui-btn--sm" to="/offerings">
                  Publish availability
                </Link>
              </>
            )}
          </div>
        ) : null}

        {/* The list itself: newest scheduled first, as the server sorts it. */}
        {rows.length > 0 ? (
          <ul className="ss-list">
            {rows.map((booking) => {
              // Name shown in the row: the other side from this tab's point of view.
              const other = counterpartOf(booking, side);
              // Whether this row's detail panel is open.
              const open = selected === booking.id;
              return (
                <li key={booking.id} className="ss-row">
                  {/* Summary block; the toggle sits beside it where there's room. */}
                  <SlotBlock
                    time={formatTime(booking.scheduledStartAt)}
                    duration={`${booking.durationMinutes} min`}
                    title={booking.title}
                    meta={`With ${other.fullName} · ${formatDay(booking.scheduledStartAt)} · ${formatPrice(booking.priceAmount, booking.currency)}`}
                    variant={slotVariantOf(booking.status)}
                    badge={<span className={pillClass(booking.status)}>{STATUS_VIEW[booking.status].label}</span>}
                    trailing={
                      <button
                        type="button"
                        className="ui-btn ui-btn--ghost ui-btn--sm"
                        // Disclosure semantics for the inline panel.
                        aria-expanded={open}
                        aria-controls={`ss-detail-${booking.id}`}
                        // "Details" ×20 is ambiguous; name the booking.
                        aria-label={`${open ? "Hide" : "Show"} details for ${booking.title} with ${other.fullName}`}
                        onClick={() => update({ booking: open ? null : booking.id }, true)}
                      >
                        {open ? "Hide" : "Details"}
                      </button>
                    }
                  />
                  {/* Inline panel under its row: no side panel to lay out on mobile. */}
                  {open ? <BookingDetail id={booking.id} viewerId={viewerId} standalone={false} onChange={patch} /> : null}
                </li>
              );
            })}
          </ul>
        ) : null}

        {/* Paging only when there's more than one page. */}
        {loadState === "ready" && data && data.totalPages > 1 ? (
          <nav className="ss-pager" aria-label="Sessions pages">
            {/* Page 0 holds the latest-scheduled sessions. */}
            <button
              type="button"
              className="ui-btn ui-btn--ghost ui-btn--sm"
              disabled={page === 0}
              onClick={() => refilter({ page: page > 1 ? String(page - 1) : null })}
            >
              Previous
            </button>
            {/* 1-based for humans; the URL stays 0-based like Spring. */}
            <span className="ui-label ui-num">
              Page {page + 1} of {data.totalPages}
            </span>
            {/* hasNext comes from the server envelope, not our arithmetic. */}
            <button
              type="button"
              className="ui-btn ui-btn--ghost ui-btn--sm"
              disabled={!data.hasNext}
              onClick={() => refilter({ page: String(page + 1) })}
            >
              Next
            </button>
          </nav>
        ) : null}
      </main>
    </AppShell>
  );
}

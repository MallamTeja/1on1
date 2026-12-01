// Ported from 1on1_sb components/BookingModal.tsx. 1on1 changes: the requester
// picks up to 3 server-generated slots (GET /api/offerings/:id/slots) instead of
// typing free dates, prices use Intl, and paid offerings show the mock-payment line.
// useEffect/useRef: focus moves into the dialog on open and Escape closes it.
// 1on1: useCallback memoises the slots loader for useResource.
import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "../lib/auth";
// 1on1: booking calls + types live in sessionsApi (lib/api.ts is auth-only).
import { fetchOfferingSlots, requestBooking, type BookingResponse, type OfferingResponse } from "../lib/sessionsApi";
// 1on1: the repo's loading/ready/failed hook, so the slot list gets a retry for free.
import { useResource } from "../lib/useResource";
// 1on1: one currency formatter for the whole booking flow (no hardcoded rupee sign).
import { formatPrice } from "../features/sessions/bookingView";
import { IconCalendar, IconCheck, IconClose } from "./Icons";
import "./bookingModal.css";

// 1on1: the server accepts up to 5 ranked slots; the PRD UI asks for at most 3.
const MAX_PICKS = 3;

/** 1on1: a slot label in the VIEWER's zone, which is toLocaleString's default. */
function slotLabel(iso: string): string {
  // undefined locale + no timeZone option = the browser's own conventions and zone.
  return new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type Props = {
  isOpen: boolean;
  offering: OfferingResponse | null;
  providerName: string;
  onClose: () => void;
  onSuccess?: (booking: BookingResponse) => void;
};

export function BookingModal({
  isOpen,
  offering,
  providerName,
  onClose,
  onSuccess,
}: Props) {
  const { user } = useAuth();
  // 1on1: picked slot start times in rank order; index 0 is priority 1.
  const [picks, setPicks] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [inFlight, setInFlight] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdBooking, setCreatedBooking] = useState<BookingResponse | null>(
    null,
  );
  // The dialog box (tabIndex -1), focused on open so keyboard and screen-reader
  // users start inside the dialog instead of on the page behind it.
  const dialogRef = useRef<HTMLDivElement>(null);
  // Whether the dialog is on screen; both effects below key off it.
  const visible = isOpen && offering !== null;
  // 1on1: primitive dep, so a parent re-render with the same offering doesn't refetch.
  const offeringId = visible ? offering.id : null;
  // 1on1: closed = no request; reopening makes a new loader, so times are fresh.
  const loadSlots = useCallback(
    () => (offeringId ? fetchOfferingSlots(offeringId) : Promise.resolve({ slots: [] })),
    [offeringId],
  );
  // 1on1: the server's default range is the next 14 days, matching the empty-state copy.
  const slotsState = useResource(loadSlots);

  // Focus in on open, and back to whatever opened it (the Book button) on close.
  useEffect(() => {
    // Nothing rendered, nothing to focus.
    if (!visible) return;
    // Captured before we move focus, so we know where to return it.
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // First stop inside the dialog; Tab then reaches the close button and the form.
    dialogRef.current?.focus();
    // Cleanup runs when visible flips to false, which is the close.
    return () => opener?.focus();
  }, [visible]);

  // The form-to-success swap unmounts the focused Send button, dropping focus to
  // <body> (behind the overlay). Re-anchor it on the dialog so Tab starts inside.
  useEffect(() => {
    // Only after a booking was created; the open effect covers the first focus.
    if (createdBooking) dialogRef.current?.focus();
  }, [createdBooking]);

  // Escape closes, as every dialog in the app does (W-rules / R-32). No deps on
  // purpose: re-binding each render keeps the latest handleResetAndClose, and it's cheap.
  useEffect(() => {
    // No listener while closed, so Escape keeps its meaning on the page.
    if (!visible) return;
    /** Closes on Escape; other keys belong to the form. */
    function handleKey(event: KeyboardEvent) {
      // Not mid-request (Cancel and X are disabled then too), and not while an
      // IME is composing, where Escape only cancels the composition.
      if (event.key !== "Escape" || inFlight || event.isComposing) return;
      // Same reset path as the close button, so a reopened dialog starts clean.
      handleResetAndClose();
    }
    // Document-level: works wherever focus sits inside the dialog.
    document.addEventListener("keydown", handleKey);
    // Unbound on close/unmount and before each re-bind.
    return () => document.removeEventListener("keydown", handleKey);
  });

  if (!isOpen || !offering) return null;

  /** 1on1: a click picks (appended = next rank) or unpicks; later ranks move up. */
  function togglePick(startAt: string) {
    // Functional update: two fast clicks must not read the same stale list.
    setPicks((prev) =>
      // Already picked: remove it, which re-ranks the rest without gaps.
      prev.includes(startAt)
        ? prev.filter((p) => p !== startAt)
        : // Room left: append as the next choice; full: ignore (the button is disabled anyway).
          prev.length < MAX_PICKS
          ? [...prev, startAt]
          : prev,
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!offering) return;

    if (!user) {
      setError("Please log in to request a session.");
      return;
    }
    // 1on1: the server needs exactly one priority-1 slot; say so before sending.
    if (picks.length === 0) {
      // Plain wording: what to do, not what went wrong.
      setError("Pick at least one time.");
      return;
    }

    setInFlight(true);
    setError(null);

    try {
      // 1on1: the server's own ISO strings go back verbatim; rank = pick order.
      const preferredSlots = picks.map((startAt, idx) => ({ startAt, priority: idx + 1 }));

      const res = await requestBooking(offering.id, {
        preferredSlots,
        requesterNote: note.trim() || undefined,
      });

      setCreatedBooking(res);
      if (onSuccess) {
        onSuccess(res);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to submit booking request",
      );
    } finally {
      setInFlight(false);
    }
  }

  function handleResetAndClose() {
    setCreatedBooking(null);
    // 1on1: a reopened dialog starts with nothing picked.
    setPicks([]);
    setNote("");
    setError(null);
    onClose();
  }

  return (
    <div
      className="bm-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bm-title"
    >
      {/* tabIndex -1: focusable from code (the open effect), but not a Tab stop. */}
      <div className="bm-dialog" ref={dialogRef} tabIndex={-1}>
        <header className="bm-head">
          <div>
            <h2 id="bm-title" className="bm-title">
              {createdBooking ? "Booking Requested" : "Request a Session"}
            </h2>
            <p className="ui-label" style={{ marginTop: 2 }}>
              With {providerName}
            </p>
          </div>
          <button
            type="button"
            className="bm-close-btn"
            onClick={handleResetAndClose}
            // Closing mid-request would let the late response reopen a stale "Booking Requested".
            disabled={inFlight}
            aria-label="Close dialog"
          >
            <IconClose size={18} />
          </button>
        </header>

        {createdBooking ? (
          <div className="bm-body bm-success">
            <div className="bm-success-badge">
              <IconCheck size={28} />
            </div>
            <h3 className="bm-success-title">Request Sent to {providerName}!</h3>
            <p className="bm-success-desc">
              We've notified {providerName} of your requested slot for{" "}
              <strong>{offering.title}</strong>. You'll receive a confirmation
              notification once accepted.
            </p>

            <div className="bm-summary-card">
              <div className="bm-summary-row">
                <span className="ui-label">Session</span>
                <span>{offering.title}</span>
              </div>
              <div className="bm-summary-row">
                <span className="ui-label">Duration</span>
                <span>{offering.durationMinutes} minutes</span>
              </div>
              <div className="bm-summary-row">
                <span className="ui-label">Amount</span>
                <span className="ui-num">
                  {/* 1on1: Intl formatting in the offering's own currency. */}
                  {formatPrice(offering.priceAmount, offering.currency)}
                </span>
              </div>
              <div className="bm-summary-row">
                <span className="ui-label">Requested Time</span>
                <span className="ui-num">
                  {new Date(
                    createdBooking.scheduledStartAt,
                  ).toLocaleDateString(undefined, {
                    weekday: "short",
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </span>
              </div>
            </div>

            <footer className="bm-foot" style={{ width: "100%", justifyContent: "center" }}>
              <button
                type="button"
                className="ui-btn ui-btn--sm"
                onClick={handleResetAndClose}
              >
                Done
              </button>
            </footer>
          </div>
        ) : (
          <form onSubmit={handleSubmit}>
            <div className="bm-body">
              {/* Offering Recap */}
              <div className="bm-offering-banner">
                <div className="bm-offering-top">
                  <span
                    className={`ui-pill ${
                      offering.isFree ? "ui-pill--free" : "ui-pill--paid"
                    }`}
                  >
                    {/* 1on1: Intl formatting in the offering's own currency. */}
                    {formatPrice(offering.priceAmount, offering.currency)}
                  </span>
                  <span className="ui-label">
                    ⏱ {offering.durationMinutes} min ·{" "}
                    {offering.format === "ONE_ON_ONE" ? "1-on-1" : "Group"}
                  </span>
                </div>
                <p className="bm-offering-title">{offering.title}</p>
                {offering.description ? (
                  <p className="bm-offering-desc">{offering.description}</p>
                ) : null}
              </div>

              {/* 1on1: mock payment, so it is explicit that nothing is charged. */}
              {offering.isFree ? null : (
                <p className="ui-field__hint" data-testid="booking-mock-payment">
                  {formatPrice(offering.priceAmount, offering.currency)} · Mock payment — no card is charged
                </p>
              )}

              {/* 1on1: server-generated open times; pick up to 3 in rank order. */}
              <div className="ui-field">
                <div className="ui-field__top">
                  {/* A group label, not a <label>: it names many buttons, not one input. */}
                  <span className="ui-field__label" id="bm-slots-label">
                    Preferred times ({picks.length}/{MAX_PICKS}), first pick is your top choice
                  </span>
                </div>

                {/* Loading: a quiet status line; the list is usually fast. */}
                {slotsState.status === "loading" ? (
                  <p className="ui-field__hint" role="status">
                    Loading open times…
                  </p>
                ) : null}

                {/* Failed: the server's message plus a retry. */}
                {slotsState.status === "failed" ? (
                  <div className="ui-field__error" role="alert">
                    <span>
                      Couldn't load open times. {slotsState.error instanceof Error ? slotsState.error.message : ""}
                    </span>
                    {/* Transient failures deserve one click to retry. */}
                    <button type="button" className="bm-add-slot-btn" onClick={slotsState.reload}>
                      Try again
                    </button>
                  </div>
                ) : null}

                {/* Empty: the provider has no open time in the server's default window. */}
                {slotsState.status === "ready" && slotsState.data?.slots.length === 0 ? (
                  <p className="ui-field__hint" data-testid="booking-slots-empty">
                    No open times in the next 2 weeks
                  </p>
                ) : null}

                {/* One toggle button per slot; aria-pressed carries the picked state. */}
                {slotsState.status === "ready" && slotsState.data && slotsState.data.slots.length > 0 ? (
                  <div className="bm-slot-grid" role="group" aria-labelledby="bm-slots-label">
                    {slotsState.data.slots.map((slot) => {
                      // 0-based rank, or -1 when not picked.
                      const rank = picks.indexOf(slot.startAt);
                      return (
                        <button
                          key={slot.startAt}
                          type="button"
                          className="bm-slot-btn ui-num"
                          // Toggle-button semantics: screen readers announce picked/unpicked.
                          aria-pressed={rank >= 0}
                          // Full: only already-picked slots stay clickable (to unpick).
                          disabled={rank < 0 && picks.length >= MAX_PICKS}
                          onClick={() => togglePick(slot.startAt)}
                          // Smoke hook: every slot shares it; the n-th match is the n-th slot.
                          data-testid="booking-slot"
                        >
                          {/* Rank badge first so the choice order reads left to right. */}
                          {rank >= 0 ? <span className="bm-slot-rank">#{rank + 1}</span> : null}
                          {slotLabel(slot.startAt)}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>

              {/* Requester Note */}
              <div className="ui-field">
                <label className="ui-field__label" htmlFor="bm-note">
                  Message / Goal for this session (optional)
                </label>
                <textarea
                  id="bm-note"
                  className="ui-field__input bm-textarea"
                  rows={3}
                  placeholder="e.g. I'd love feedback on our distributed caching strategy and database partitioning model."
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  maxLength={5000}
                />
              </div>

              {error ? (
                // role=alert: a failed request is announced, not left for the user to find.
                <div className="ui-field__error" role="alert">
                  <span>{error}</span>
                </div>
              ) : null}
            </div>

            <footer className="bm-foot">
              <button
                type="button"
                className="ui-btn ui-btn--ghost ui-btn--sm"
                onClick={handleResetAndClose}
                disabled={inFlight}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="ui-btn ui-btn--sm"
                // 1on1: nothing to send until at least one time is picked.
                disabled={inFlight || picks.length === 0}
                // 1on1: smoke hook for the request submit.
                data-testid="booking-submit"
              >
                <IconCalendar size={16} />
                <span>{inFlight ? "Sending Request…" : "Send Request"}</span>
              </button>
            </footer>
          </form>
        )}
      </div>
    </div>
  );
}

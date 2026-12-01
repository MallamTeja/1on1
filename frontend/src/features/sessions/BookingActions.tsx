// Ported from 1on1_sb features/sessions/BookingActions.tsx; 1on1 adds "cancel"
// (confirm step + optional reason) and data-testids for the headless smoke.
// Local UI state: which action is in flight, which inline form is open.
// useCallback memoises the slot loader so useResource fetches once per form open.
import { useCallback, useState } from "react";
// Wave 7: a proposal must be a bookable slot, so the picker reads the same feed
// the booking modal uses instead of a free datetime input.
import { fetchOfferingSlots } from "../../lib/sessionsApi";
// The repo's fetch-state hook: loading / ready / failed + reload.
import { useResource } from "../../lib/useResource";
// The one wrapper that POSTs every state-machine transition.
import { transitionBooking } from "./api";
// Server-rule mirror + formatters shared with the pages.
import { actionsFor, counterpartOf, formatDay, formatTime, sideOf } from "./bookingView";
// Per-action body typing keeps `run` honest about what each endpoint takes.
import type { BookingAction, BookingActionBody, BookingResponseFull } from "./types";
// Page/feature styles — imported here too because the Dashboard renders this.
import "./sessions.css";

/** Button text per action; verbs say what happens to the booking. */
const LABEL: Record<BookingAction, string> = {
  // Keeps the requester's first choice unless a slot is picked.
  accept: "Accept",
  // "Decline" is softer than "Reject" for something a person asked for.
  reject: "Decline",
  // Opens the inline date-time form; nothing is sent on this click.
  reschedule: "Propose new time",
  // Moves RESCHEDULED back to ACCEPTED at the proposed time.
  "confirm-reschedule": "Accept new time",
  // Counterparty wording; the proposer sees "Withdraw proposal" (see labelOf).
  "reject-reschedule": "Decline new time",
  // Provider-only: flips the booking to IN_PROGRESS.
  start: "Start session",
  // Terminal, so it asks first (see `confirmFirst`).
  complete: "Mark complete",
  // Terminal and accusatory, so it asks first.
  "no-show": "Report no-show",
  // 1on1: opens a confirm step; the server computes any refund.
  cancel: "Cancel booking",
};

/** Button text for this viewer: one endpoint reads as "withdraw" to its proposer. */
function labelOf(action: BookingAction, booking: BookingResponseFull, viewerId: string): string {
  // Same POST either way; only the proposer's intent differs (taking back their own ask).
  if (action === "reject-reschedule" && booking.proposedBy === viewerId) return "Withdraw proposal";
  // Everyone else gets the fixed table.
  return LABEL[action];
}

/** Actions that close or undo something get the quieter ghost style. */
const GHOST = new Set<BookingAction>(["reject", "no-show", "complete", "cancel", "reject-reschedule"]);

/**
 * Wave 7: the new-time picker. Mounted only while the reschedule form is open,
 * so the slots request fires on demand, not once per booking on the page.
 * Values are server ISO instants, sent back verbatim: the server 409s any
 * time that is not one of its own slots, so we never rebuild the string.
 */
function RescheduleSlotPicker({
  booking,
  value,
  onPick,
  disabled,
}: {
  // Source of the offering id and the agreed time to leave out.
  booking: BookingResponseFull;
  // Selected slot's startAt ISO; "" = nothing chosen yet.
  value: string;
  // Lifts the choice to the form that sends it.
  onPick: (startAt: string) => void;
  // Locked while a request is in flight.
  disabled: boolean;
}) {
  // Keyed on the offering, so another booking's picker refetches.
  const load = useCallback(() => fetchOfferingSlots(booking.offeringId), [booking.offeringId]);
  // Same fetch-state contract as the pages.
  const { status, data, reload } = useResource(load);
  // Stable id ties the visible label to the select.
  const fieldId = `ss-newstart-${booking.id}`;

  // Loading: one quiet line in place of the field.
  if (status === "loading") {
    // role=status announces it without moving focus.
    return (
      <p className="ui-field__hint" role="status">
        Loading open times…
      </p>
    );
  }
  // Failure: say so and offer a retry instead of an empty select.
  if (status === "failed") {
    // role=alert so the failure is announced.
    return (
      <div className="ss-actions__row" role="alert">
        {/* The cause is usually transient (network), so retry is the useful move. */}
        <p className="ss-error">Couldn't load open times.</p>
        {/* One click to try again. */}
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={reload}>
          Try again
        </button>
      </div>
    );
  }
  // The agreed time is not a "new" time, so it never appears as an option.
  const slots = (data?.slots ?? []).filter((slot) => slot.startAt !== booking.scheduledStartAt);
  // Nothing bookable: explain rather than render an empty control.
  if (slots.length === 0) {
    // Plain hint: this is a fact about availability, not an error.
    return <p className="ui-field__hint">No open times in the next 14 days. Try again later or send them a message.</p>;
  }
  // Group by viewer-local day so a long list scans like a calendar.
  const days = new Map<string, typeof slots>();
  // Insertion order follows the server's chronological order.
  for (const slot of slots) {
    // formatDay renders in the viewer's own zone, so groups match their calendar.
    const day = formatDay(slot.startAt);
    // Append to that day's group, creating it on first sight.
    days.set(day, [...(days.get(day) ?? []), slot]);
  }

  return (
    <>
      {/* Visible label: the select alone wouldn't say what it chooses. */}
      <label className="ui-field__label" htmlFor={fieldId}>
        New time (your time zone)
      </label>
      <select
        id={fieldId}
        className="ui-field__input"
        // Native validation blocks submitting the placeholder.
        required
        value={value}
        onChange={(e) => onPick(e.target.value)}
        disabled={disabled}
        // Smoke hook for picking a proposal time.
        data-testid="booking-reschedule-slot"
      >
        {/* Empty value + required = the user must choose deliberately. */}
        <option value="" disabled>
          Choose a time
        </option>
        {/* One optgroup per day; options show just the clock range. */}
        {[...days].map(([day, group]) => (
          <optgroup key={day} label={day}>
            {group.map((slot) => (
              <option key={slot.startAt} value={slot.startAt}>
                {`${formatTime(slot.startAt)}–${formatTime(slot.endAt)}`}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </>
  );
}

/**
 * Every action the server would accept for this viewer, as buttons. Renders
 * nothing when there are none, so callers can drop it in unconditionally.
 */
export function BookingActions({
  booking,
  viewerId,
  onChange,
  compact = false,
}: {
  // The booking as last read; actions are derived from its status.
  booking: BookingResponseFull;
  // Signed-in user id — decides provider vs requester buttons.
  viewerId: string;
  // Receives the server's updated booking so the caller can re-render it.
  onChange: (updated: BookingResponseFull) => void;
  // Dashboard mode: no slot picker, the card is too narrow for it.
  compact?: boolean;
}) {
  // Which action is mid-request; disables every button so two can't race.
  const [busy, setBusy] = useState<BookingAction | null>(null);
  // Server's own wording on failure (409 illegal move, 403 wrong party, …).
  const [error, setError] = useState<string | null>(null);
  // Reject and reschedule need input first, so they open a small form.
  // 1on1: cancel joins them — its form is the confirm step.
  const [form, setForm] = useState<"reject" | "reschedule" | "cancel" | null>(null);
  // Optional decline reason; the server caps it at 2000 chars.
  const [reason, setReason] = useState("");
  // Server ISO startAt of the chosen slot; "" until one is picked.
  const [newStart, setNewStart] = useState("");
  // Preferred slot the provider picked; "" = keep the requester's first choice.
  const [chosenSlotId, setChosenSlotId] = useState("");

  // Derived every render, so a status change from `onChange` updates the buttons.
  const actions = actionsFor(booking, viewerId);
  // Nothing legal: render nothing rather than a row of disabled buttons.
  if (actions.length === 0) return null;
  // Non-null here: actionsFor returns [] for strangers, handled just above.
  const side = sideOf(booking, viewerId) ?? "requester";
  // Named in the no-show prompt and the group label.
  const other = counterpartOf(booking, side);
  // Slots ordered by the requester's ranking for the picker.
  const slots = [...booking.preferredSlots].sort((a, b) => a.priority - b.priority);
  // A picker only helps when there is more than one time to choose from.
  const showSlotPicker = !compact && actions.includes("accept") && slots.length > 1;

  /** Fire one transition; on success hand the fresh booking up and close forms. */
  async function run<A extends BookingAction>(action: A, body: BookingActionBody[A]) {
    // Lock the controls for the round trip.
    setBusy(action);
    // A retry shouldn't show the previous failure.
    setError(null);
    try {
      // The response is the authoritative new state — no refetch needed.
      const updated = await transitionBooking(booking.id, action, body);
      // The form's job is done once the server accepted it.
      setForm(null);
      // Parent swaps in the new booking (status, times, counts).
      onChange(updated);
    } catch (err) {
      // ApiError carries the server's message from post(); show it verbatim.
      setError(err instanceof Error ? err.message : "That didn't work. Try again.");
    } finally {
      // Unlock whether it worked or not.
      setBusy(null);
    }
  }

  /** Route a button press: some actions send now, some open a form, some ask first. */
  function press(action: BookingAction) {
    // Each branch matches one endpoint's needs.
    switch (action) {
      // Body only when the provider picked a non-default slot.
      case "accept":
        // Undefined keeps the first choice server-side (AcceptBookingRequest).
        return run("accept", chosenSlotId ? { chosenSlotId } : undefined);
      // Reason is optional, but the second step doubles as a confirmation.
      case "reject":
        // Toggle so a second click closes it again.
        return setForm(form === "reject" ? null : "reject");
      // Needs a time before anything can be sent.
      case "reschedule":
        // Toggle so a second click closes it again.
        return setForm(form === "reschedule" ? null : "reschedule");
      // No body on the controller method.
      case "confirm-reschedule":
        // Fire straight away; actionsFor already hides it from the proposer.
        return run("confirm-reschedule", undefined);
      // Wave 7: decline or withdraw. Not terminal (the agreed time stands), so no confirm step.
      case "reject-reschedule":
        // No body: the server just clears the proposal.
        return run("reject-reschedule", undefined);
      // No body: the provider comes from the token.
      case "start":
        // Fire straight away; it is not terminal.
        return run("start", undefined);
      // COMPLETED is terminal, so one native confirm guards a mis-tap.
      case "complete":
        // window.confirm: keyboard- and screen-reader-safe for free.
        if (window.confirm(`Mark "${booking.title}" as complete? This closes the booking.`)) {
          // Confirmed: no body needed.
          run("complete", undefined);
        }
        // Nothing else to do on cancel.
        return;
      // NO_SHOW is terminal and names a person, so confirm with their name.
      case "no-show":
        // The reporter blames the other side — the one they were waiting for.
        if (window.confirm(`Report that ${other.fullName} didn't show up? This closes the booking.`)) {
          // Map our side to the ActorRole of the absent party.
          run("no-show", { noShowParty: side === "provider" ? "REQUESTER" : "PROVIDER" });
        }
        // Nothing else to do on cancel.
        return;
      // 1on1: never fire on the first click — the form below is the confirm step.
      case "cancel":
        // Toggle so a second click closes it again.
        return setForm(form === "cancel" ? null : "cancel");
    }
  }

  return (
    // role=group + label: on a page with several bookings, "Accept" alone is ambiguous.
    <div className="ss-actions" role="group" aria-label={`Actions for ${booking.title} with ${other.fullName}`}>
      {/* Provider picks which ranked time to accept; default is the first choice. */}
      {showSlotPicker ? (
        <label className="ss-actions__pick">
          {/* Visible label: the select alone wouldn't say what it chooses. */}
          <span className="ui-field__label">Accept at</span>
          <select
            className="ui-field__input"
            value={chosenSlotId}
            onChange={(e) => setChosenSlotId(e.target.value)}
            disabled={busy !== null}
          >
            {/* "" keeps the body empty, which the server reads as first choice. */}
            <option value="">First choice</option>
            {/* Every ranked slot, labelled with its rank so intent stays visible. */}
            {slots.map((slot) => (
              <option key={slot.id} value={slot.id}>
                {`Choice ${slot.priority}: ${formatDay(slot.startAt)} · ${formatTime(slot.startAt)}`}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {/* One button per legal action, in the order actionsFor returns them. */}
      <div className="ss-actions__row">
        {actions.map((action) => (
          <button
            key={action}
            type="button"
            // Primary for moving forward, ghost for declining or ending (GHOST set).
            className={`ui-btn ui-btn--sm${GHOST.has(action) ? " ui-btn--ghost" : ""}`}
            // 1on1: stable hook for the headless smoke (e.g. booking-action-accept).
            data-testid={`booking-action-${action}`}
            onClick={() => press(action)}
            // One request at a time per booking.
            disabled={busy !== null}
            // Announces the inline form opening for the two form actions.
            // 1on1: cancel opens a form too.
            aria-expanded={action === "reject" || action === "reschedule" || action === "cancel" ? form === action : undefined}
          >
            {/* Progress text tells the user the click registered. */}
            {/* labelOf: the proposer sees "Withdraw proposal" for reject-reschedule. */}
            {busy === action ? "Working…" : labelOf(action, booking, viewerId)}
          </button>
        ))}
      </div>

      {/* Decline step: optional reason, explicit second click to send. */}
      {form === "reject" ? (
        <form
          className="ss-form"
          onSubmit={(e) => {
            // SPA: no page reload on submit.
            e.preventDefault();
            // Blank reason → no body, matching @RequestBody(required = false).
            run("reject", reason.trim() ? { reason: reason.trim() } : undefined);
          }}
        >
          {/* Visible label keeps the field's purpose clear without a placeholder. */}
          <label className="ui-field__label" htmlFor={`ss-reason-${booking.id}`}>
            Reason (optional, shared with {other.fullName})
          </label>
          <textarea
            id={`ss-reason-${booking.id}`}
            className="ui-field__input ss-form__text"
            rows={2}
            // Mirrors the server's @Size(max = 2_000).
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          {/* Send and back-out sit together so the choice is explicit. */}
          <div className="ss-actions__row">
            {/* The real decline — the first button only opened this form. */}
            <button type="submit" className="ui-btn ui-btn--sm" disabled={busy !== null}>
              {busy === "reject" ? "Declining…" : "Decline request"}
            </button>
            {/* Back out without sending anything. */}
            <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => setForm(null)}>
              Keep it
            </button>
          </div>
        </form>
      ) : null}

      {/* Reschedule step: one new start time; the server derives the end. */}
      {form === "reschedule" ? (
        <form
          className="ss-form"
          onSubmit={(e) => {
            // SPA: no page reload on submit.
            e.preventDefault();
            // Belt and braces: required on the select should already block this.
            if (!newStart) return;
            // Sent verbatim: it is the server's own slot string, which it matches exactly.
            run("reschedule", { newStartAt: newStart });
          }}
        >
          {/* Wave 7: only bookable slots, so a proposal can't 409 on a made-up time. */}
          <RescheduleSlotPicker booking={booking} value={newStart} onPick={setNewStart} disabled={busy !== null} />
          {/* Explains what happens next so "Send" isn't a leap of faith. */}
          <p className="ui-field__hint">
            {other.fullName} accepts or declines it. Until then the current time stands.
          </p>
          {/* Send and back-out sit together so the choice is explicit. */}
          <div className="ss-actions__row">
            {/* The real proposal — the first button only opened this form. */}
            {/* Disabled until a slot is chosen, so the click always means something. */}
            <button type="submit" className="ui-btn ui-btn--sm" disabled={busy !== null || !newStart}>
              {busy === "reschedule" ? "Sending…" : "Send proposal"}
            </button>
            {/* Back out without sending anything. */}
            <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => setForm(null)}>
              Never mind
            </button>
          </div>
        </form>
      ) : null}

      {/* 1on1: cancel confirm step — optional reason, explicit second click. */}
      {form === "cancel" ? (
        <form
          className="ss-form"
          onSubmit={(e) => {
            // SPA: no page reload on submit.
            e.preventDefault();
            // Blank reason → no body; the server treats it as optional.
            run("cancel", reason.trim() ? { reason: reason.trim() } : undefined);
          }}
        >
          {/* Reuses the decline reason state: only one form is open at a time. */}
          <label className="ui-field__label" htmlFor={`ss-cancel-${booking.id}`}>
            Reason (optional, shared with {other.fullName})
          </label>
          <textarea
            id={`ss-cancel-${booking.id}`}
            className="ui-field__input ss-form__text"
            rows={2}
            // Same cap as the decline reason.
            maxLength={2000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          {/* Sets expectations: the policy, not this button, decides the refund. */}
          <p className="ui-field__hint">
            {booking.payment ? "Any refund follows the cancellation policy and shows here after you confirm." : "This closes the booking for both of you."}
          </p>
          {/* Send and back-out sit together so the choice is explicit. */}
          <div className="ss-actions__row">
            {/* The real cancel — the first button only opened this form. */}
            <button type="submit" className="ui-btn ui-btn--sm" disabled={busy !== null} data-testid="booking-cancel-confirm">
              {busy === "cancel" ? "Cancelling…" : "Confirm cancel"}
            </button>
            {/* Back out without sending anything. */}
            <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={() => setForm(null)}>
              Keep booking
            </button>
          </div>
        </form>
      ) : null}

      {/* role=alert so a failed action is announced, not just painted. */}
      {error ? (
        <p className="ss-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

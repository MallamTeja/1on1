/**
 * /offerings — the provider's own catalogue: list, create, edit, and move
 * each offering through DRAFT → PUBLISHED ⇄ PAUSED → ARCHIVED.
 *
 * Every mutation answers the stored OfferingResponse, so the page swaps that
 * one row into local state instead of refetching the whole list.
 *
 * Ported from 1on1_sb features/offerings/OfferingsPage.tsx. 1on1 changes:
 * import paths, smoke data-testids, and the Availability section below the list.
 */
// useCallback memoises the loader (useResource's dependency); useState holds the local list, form and busy flags.
import {
  // The loader must be stable, or useResource would refetch on every render.
  useCallback,
  // Returns focus to the form's opener after it closes (needs the DOM to have settled).
  useEffect,
  // Remembers which button opened the form, without re-rendering when it changes.
  useRef,
  // Form fields, edit target and in-flight flags are all per-page UI state.
  useState,
  // Typed change events keep the shared `bind` handler free of `any`.
  type ChangeEvent,
  // Typed submit event for the form handler.
  type FormEvent,
  // Field wraps arbitrary inputs, so its children are a ReactNode.
  type ReactNode,
} from "react";
// A real route link for the signed-out fallback, so it keeps client-side navigation.
import { Link } from "react-router-dom";
// Shared chrome (nav rail, top bar), the same wrapper Dashboard uses.
import { AppShell } from "../../components/AppShell";
// ApiError carries the server's own wording; fetchUserOfferings is the existing list read, reused not re-wrapped.
// 1on1: lib/api.ts keeps ApiError; the list read moved to lib/sessionsApi.
import { ApiError } from "../../lib/api";
// 1on1: offering calls + types live in sessionsApi (lib/types.ts is auth-only).
import { fetchUserOfferings, type OfferingFormat, type OfferingResponse, type OfferingStatus } from "../../lib/sessionsApi";
// The signed-in user's id is the providerId the list endpoint needs.
import { useAuth } from "../../lib/auth";
// The project's loading/ready/failed loader, so this page's states match every other page.
import { useResource } from "../../lib/useResource";
// Feature-local endpoint wrappers (fan-out rules §2.1).
import { createOffering, transitionOffering, updateOffering, type OfferingTransition } from "./api";
// The request body type the form serialises into.
import type { CreateOfferingRequest } from "./types";
// Page-local styles, prefixed of- so they can't collide with other pages.
import "./offerings.css";
// 1on1: weekly rules + exceptions editor, kept in its own file to leave this one close to the donor.
import { AvailabilitySection } from "./AvailabilitySection";

// Mirrors the server's state machine, so a button only appears when the transition is legal and never invites a 409.
const TRANSITIONS: Record<OfferingStatus, OfferingTransition[]> = {
  // A draft can go live, or be shelved without ever going live.
  DRAFT: ["publish", "archive"],
  // A live offering can be paused (temporarily hidden) or retired.
  PUBLISHED: ["pause", "archive"],
  // Publishing again is the way back from paused.
  PAUSED: ["publish", "archive"],
  // Terminal — the server has no transition out of ARCHIVED.
  ARCHIVED: [],
};

// Visible button text per endpoint; the verb matches the URL so support logs and UI agree.
const ACTION_LABEL: Record<OfferingTransition, string> = {
  // DRAFT/PAUSED → PUBLISHED.
  publish: "Publish",
  // PUBLISHED → PAUSED.
  pause: "Pause",
  // Any non-archived → ARCHIVED (irreversible, so it is confirmed first).
  archive: "Archive",
};

// Pill tone per status, reusing index.css tones: spruce = live (the good state), clay = on hold.
const PILL_TONE: Record<OfferingStatus, string> = {
  // Neutral: a draft is neither good nor pending, just unpublished.
  DRAFT: "",
  // Spruce is the brand's "confirmed / good" tone.
  PUBLISHED: " ui-pill--confirmed",
  // Clay is the system's "provisional / on hold" tone.
  PAUSED: " ui-pill--pending",
  // Neutral; the whole card is muted instead (see .of-card--archived).
  ARCHIVED: "",
};

// The Java Integer ceiling — the DTO fields are Integer, so anything above fails binding server-side.
const INT_MAX = 2_147_483_647;

// Form fields are held as strings because <input type="number"> reports strings, including "" mid-edit.
type FormState = {
  // Raw title; trimmed only on validate/send so typing a space doesn't jump the cursor.
  title: string;
  // Optional long text; "" means none.
  description: string;
  // The one non-string field — a select bound to the enum.
  format: OfferingFormat;
  // Whole minutes, 5..480.
  durationMinutes: string;
  // Decimal allowed (BigDecimal server-side); "0" means free.
  priceAmount: string;
  // ISO 4217 code, three letters.
  currency: string;
  // Ignored (forced to 1) while the format is ONE_ON_ONE.
  maxParticipants: string;
  // Optional long text; "" means none.
  requirements: string;
  // Whole minutes, 0 or more.
  minNoticeMinutes: string;
  // Whole minutes, 0 or more.
  bufferAfterMinutes: string;
};

// Every field except the select is a free-typed string, so these are the keys `bind` can wire.
type TextKey = Exclude<keyof FormState, "format">;

// One message per invalid field; absent key = valid.
type Errors = Partial<Record<TextKey, string>>;

// Seeds the form: the offering's current values when editing, the server's own defaults when creating.
function toForm(offering: OfferingResponse | null): FormState {
  // One object literal so a field can't be forgotten — TS errors if FormState gains a key.
  return {
    // Empty for a new offering; the validator insists on one.
    title: offering?.title ?? "",
    // Null description shows as an empty box rather than the text "null".
    description: offering?.description ?? "",
    // ONE_ON_ONE first: it's the product's core format.
    format: offering?.format ?? "ONE_ON_ONE",
    // 30 minutes is a sensible starting length; the server has no default for this required field.
    durationMinutes: String(offering?.durationMinutes ?? 30),
    // 0 = free, matching the server default for an omitted price.
    priceAmount: String(offering?.priceAmount ?? 0),
    // INR, matching the server default.
    currency: offering?.currency ?? "INR",
    // 1, matching the server default and the only legal value for ONE_ON_ONE.
    maxParticipants: String(offering?.maxParticipants ?? 1),
    // Null requirements shows as an empty box.
    requirements: offering?.requirements ?? "",
    // 60, matching the server default.
    minNoticeMinutes: String(offering?.minNoticeMinutes ?? 60),
    // 0, matching the server default.
    bufferAfterMinutes: String(offering?.bufferAfterMinutes ?? 0),
  };
}

// True for a whole number inside [min, max] — the DTO's Integer + @Min/@Max, checked before a round trip.
function isWhole(raw: string, min: number, max = INT_MAX): boolean {
  // Parse once; Number("") is 0, so emptiness is checked separately below.
  const value = Number(raw);
  // Non-empty, integral (rejects NaN and 1.5) and in range.
  return raw.trim() !== "" && Number.isInteger(value) && value >= min && value <= max;
}

// Mirrors the server's Bean Validation so the common mistakes never cost a round trip; the server stays the authority.
// Length limits (160 / 5000 / 3) are enforced natively by maxLength on each input, so they aren't re-checked here.
function validate(form: FormState): Errors {
  // Keys are inserted in on-screen order, so the first key is the first field to focus.
  const errors: Errors = {};
  // @NotBlank — whitespace-only would pass `required` but fail the server.
  if (!form.title.trim()) errors.title = "Give the offering a title.";
  // Only checked for GROUP; ONE_ON_ONE sends 1 regardless of what the field holds.
  if (form.format === "GROUP" && !isWhole(form.maxParticipants, 1))
    // @Min(1) on maxParticipants.
    errors.maxParticipants = "Allow at least one participant.";
  // @NotNull @Min(5) @Max(480) on durationMinutes.
  if (!isWhole(form.durationMinutes, 5, 480)) errors.durationMinutes = "Use whole minutes from 5 to 480.";
  // Parsed separately because price may be a decimal.
  const price = Number(form.priceAmount);
  // @DecimalMin("0"); empty is rejected rather than silently sent as 0.
  if (form.priceAmount.trim() === "" || !Number.isFinite(price) || price < 0)
    // Tells the user how to make it free instead of just "invalid".
    errors.priceAmount = "Enter 0 for free, or a positive amount.";
  // @Size(min = 3, max = 3); letters only, because a currency code is an ISO 4217 code.
  if (!/^[A-Za-z]{3}$/.test(form.currency.trim())) errors.currency = "Use a three-letter code such as INR.";
  // @Min(0) on minNoticeMinutes.
  if (!isWhole(form.minNoticeMinutes, 0)) errors.minNoticeMinutes = "Use whole minutes, 0 or more.";
  // @Min(0) on bufferAfterMinutes.
  if (!isWhole(form.bufferAfterMinutes, 0)) errors.bufferAfterMinutes = "Use whole minutes, 0 or more.";
  // Empty object = valid.
  return errors;
}

// Converts the validated strings into the wire body; only called after validate() passed.
function toRequest(form: FormState): CreateOfferingRequest {
  // Every field is sent explicitly, so server defaults never silently differ from what the form showed.
  return {
    // Trimmed so stray spaces don't become part of the stored title.
    title: form.title.trim(),
    // Blank → null on create, so the column stays NULL instead of "".
    description: form.description.trim() || null,
    // Straight from the select.
    format: form.format,
    // Validated as a whole number already.
    durationMinutes: Number(form.durationMinutes),
    // BigDecimal server-side; a JSON number binds to it directly.
    priceAmount: Number(form.priceAmount),
    // Upper-cased because ISO 4217 codes are, and "inr" would be stored as typed.
    currency: form.currency.trim().toUpperCase(),
    // The service 400s unless a ONE_ON_ONE offering has exactly 1.
    maxParticipants: form.format === "ONE_ON_ONE" ? 1 : Number(form.maxParticipants),
    // Blank → null on create, same reason as description.
    requirements: form.requirements.trim() || null,
    // Validated as a whole number already.
    minNoticeMinutes: Number(form.minNoticeMinutes),
    // Validated as a whole number already.
    bufferAfterMinutes: Number(form.bufferAfterMinutes),
  };
}

// One place turns a thrown error into user-facing text, so the form and the row actions say the same thing.
function messageOf(error: unknown): string {
  // ApiError carries the server's {message} (e.g. the 409 wrong-state reason); anything else means it never answered.
  return error instanceof ApiError
    // The server's own wording is the most specific explanation available.
    ? error.message
    // NetworkError or an unexpected throw — say what the user can do about it.
    : "We couldn't reach the server. Check your connection and try again.";
}

// Label + control + hint/error, laid out with the shared ui-field classes so it matches the auth forms.
function Field({
  // The FormState key; the control inside must use id `of-${id}` for the label to bind.
  id,
  // Visible label text — also the control's accessible name via htmlFor.
  label,
  // Validation message; replaces the hint while present.
  error,
  // Persistent guidance, shown when there's no error.
  hint,
  // Spans both grid columns — for long-text fields.
  wide,
  // The input, textarea or select itself.
  children,
}: {
  // Keys only, so a typo in an id is a compile error rather than an unlabelled control.
  id: keyof FormState;
  // Required: every control needs an accessible name.
  label: string;
  // Optional: most fields are valid most of the time.
  error?: string;
  // Optional: only fields with a non-obvious rule get one.
  hint?: string;
  // Optional: defaults to one column.
  wide?: boolean;
  // Whatever control this field wraps.
  children: ReactNode;
}) {
  // The control points aria-describedby here, so the hint or error is read along with its label.
  const messageId = `of-${id}-msg`;
  // A div, not a fieldset — each Field holds exactly one control.
  return (
    // ui-field gives the label/input/message stack; of-form__wide widens long-text fields.
    <div className={`ui-field${wide ? " of-form__wide" : ""}`}>
      {/* htmlFor binds the label to the control, giving it its accessible name. */}
      <label className="ui-field__label" htmlFor={`of-${id}`}>
        {/* Visible label text. */}
        {label}
      </label>
      {/* The control itself, supplied by the caller. */}
      {children}
      {/* Error wins over hint; no role="alert" here — submit moves focus to the first invalid field instead, so N errors don't shout at once. */}
      {error ? (
        // Brick stripe from index.css, the same voice as the auth forms' errors.
        <span className="ui-field__error" id={messageId}>
          {/* The validation message. */}
          {error}
        </span>
      ) : hint ? (
        // Quiet guidance, still linked via aria-describedby.
        <span className="ui-field__hint" id={messageId}>
          {/* The hint text. */}
          {hint}
        </span>
      ) : null}
    </div>
  );
}

// Create and edit share one form: same fields, same limits; only the endpoint and the button text differ.
function OfferingForm({
  // The offering being edited, or null to create a new one.
  initial,
  // Hands the server's stored row back to the page so it can swap it into the list.
  onSaved,
  // Closes the form without saving.
  onCancel,
}: {
  // Null = create mode.
  initial: OfferingResponse | null;
  // Receives the OfferingResponse from POST or PATCH.
  onSaved: (offering: OfferingResponse) => void;
  // No payload: cancelling changes nothing.
  onCancel: () => void;
}) {
  // Lazy initialiser: seed once per mount (the page re-keys the form per target, so each target gets a fresh mount).
  const [form, setForm] = useState<FormState>(() => toForm(initial));
  // Client-side validation results from the last submit attempt.
  const [errors, setErrors] = useState<Errors>({});
  // The server's rejection message, shown above the buttons.
  const [serverError, setServerError] = useState<string | null>(null);
  // Disables the buttons so a double click can't create two drafts.
  const [submitting, setSubmitting] = useState(false);
  // Read in several places: the forced value, the disabled state and the hint.
  const oneOnOne = form.format === "ONE_ON_ONE";

  // Wires a text/number control to its FormState key, so ten controls don't repeat the same six props.
  function bind(key: TextKey) {
    // Spread onto <input>/<textarea>; callers add type and limits.
    return {
      // Matches the label's htmlFor in Field.
      id: `of-${key}`,
      // A name keeps browser autofill heuristics sane.
      name: key,
      // Controlled, so validation and the ONE_ON_ONE override see the real value.
      value: form[key],
      // Functional update so a fast typist's keystrokes can't overwrite each other.
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        // Copy-on-write; only this key changes.
        setForm((current) => ({ ...current, [key]: event.target.value })),
      // The shared invalid style (brick border) when this field failed validation.
      className: `ui-field__input${errors[key] ? " ui-field__input--invalid" : ""}`,
      // Announces the invalid state to assistive tech; omitted (not "false") when valid.
      "aria-invalid": errors[key] ? true : undefined,
      // Links the hint or error that Field renders under the same id scheme.
      "aria-describedby": `of-${key}-msg`,
    };
  }

  // Validates, then creates or patches; the page closes the form on success.
  async function submit(event: FormEvent<HTMLFormElement>) {
    // The SPA handles the submit; a native one would reload the page.
    event.preventDefault();
    // Check everything at once so the user sees every problem, not one per click.
    const found = validate(form);
    // Show (or clear) the field messages from this attempt.
    setErrors(found);
    // Insertion order = screen order, so this is the topmost invalid field.
    const first = Object.keys(found)[0];
    // Invalid: put focus on the first problem so keyboard and screen-reader users land on it.
    if (first) {
      // Its aria-describedby makes the error message read out with the label.
      document.getElementById(`of-${first}`)?.focus();
      // Nothing is sent until the form is valid.
      return;
    }
    // Lock the buttons for the round trip.
    setSubmitting(true);
    // A retry shouldn't keep showing the previous attempt's error.
    setServerError(null);
    // Built once; both branches send the same fields.
    const body = toRequest(form);
    // ApiError/NetworkError are caught so the form can show them instead of crashing the page.
    try {
      // On success the parent unmounts this form, so there's no "submitting = false" on this path.
      onSaved(
        // Edit mode → PATCH; create mode → POST.
        initial
          // PATCH treats null as "leave unchanged", so a cleared box must go as "" or it could never be emptied.
          ? await updateOffering(initial.id, {
              // Same fields as create.
              ...body,
              // "" clears the stored description.
              description: body.description ?? "",
              // "" clears the stored requirements.
              requirements: body.requirements ?? "",
            })
          // New offerings come back as DRAFT.
          : await createOffering(body),
      );
    } catch (error) {
      // Show the server's reason (or the offline message) where the user is looking.
      setServerError(messageOf(error));
      // Unlock so they can fix and resubmit.
      setSubmitting(false);
    }
  }

  // noValidate: our messages replace the browser's bubbles so every error looks the same.
  return (
    // aria-labelledby names the form region after its heading for screen-reader landmarks.
    <form className="of-form" onSubmit={(event) => void submit(event)} noValidate aria-labelledby="of-form-title">
      {/* The heading says which mode the form is in, so editing never looks like creating. */}
      <h2 className="of-form__title" id="of-form-title">
        {/* Curly quotes around the title make it read as a name, not a sentence. */}
        {initial ? `Edit “${initial.title}”` : "New offering"}
      </h2>

      {/* Two-column grid on wide screens, one column on phones (see offerings.css). */}
      <div className="of-form__grid">
        {/* Title is the one required text field. */}
        <Field id="title" label="Title" error={errors.title} wide>
          {/* Single-line input: a title is a name, not a paragraph. */}
          <input
            // Shared id/value/onChange/aria wiring.
            {...bind("title")}
            // Plain single-line text.
            type="text"
            // @Size(max = 160) enforced at the keyboard, so it can't be exceeded.
            maxLength={160}
            // Opening the form is an explicit request to type; landing focus here also scrolls the form into view.
            autoFocus
            // A session title has nothing to autofill from.
            autoComplete="off"
          />
        </Field>

        {/* Optional pitch shown on the provider's profile. */}
        <Field id="description" label="Description" error={errors.description} hint="What the session covers. Optional." wide>
          {/* Textarea because a description runs to several sentences. */}
          <textarea
            // Shared wiring; the onChange type accepts textarea events too.
            {...bind("description")}
            // Room for a short paragraph before it scrolls.
            rows={4}
            // @Size(max = 5000) enforced at the keyboard.
            maxLength={5000}
          />
        </Field>

        {/* A select (not radios) because there are two options and it keeps the grid aligned. */}
        <Field id="format" label="Format">
          {/* Native select: keyboard and screen-reader support with no extra code. */}
          <select
            // Matches the label's htmlFor.
            id="of-format"
            // Consistent with the other controls.
            name="format"
            // Same input styling as the text fields.
            className="ui-field__input"
            // Controlled by the enum value.
            value={form.format}
            // The option values are exactly the enum, so the cast is safe.
            onChange={(event) => setForm((current) => ({ ...current, format: event.target.value as OfferingFormat }))}
          >
            {/* Value is the enum the server expects; text is human. */}
            <option value="ONE_ON_ONE">One-on-one</option>
            {/* Unlocks the participants field. */}
            <option value="GROUP">Group</option>
          </select>
        </Field>

        {/* Capacity: forced to 1 and locked for ONE_ON_ONE, because the server rejects anything else. */}
        <Field
          // Matches FormState key.
          id="maxParticipants"
          // Visible name.
          label="Max participants"
          // Only GROUP can produce an error here.
          error={errors.maxParticipants}
          // The disabled state needs a reason, or it reads as a bug.
          hint={oneOnOne ? "One-on-one sessions always have exactly one participant. Switch to Group to raise this." : undefined}
        >
          {/* Number input: capacity is a count of people. */}
          <input
            // Shared wiring.
            {...bind("maxParticipants")}
            // Spinner + numeric keypad on phones.
            type="number"
            // @Min(1).
            min={1}
            // Whole people only.
            step={1}
            // Overrides bind's value: show the 1 that will actually be sent.
            value={oneOnOne ? "1" : form.maxParticipants}
            // Locked rather than hidden, so the rule stays visible.
            disabled={oneOnOne}
          />
        </Field>

        {/* Session length in whole minutes. */}
        <Field id="durationMinutes" label="Duration (minutes)" error={errors.durationMinutes} hint="5 to 480 minutes.">
          {/* Number input with the server's bounds, so the spinner can't step outside them. */}
          <input
            // Shared wiring.
            {...bind("durationMinutes")}
            // Numeric keypad and spinner.
            type="number"
            // @Min(5).
            min={5}
            // @Max(480) — eight hours.
            max={480}
            // Whole minutes; the DTO field is an Integer.
            step={1}
          />
        </Field>

        {/* Price; 0 makes the offering free (the server derives isFree from it). */}
        <Field id="priceAmount" label="Price" error={errors.priceAmount} hint="0 makes it free.">
          {/* Number input that accepts decimals, since prices can have paise/cents. */}
          <input
            // Shared wiring.
            {...bind("priceAmount")}
            // Numeric keypad and spinner.
            type="number"
            // @DecimalMin("0").
            min={0}
            // Allows paise/cents; the server stores a BigDecimal.
            step={0.01}
          />
        </Field>

        {/* Currency code that prefixes the price everywhere it's shown. */}
        <Field id="currency" label="Currency" error={errors.currency} hint="Three-letter code, e.g. INR.">
          {/* Text input: currency codes are letters. */}
          <input
            // Shared wiring.
            {...bind("currency")}
            // Free text; there's no native currency picker.
            type="text"
            // @Size(min = 3, max = 3) — the upper bound enforced at the keyboard.
            maxLength={3}
            // Browsers otherwise suggest unrelated past entries.
            autoComplete="off"
            // Visually uppercase while typing; toRequest upper-cases the value sent.
            className={`ui-field__input of-upper${errors.currency ? " ui-field__input--invalid" : ""}`}
          />
        </Field>

        {/* How far ahead someone must book, so a session can't be dropped on the provider minutes before it starts. */}
        <Field id="minNoticeMinutes" label="Minimum notice (minutes)" error={errors.minNoticeMinutes} hint="How far ahead someone must book.">
          {/* Number input in whole minutes. */}
          <input
            // Shared wiring.
            {...bind("minNoticeMinutes")}
            // Numeric keypad and spinner.
            type="number"
            // @Min(0).
            min={0}
            // Whole minutes; Integer server-side.
            step={1}
          />
        </Field>

        {/* Recovery gap after each session, kept free from back-to-back bookings. */}
        <Field id="bufferAfterMinutes" label="Buffer after (minutes)" error={errors.bufferAfterMinutes} hint="Free time kept after each session.">
          {/* Number input in whole minutes. */}
          <input
            // Shared wiring.
            {...bind("bufferAfterMinutes")}
            // Numeric keypad and spinner.
            type="number"
            // @Min(0).
            min={0}
            // Whole minutes; Integer server-side.
            step={1}
          />
        </Field>

        {/* What the booker should prepare — optional, shown before they request. */}
        <Field id="requirements" label="Requirements" error={errors.requirements} hint="What to prepare beforehand. Optional." wide>
          {/* Textarea: requirements are often a short list. */}
          <textarea
            // Shared wiring.
            {...bind("requirements")}
            // Shorter than description; usually a list of a few items.
            rows={3}
            // @Size(max = 5000) enforced at the keyboard.
            maxLength={5000}
          />
        </Field>
      </div>

      {/* Server-side rejection (400/403/network), announced immediately because it arrives after the click. */}
      {serverError ? (
        // role="alert" makes screen readers interrupt with it.
        <p className="ui-field__error" role="alert">
          {/* The server's own wording, or the offline message. */}
          {serverError}
        </p>
      ) : null}

      {/* Primary action first, cancel second — the order the eye reads a decision. */}
      <div className="of-form__actions">
        {/* Submit; disabled during the round trip so it can't double-post. */}
        {/* 1on1: data-testid is the smoke hook for create/save. */}
        <button type="submit" className="ui-btn ui-btn--sm" disabled={submitting} data-testid="offering-submit">
          {/* The label says what will happen: a new offering is saved as a draft, not published. */}
          {submitting ? "Saving…" : initial ? "Save changes" : "Create draft"}
        </button>
        {/* Cancel is locked too, so the form can't vanish while its request is still in flight. */}
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={onCancel} disabled={submitting}>
          {/* Plain verb. */}
          Cancel
        </button>
      </div>
    </form>
  );
}

// The page: header, optional form, then the list in one of its four states.
export default function OfferingsPage() {
  // The signed-in user; RequireAuth guards the route, but the type still allows null.
  const { user } = useAuth();
  // Pulled out so the loader depends on a primitive, not the whole user object.
  const userId = user?.id;
  // ponytail: 50-item ceiling, no pagination UI — add a "Load more" (page + 1) when a provider exceeds it (hasNext).
  // Memoised on userId, because useResource refetches whenever the loader identity changes.
  const load = useCallback(
    // Async so both branches share one Promise type; signed out there is nothing to fetch.
    async () => (userId ? fetchUserOfferings(userId, { size: 50 }) : null),
    // Refetch only if the signed-in account changes.
    [userId],
  );
  // The project's standard loading/ready/failed state for the initial read.
  const { status, data, reload } = useResource(load);
  // Rows changed since the load; null = nothing changed yet, so the fetched page is used as-is.
  const [edited, setEdited] = useState<OfferingResponse[] | null>(null);
  // Which offering the form is editing, "new" for create, null when the form is closed.
  const [editing, setEditing] = useState<OfferingResponse | "new" | null>(null);
  // The button that opened the form, so closing it returns keyboard focus
  // there instead of dropping it to <body> (WCAG 2.4.3 focus order).
  const openerRef = useRef<HTMLElement | null>(null);

  // Opens the form and records its opener in one step, so no open path can forget it.
  function openForm(target: OfferingResponse | "new", opener: HTMLElement) {
    // Captured before the state change, while the clicked button is certain to exist.
    openerRef.current = opener;
    setEditing(target);
  }

  // Runs after each change of `editing`; only the transition to closed acts.
  useEffect(() => {
    // Still open (or switched to another offering): focus belongs in the form.
    if (editing !== null) return;
    // The opener, if one was recorded since the last close.
    const opener = openerRef.current;
    // Single use, so an unrelated later close can't yank focus back here.
    openerRef.current = null;
    // isConnected: archiving removes the row's Edit button, and focusing a
    // detached node silently does nothing — skip rather than pretend.
    if (opener?.isConnected) opener.focus();
  }, [editing]);
  // One flag for all row actions, so two transitions can't race each other.
  const [busy, setBusy] = useState(false);
  // A failed row action, pinned to the row it belongs to.
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null);
  // Derived, not synced through an effect: local edits win, otherwise the fetched page.
  const items = edited ?? data?.content ?? [];

  // Replaces the matching row with the server's version, or prepends a new one — no refetch needed.
  function upsert(saved: OfferingResponse) {
    // Functional update so two quick saves can't overwrite each other's result.
    setEdited((current) => {
      // First edit since load: start from the fetched page.
      const list = current ?? data?.content ?? [];
      // Existing id → swap in place, keeping list order; unknown id → it was just created, so it goes on top.
      return list.some((offering) => offering.id === saved.id)
        // Swap the edited row.
        ? list.map((offering) => (offering.id === saved.id ? saved : offering))
        // Newest first, which is where the provider expects to see it.
        : [saved, ...list];
    });
  }

  // Runs publish/pause/archive for one row and swaps in the returned row.
  async function runTransition(offering: OfferingResponse, action: OfferingTransition) {
    // Archive is terminal on the server, so ask before doing something that can't be undone.
    if (
      // Only archive needs the guard; publish and pause are reversible.
      action === "archive" &&
      // Native confirm: keyboard- and screen-reader-operable for free.
      !window.confirm(`Archive “${offering.title}”? This can't be undone: an archived offering can never be published again.`)
    )
      // Declined: change nothing.
      return;
    // Lock every row action until this one settles.
    setBusy(true);
    // Clear any older failure so it can't sit beside a fresh result.
    setRowError(null);
    // Errors are caught so they show on the row instead of crashing the page.
    try {
      // The server answers the row in its new status.
      upsert(await transitionOffering(offering.id, action));
      // An archived offering can't be edited, so close the form if it was open on this one.
      if (action === "archive")
        // Leave the form alone if it's on another offering or creating a new one.
        setEditing((current) => (current !== "new" && current?.id === offering.id ? null : current));
    } catch (error) {
      // e.g. a 409 if another tab already changed the status; show it on this row.
      setRowError({ id: offering.id, message: messageOf(error) });
    } finally {
      // Unlock whether it worked or not.
      setBusy(false);
    }
  }

  // Form success: show the saved row and close the form.
  function handleSaved(saved: OfferingResponse) {
    // Swap or prepend the server's version.
    upsert(saved);
    // Done editing.
    setEditing(null);
  }

  // Retry after a failed load; drop local rows so a draft created meanwhile isn't mistaken for the whole list.
  function retry() {
    // The refetched page becomes the source of truth again.
    setEdited(null);
    // Re-run the loader.
    reload();
  }

  // Wrapped in the shared shell like every signed-in page; no aside, so the list takes the width.
  return (
    <AppShell>
      {/* <main> is the page's landmark; AppShell provides the nav around it. */}
      <main className="of-main">
        {/* Title and the create button on one line, so the primary action is next to what it acts on. */}
        <header className="of-head">
          {/* Groups the heading with its eyebrow line. */}
          <div>
            {/* The page's single h1. */}
            <h1 className="of-title">Your offerings</h1>
            {/* One line of context for what an "offering" is. */}
            <p className="ui-label">Sessions people can book with you</p>
          </div>
          {/* Only offered when signed in — creating needs an owner. */}
          {user ? (
            <button
              // Not a submit — it only opens the form.
              type="button"
              // Primary style: this is the page's main action.
              className="ui-btn ui-btn--sm"
              // Opens the form in create mode (re-keyed, so it starts blank); this button gets focus back on close.
              onClick={(event) => openForm("new", event.currentTarget)}
              // Until the list has loaded, upsert() would start from an empty
              // list and the late-arriving page would be hidden behind the
              // single new row (review finding 5) — so creating waits for it.
              disabled={status !== "ready"}
            >
              {/* Visible text is the accessible name. */}
              New offering
            </button>
          ) : null}
        </header>

        {/* Inline card, not a modal: it sits in reading order and keeps focus handling native. */}
        {editing ? (
          <OfferingForm
            // Re-key per target so switching from one offering to another remounts with fresh values.
            key={editing === "new" ? "new" : editing.id}
            // Null puts the form in create mode.
            initial={editing === "new" ? null : editing}
            // Swap/prepend, then close.
            onSaved={handleSaved}
            // Close without saving.
            onCancel={() => setEditing(null)}
          />
        ) : null}

        {/* Exactly one of: signed out, loading, failed, empty, list. */}
        {!user ? (
          // Defensive: RequireAuth should make this unreachable, but a null user must not render a broken page.
          <p className="of-state">
            {/* Takes them to sign in rather than a dead end. */}
            <Link to="/login">Sign in</Link> to manage your offerings.
          </p>
        ) : status === "loading" ? (
          // role="status" announces it politely without stealing focus.
          <p className="of-state" role="status">
            {/* Plain progress text; the list is usually back in well under a second. */}
            Loading your offerings…
          </p>
        ) : status === "failed" ? (
          // role="alert" because the user needs to act on it.
          <div className="of-state" role="alert">
            {/* Says what failed without blaming the user. */}
            <p>We couldn't load your offerings.</p>
            {/* Retry in place instead of a full page reload. */}
            <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={retry}>
              {/* Visible text is the accessible name. */}
              Try again
            </button>
          </div>
        ) : items.length === 0 ? (
          // Empty state that also teaches the lifecycle: drafts aren't bookable until published.
          <p className="of-state">
            {/* The required empty-state line. */}
            You haven't created an offering yet.{" "}
            {/* What happens next, so the first create isn't a surprise. */}
            New offerings start as drafts. Nobody can book one until you publish it.
          </p>
        ) : (
          // A real list, so screen readers announce "list, N items".
          <ul className="of-list">
            {/* One card per offering, newest edits in place. */}
            {items.map((offering) => (
              <li
                // Stable server id, so React keeps each card's DOM across updates.
                key={offering.id}
                // Archived cards are muted: still visible for history, clearly not live.
                className={`of-card${offering.status === "ARCHIVED" ? " of-card--archived" : ""}`}
              >
                {/* Facts on the left, actions on the right (stacked on phones). */}
                <div className="of-card__body">
                  {/* Title and status read together as the card's headline. */}
                  <div className="of-card__top">
                    {/* h2 under the page's h1, so the outline lists every offering. */}
                    <h2 className="of-card__title">{offering.title}</h2>
                    {/* CSS upper-cases it; the DOM stays lowercase so screen readers say "draft", not "D-R-A-F-T". */}
                    <span className={`ui-pill${PILL_TONE[offering.status]}`}>{offering.status.toLowerCase()}</span>
                  </div>
                  {/* The facts a provider scans for: format, length, price, demand. */}
                  <p className="of-card__meta">
                    {/* Group shows its cap, because capacity is the point of a group session. */}
                    <span>{offering.format === "ONE_ON_ONE" ? "One-on-one" : `Group · up to ${offering.maxParticipants}`}</span>
                    {/* Tabular numerals line durations up across cards. */}
                    <span className="ui-num">{offering.durationMinutes} min</span>
                    {/* Free and paid get different tones, the same pills the rest of the product uses. */}
                    <span className={`ui-pill ${offering.isFree ? "ui-pill--free" : "ui-pill--paid"}`}>
                      {/* isFree is the server's derived flag, so the client never re-decides what "free" means. */}
                      {offering.isFree ? "Free" : `${offering.currency} ${offering.priceAmount}`}
                    </span>
                    {/* Demand signal; pluralised so "1 bookings" never shows. */}
                    <span className="ui-num">
                      {/* Count and noun together. */}
                      {offering.bookingCount} {offering.bookingCount === 1 ? "booking" : "bookings"}
                    </span>
                  </p>
                </div>

                {/* Only the actions legal for this status are rendered. */}
                <div className="of-card__actions">
                  {/* Archived is terminal and read-only, so it gets no Edit. */}
                  {offering.status !== "ARCHIVED" ? (
                    <button
                      // Opens the form; doesn't submit anything.
                      type="button"
                      // Secondary style: editing is less final than a status change.
                      className="ui-btn ui-btn--ghost ui-btn--sm"
                      // Re-keyed form, prefilled from this row; this button gets focus back on close.
                      onClick={(event) => openForm(offering, event.currentTarget)}
                      // Locked while a status change is in flight, so the form can't open on a row about to change.
                      disabled={busy}
                      // "Edit" alone is ambiguous in a list; the name starts with the visible word (label-in-name).
                      aria-label={`Edit ${offering.title}`}
                    >
                      {/* Visible text. */}
                      Edit
                    </button>
                  ) : null}
                  {/* One button per legal transition from the state-machine table above. */}
                  {TRANSITIONS[offering.status].map((action) => (
                    <button
                      // The action is unique within a row.
                      key={action}
                      // Not a form submit.
                      type="button"
                      // Archive is destructive, so it's the ghost style; publish/pause are primary.
                      className={`ui-btn ui-btn--sm${action === "archive" ? " ui-btn--ghost" : ""}`}
                      // void: the click handler doesn't need the promise; errors are handled inside.
                      onClick={() => void runTransition(offering, action)}
                      // One request at a time across the whole list.
                      disabled={busy}
                      // Disambiguates the many identical "Publish" buttons for screen-reader users.
                      aria-label={`${ACTION_LABEL[action]} ${offering.title}`}
                      // 1on1: smoke hook, e.g. offering-publish (first match = newest offering).
                      data-testid={`offering-${action}`}
                    >
                      {/* Visible verb. */}
                      {ACTION_LABEL[action]}
                    </button>
                  ))}
                </div>

                {/* A failed action shows on the row it belongs to, announced because it follows a click. */}
                {rowError?.id === offering.id ? (
                  // Full-width under the card's two columns.
                  <p className="ui-field__error of-card__error" role="alert">
                    {/* e.g. the server's 409 reason. */}
                    {rowError.message}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {/* Honest about the ceiling instead of silently hiding rows past 50. */}
        {user && data?.hasNext ? <p className="ui-field__hint">Showing your first 50 offerings.</p> : null}

        {/* 1on1: when people can book — slots for every offering come from these rules. */}
        {user ? <AvailabilitySection /> : null}
      </main>
    </AppShell>
  );
}

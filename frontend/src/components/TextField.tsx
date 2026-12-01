// Type-only import: `trailing` accepts arbitrary JSX, and ReactNode is the
// widest type that covers elements, strings and null without allowing a plain
// object through.
import type { ReactNode } from "react";

/**
 * One field, one job: label, input, and either its hint or its error. Both auth
 * forms use it so a validation message looks the same wherever it appears.
 *
 * The accessibility wiring below (htmlFor/id, aria-invalid, aria-describedby,
 * role="alert") is the real reason this is a component rather than three lines
 * of JSX repeated per field. Hand-rolled fields drift, and a mis-wired
 * `aria-describedby` fails completely silently — the error renders, looks
 * correct on screen, and is simply never announced.
 */
export function TextField({
  // One id serves as the input's id, its name, and the stem for the hint and
  // error element ids. Threading a single value through all four is what keeps
  // the label's htmlFor and the aria-describedby target from ever disagreeing.
  id,
  // The visible label text. Required, not optional — a field with no label is
  // an unlabelled input to a screen reader, and a placeholder is not a label.
  label,
  // A closed union rather than the full HTML input type list: these three are
  // the only ones the auth forms use, and narrowing it keeps someone from
  // passing type="submit" and turning a field into a button.
  type = "text",
  // Controlled input — `value` plus `onChange` are both required, so the field
  // has no internal state of its own. The parent form owns every keystroke,
  // which is what lets it validate on blur and re-validate only touched fields.
  value,
  onChange,
  // Blur, not change, is when validation runs: telling someone their email is
  // malformed while they are still on the third character of it is noise.
  onBlur,
  // The validation message, or undefined when the field is clean. Presence is
  // the state: there is no separate `isInvalid` flag to fall out of sync with.
  error,
  // Standing advice shown while the field is clean (e.g. "At least 8
  // characters"), so the requirement is visible before it is violated.
  hint,
  // Sample-shaped text only, never instructions — a placeholder disappears on
  // the first keystroke, so anything the user still needs belongs in `hint`.
  placeholder,
  autoComplete,
  maxLength,
  trailing,
  inputRef,
}: {
  // Both required: every field must be addressable and labelled.
  id: string;
  label: string;
  type?: "text" | "email" | "password";
  // Always a string, never `string | undefined`. An uncontrolled-then-
  // controlled input logs a React warning and loses the caret position, so the
  // parent has to initialise this to "" rather than leaving it unset.
  value: string;
  // Hands back the string, not the ChangeEvent. The parent almost never wants
  // the event, and unwrapping it here keeps `event.target.value` out of every
  // call site.
  onChange: (value: string) => void;
  // Takes no argument: the parent already knows which field it wired this to,
  // and passing the event would invite reading `.target.value` at blur time
  // instead of trusting the controlled `value` it already holds.
  onBlur: () => void;
  // Optional rather than `string | null`: absent and clean are the same state
  // here, so one representation avoids a second null check at every use.
  error?: string;
  hint?: string;
  placeholder?: string;
  // Passed through rather than derived from `type`, because the correct token is
  // context-dependent: the same type="password" field is "current-password" on
  // Login and "new-password" on Register, and getting it wrong makes a password
  // manager offer to overwrite a saved credential.
  autoComplete?: string;
  maxLength?: number;
  /** Sits on the label row, right-aligned — e.g. a "Forgot it?" link. */
  trailing?: ReactNode;
  // Lets the parent focus this input directly — that is how focusFirstInvalid
  // on the auth forms moves the caret to the first field that failed.
  inputRef?: React.Ref<HTMLInputElement>;
}) {
  // Derived from `id` rather than accepted as props, so the ids referenced by
  // aria-describedby below cannot drift from the ids actually rendered.
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  // An error replaces the hint instead of stacking below it: two messages under
  // one input compete, and the hint is advice the error has just superseded.
  const showHint = hint && !error;

  return (
    <div className="ui-field">
      <div className="ui-field__top">
        {/* htmlFor -> id is what makes clicking the label focus the input, and
          * what gives the input its accessible name. A wrapping <label> would
          * also work but would break the label/trailing flex row below.
          */}
        <label className="ui-field__label" htmlFor={id}>
          {label}
        </label>
        {trailing}
      </div>

      <input
        // The invalid modifier is appended rather than replacing the base class,
        // so the error state layers a border colour over the shared field
        // styling instead of restating it.
        className={`ui-field__input${error ? " ui-field__input--invalid" : ""}`}
        id={id}
        // name mirrors id so a native (non-JS) form submission would still send
        // recognisable keys, and so browser autofill has a stable handle.
        name={id}
        type={type}
        value={value}
        placeholder={placeholder}
        autoComplete={autoComplete}
        // A hard cap matching the server's limit (see lib/validate.ts LIMITS),
        // so the field cannot hold a value the API will reject for length.
        maxLength={maxLength}
        // `undefined`, not `false`. React omits an undefined attribute entirely,
        // whereas aria-invalid="false" is a valid announced state — a screen
        // reader would describe every untouched field as explicitly valid.
        aria-invalid={error ? true : undefined}
        // Points at whichever message is actually on screen, and at nothing when
        // neither is. Leaving a stale id here is the silent failure this
        // component exists to prevent: the reference resolves to no element and
        // the description is dropped without any warning.
        aria-describedby={error ? errorId : showHint ? hintId : undefined}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        ref={inputRef}
      />

      {/* role="alert" makes the error announce itself the moment it appears,
        * without moving focus. aria-describedby alone would only be read when
        * the user next reached the field — too late for someone who has already
        * tabbed to the submit button.
        */}
      {error ? (
        <span className="ui-field__error" id={errorId} role="alert">
          {error}
        </span>
      ) : showHint ? (
        <span className="ui-field__hint" id={hintId}>
          {hint}
        </span>
      ) : null}
    </div>
  );
}

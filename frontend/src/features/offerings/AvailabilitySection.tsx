/**
 * Availability editor on /offerings (1on1-only; the donor had no equivalent).
 *
 * Two parts, both for the signed-in provider:
 *   - weekly rules: rows of day/start/end; Save PUTs the WHOLE set, because
 *     the server replaces it atomically (overlaps answer 409);
 *   - exceptions: one-off BLOCKED or EXTRA date-time ranges, added/deleted one
 *     at a time.
 * Bookable slots for every offering are generated server-side from these.
 * Plain on purpose: it reuses the page's of-form / of-card classes.
 */
// useCallback keeps the loader stable for useResource; useState holds the drafts.
import { useCallback, useState, type FormEvent } from "react";
// Every availability call + type lives in the one sessions client.
import {
  addMyAvailabilityException,
  deleteMyAvailabilityException,
  fetchMyAvailability,
  saveMyAvailabilityRules,
  type AvailabilityException,
  type AvailabilityRule,
} from "../../lib/sessionsApi";
// Same loading/ready/failed contract as the offerings list above it.
import { useResource } from "../../lib/useResource";

// ISO weekday order (1 = Monday), matching the server's dayOfWeek.
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// The browser's IANA zone: what a new rule's HH:MM means unless the server says otherwise.
const BROWSER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

// An editable rule row. `key` is React's; server fields we don't edit ride along so a save doesn't drop them.
type RuleDraft = Omit<AvailabilityRule, "id"> & { key: string };

/** Server rule → draft; the id doubles as the React key. */
function toDraft(rule: AvailabilityRule): RuleDraft {
  // Keep interval and offering scope so PUT (a full replace) round-trips them unchanged.
  return { ...rule, key: rule.id };
}

/** Readable failure text; ApiError's message is the server's own wording (e.g. the 409 overlap). */
function messageOf(error: unknown): string {
  // Error covers ApiError and NetworkError alike.
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/** "Mon 1 Dec, 14:00" in the viewer's zone. */
function formatInstant(iso: string): string {
  // undefined locale = the viewer's conventions; no timeZone = the viewer's zone.
  return new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function AvailabilitySection() {
  // Stable loader: one read for both editors.
  const load = useCallback(() => fetchMyAvailability(), []);
  // Shared fetch-state hook.
  const { status, data, reload } = useResource(load);
  // Local rule edits; null = untouched, so the fetched set is shown as-is (derived, not synced).
  const [ruleEdits, setRuleEdits] = useState<RuleDraft[] | null>(null);
  // Local exception list after add/delete; null = the fetched list.
  const [exceptionEdits, setExceptionEdits] = useState<AvailabilityException[] | null>(null);
  // One in-flight flag for the section, so a save and a delete can't race.
  const [busy, setBusy] = useState(false);
  // Last outcome line for the rules editor ("Saved" or the server's reason).
  const [rulesMsg, setRulesMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // Failure line for the exceptions part.
  const [exceptionError, setExceptionError] = useState<string | null>(null);
  // New-exception form fields; datetime-local strings in the viewer's zone.
  const [draft, setDraft] = useState({ kind: "BLOCKED" as AvailabilityException["kind"], start: "", end: "", reason: "" });

  // What the page shows right now.
  const rules = ruleEdits ?? data?.rules.map(toDraft) ?? [];
  // Same pattern for exceptions.
  const exceptions = exceptionEdits ?? data?.exceptions ?? [];

  /** Apply a change to the rule list, starting from the fetched set on first edit. */
  function editRules(change: (current: RuleDraft[]) => RuleDraft[]) {
    // Functional update so quick edits never read a stale list.
    setRuleEdits((current) => change(current ?? data?.rules.map(toDraft) ?? []));
    // Any edit makes the old "Saved" line stale.
    setRulesMsg(null);
  }

  /** Patch one field of one row. */
  function setField(key: string, field: "dayOfWeek" | "startTime" | "endTime", value: string) {
    // dayOfWeek is numeric on the wire; times stay "HH:MM" strings.
    editRules((list) => list.map((r) => (r.key === key ? { ...r, [field]: field === "dayOfWeek" ? Number(value) : value } : r)));
  }

  /** PUT the whole weekly set. */
  async function saveRules(event: FormEvent) {
    // SPA: no page reload.
    event.preventDefault();
    // "HH:MM" strings compare correctly as text; catch the obvious mistake before the round trip.
    if (rules.some((r) => r.startTime >= r.endTime)) {
      // Name the fix, not the fault.
      setRulesMsg({ ok: false, text: "Each window needs an end time after its start time." });
      return;
    }
    // Lock the section for the round trip.
    setBusy(true);
    try {
      // Strip the React key; the server assigns ids on every replace.
      const saved = await saveMyAvailabilityRules(
        rules.map(({ dayOfWeek, startTime, endTime, timezone, slotIntervalMinutes, offeringId }) => ({
          dayOfWeek,
          startTime,
          endTime,
          timezone,
          slotIntervalMinutes,
          offeringId,
        })),
      );
      // The server's stored set (with new ids) becomes the local state.
      setRuleEdits(saved.rules.map(toDraft));
      // Visible confirmation; the list itself looks unchanged after a save.
      setRulesMsg({ ok: true, text: "Weekly hours saved." });
    } catch (error) {
      // e.g. 409 "rules overlap" — the server's wording is the most specific.
      setRulesMsg({ ok: false, text: messageOf(error) });
    } finally {
      // Unlock either way.
      setBusy(false);
    }
  }

  /** POST one exception, then show it in the list. */
  async function addException(event: FormEvent) {
    // SPA: no page reload.
    event.preventDefault();
    // Both ends are required; native `required` covers empty, this covers order.
    if (!draft.start || !draft.end || draft.start >= draft.end) {
      // Name the fix.
      setExceptionError("Pick a start and an end after it.");
      return;
    }
    // Lock the section.
    setBusy(true);
    // A new attempt clears the previous failure.
    setExceptionError(null);
    try {
      // datetime-local is wall-clock in the viewer's zone; Date turns it into a UTC instant.
      const created = await addMyAvailabilityException({
        kind: draft.kind,
        startAt: new Date(draft.start).toISOString(),
        endAt: new Date(draft.end).toISOString(),
        // Omitted when blank so the column stays NULL.
        reason: draft.reason.trim() || undefined,
      });
      // Append the stored row; order by start so the list reads chronologically.
      setExceptionEdits([...exceptions, created].sort((a, b) => a.startAt.localeCompare(b.startAt)));
      // Clear the times but keep the kind: people often block several ranges in a row.
      setDraft((d) => ({ ...d, start: "", end: "", reason: "" }));
    } catch (error) {
      // Server wording (e.g. 400 on a bad range).
      setExceptionError(messageOf(error));
    } finally {
      // Unlock either way.
      setBusy(false);
    }
  }

  /** DELETE one exception. Not confirmed: it is one small row and easy to re-add. */
  async function removeException(id: string) {
    // Lock the section.
    setBusy(true);
    // Clear the previous failure.
    setExceptionError(null);
    try {
      // 204 on success.
      await deleteMyAvailabilityException(id);
      // Drop it locally instead of refetching.
      setExceptionEdits(exceptions.filter((e) => e.id !== id));
    } catch (error) {
      // Server wording.
      setExceptionError(messageOf(error));
    } finally {
      // Unlock either way.
      setBusy(false);
    }
  }

  // Loading / failed reuse the page's quiet state panel.
  if (status === "loading") {
    // role=status: announced without stealing focus.
    return (
      <p className="of-state" role="status">
        Loading your availability…
      </p>
    );
  }
  // Failed: say so and offer a retry.
  if (status === "failed") {
    // role=alert: the user needs to act on it.
    return (
      <div className="of-state" role="alert">
        <p>We couldn't load your availability.</p>
        {/* Retry in place. */}
        <button type="button" className="ui-btn ui-btn--ghost ui-btn--sm" onClick={reload}>
          Try again
        </button>
      </div>
    );
  }

  return (
    // A labelled region so screen-reader users can jump to it.
    <section aria-labelledby="of-avail-title" className="of-list" data-testid="availability-section">
      {/* Weekly rules: one form, one Save for the whole set (the server replaces it atomically). */}
      <form className="of-form" onSubmit={(event) => void saveRules(event)} noValidate>
        <h2 className="of-form__title" id="of-avail-title">
          Availability
        </h2>
        {/* Which zone the HH:MM values mean — the first thing people get wrong. */}
        <p className="ui-field__hint">
          Weekly hours, in {rules[0]?.timezone ?? BROWSER_TZ}. People can book open times inside these windows.
        </p>

        {/* Empty set is valid (no bookable time); say so instead of showing nothing. */}
        {rules.length === 0 ? <p className="ui-field__hint">No weekly hours yet. Add a window to open bookings.</p> : null}

        {/* One row per window. */}
        {rules.map((rule, index) => (
          <div className="of-avail-row" key={rule.key}>
            {/* Native select: keyboard and screen-reader support for free. */}
            <select
              className="ui-field__input"
              aria-label={`Window ${index + 1} day`}
              value={rule.dayOfWeek}
              onChange={(e) => setField(rule.key, "dayOfWeek", e.target.value)}
              disabled={busy}
            >
              {/* value = ISO weekday number. */}
              {DAYS.map((day, i) => (
                <option key={day} value={i + 1}>
                  {day}
                </option>
              ))}
            </select>
            {/* Native time inputs emit "HH:MM", exactly the wire format. */}
            <input
              type="time"
              className="ui-field__input"
              aria-label={`Window ${index + 1} start`}
              value={rule.startTime}
              onChange={(e) => setField(rule.key, "startTime", e.target.value)}
              disabled={busy}
            />
            {/* End of the same window. */}
            <input
              type="time"
              className="ui-field__input"
              aria-label={`Window ${index + 1} end`}
              value={rule.endTime}
              onChange={(e) => setField(rule.key, "endTime", e.target.value)}
              disabled={busy}
            />
            {/* Removal only takes effect on Save, so no confirm. */}
            <button
              type="button"
              className="ui-btn ui-btn--ghost ui-btn--sm"
              onClick={() => editRules((list) => list.filter((r) => r.key !== rule.key))}
              disabled={busy}
              aria-label={`Remove window ${index + 1}`}
            >
              Remove
            </button>
          </div>
        ))}

        {/* Outcome line: role=status for success, alert for failure. */}
        {rulesMsg ? (
          <p className={rulesMsg.ok ? "ui-field__hint" : "ui-field__error"} role={rulesMsg.ok ? "status" : "alert"}>
            {rulesMsg.text}
          </p>
        ) : null}

        {/* Add first, Save second: add is the step before save. */}
        <div className="of-form__actions">
          {/* Defaults to a common working window; the zone is the browser's. */}
          <button
            type="button"
            className="ui-btn ui-btn--ghost ui-btn--sm"
            onClick={() =>
              editRules((list) => [
                ...list,
                // randomUUID: a key that can't collide with server ids or other new rows.
                { key: crypto.randomUUID(), dayOfWeek: 1, startTime: "09:00", endTime: "17:00", timezone: list[0]?.timezone ?? BROWSER_TZ, slotIntervalMinutes: 30, offeringId: null },
              ])
            }
            disabled={busy}
            data-testid="availability-add-rule"
          >
            Add window
          </button>
          {/* Sends the whole set. */}
          <button type="submit" className="ui-btn ui-btn--sm" disabled={busy} data-testid="availability-save">
            {busy ? "Saving…" : "Save weekly hours"}
          </button>
        </div>
      </form>

      {/* Exceptions: one-off changes to the weekly pattern. */}
      <form className="of-form" onSubmit={(event) => void addException(event)} aria-labelledby="of-exc-title">
        <h2 className="of-form__title" id="of-exc-title">
          Exceptions
        </h2>
        {/* Explains the two kinds in one line. */}
        <p className="ui-field__hint">Block time off (holidays) or add extra one-off hours. Times are in your time zone.</p>

        {/* Existing exceptions, chronological. */}
        {exceptions.length > 0 ? (
          <ul className="of-list">
            {exceptions.map((exc) => (
              <li key={exc.id} className="of-card">
                {/* Kind + range + reason on one line. */}
                <p className="of-card__meta">
                  {/* Same pill tones as offering status: clay = blocked, spruce = extra. */}
                  <span className={`ui-pill ${exc.kind === "BLOCKED" ? "ui-pill--pending" : "ui-pill--confirmed"}`}>
                    {exc.kind.toLowerCase()}
                  </span>
                  <span className="ui-num">
                    {formatInstant(exc.startAt)} – {formatInstant(exc.endAt)}
                  </span>
                  {exc.reason ? <span>{exc.reason}</span> : null}
                </p>
                {/* Delete is cheap to undo by re-adding, so no confirm. */}
                <div className="of-card__actions">
                  <button
                    type="button"
                    className="ui-btn ui-btn--ghost ui-btn--sm"
                    onClick={() => void removeException(exc.id)}
                    disabled={busy}
                    aria-label={`Delete ${exc.kind.toLowerCase()} exception starting ${formatInstant(exc.startAt)}`}
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}

        {/* New exception: kind, range, optional reason. */}
        <div className="of-avail-row">
          {/* Two-value enum as a native select. */}
          <select
            className="ui-field__input"
            aria-label="Exception kind"
            value={draft.kind}
            onChange={(e) => setDraft((d) => ({ ...d, kind: e.target.value as AvailabilityException["kind"] }))}
            disabled={busy}
          >
            <option value="BLOCKED">Blocked</option>
            <option value="EXTRA">Extra hours</option>
          </select>
          {/* datetime-local: native picker, viewer's zone, no library. */}
          <input
            type="datetime-local"
            className="ui-field__input"
            aria-label="Exception start"
            required
            value={draft.start}
            onChange={(e) => setDraft((d) => ({ ...d, start: e.target.value }))}
            disabled={busy}
          />
          {/* End of the range. */}
          <input
            type="datetime-local"
            className="ui-field__input"
            aria-label="Exception end"
            required
            value={draft.end}
            onChange={(e) => setDraft((d) => ({ ...d, end: e.target.value }))}
            disabled={busy}
          />
          {/* Optional note, e.g. "Diwali". */}
          <input
            className="ui-field__input"
            aria-label="Exception reason (optional)"
            placeholder="Reason (optional)"
            maxLength={500}
            value={draft.reason}
            onChange={(e) => setDraft((d) => ({ ...d, reason: e.target.value }))}
            disabled={busy}
          />
        </div>

        {/* Failure line, announced. */}
        {exceptionError ? (
          <p className="ui-field__error" role="alert">
            {exceptionError}
          </p>
        ) : null}

        {/* Single action. */}
        <div className="of-form__actions">
          <button type="submit" className="ui-btn ui-btn--sm" disabled={busy} data-testid="exception-add">
            Add exception
          </button>
        </div>
      </form>
    </section>
  );
}

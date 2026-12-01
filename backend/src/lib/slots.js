/**
 * backend/src/lib/slots.js — turn weekly availability into concrete bookable
 * slots. Pure functions: no DB, no clock (callers pass `now`), so the memory
 * and pg stores share one implementation and tests can pin time.
 *
 * WHY WALL-CLOCK RULES + IANA ZONES
 *   A provider says "Mondays 18:00-20:00" in THEIR zone. Storing UTC would
 *   shift that by an hour every DST change in zones that have DST. So rules
 *   hold local times + a zone, and each date is converted to UTC on its own.
 *
 * WHY NO DATE LIBRARY
 *   Intl.DateTimeFormat already knows every IANA zone's offset history; the
 *   only missing piece is "local wall time -> UTC", done below in ~15 lines.
 */

// Per-zone formatter cache: building an Intl formatter is the slow part, and
// slot generation calls it once per candidate instant.
const formatters = new Map();

/** Formatter that prints an instant's wall-clock parts in `timeZone`. */
function formatterFor(timeZone) {
  // Reuse when already built for this zone.
  let f = formatters.get(timeZone);
  if (!f) {
    // hourCycle h23 so midnight is 00, not 24 (some engines print 24:00).
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    // Remember it for the next call.
    formatters.set(timeZone, f);
  }
  // Callers only ever need formatToParts on it.
  return f;
}

/** Offset of `timeZone` from UTC at instant `ms`, in milliseconds. */
function offsetMs(ms, timeZone) {
  // Wall-clock parts of that instant as seen in the zone.
  const parts = Object.fromEntries(formatterFor(timeZone).formatToParts(ms).map((p) => [p.type, p.value]));
  // Re-read those parts as if they were UTC; the difference IS the offset.
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  // Seconds are dropped from `ms` so a sub-second remainder cannot skew it.
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * Local wall time (date + "HH:MM") in `timeZone` -> UTC epoch ms, or null when
 * that wall time does not exist (the hour skipped at a DST spring-forward).
 */
export function zonedTimeToUtc(isoDate, hhmm, timeZone) {
  // Split once; inputs are validated upstream ("YYYY-MM-DD", "HH:MM").
  const [y, m, d] = isoDate.split('-').map(Number);
  const [h, min] = hhmm.split(':').map(Number);
  // First guess: pretend the wall time is UTC.
  const guess = Date.UTC(y, m - 1, d, h, min);
  // Correct by the zone's offset at the guess...
  let utc = guess - offsetMs(guess, timeZone);
  // ...and once more at the corrected instant, which settles DST edges where
  // the offset at the guess differs from the offset at the answer.
  utc = guess - offsetMs(utc, timeZone);
  // Round-trip check: if the zone does not show this wall time at `utc`, the
  // wall time fell in a DST gap and is not a real instant — skip it.
  const back = Object.fromEntries(formatterFor(timeZone).formatToParts(utc).map((p) => [p.type, p.value]));
  if (+back.hour !== h || +back.minute !== min || +back.day !== d) return null;
  // A real instant.
  return utc;
}

/** ISO weekday (1=Mon..7=Sun) of a "YYYY-MM-DD" calendar date. */
function isoWeekday(isoDate) {
  // Noon UTC so no zone can push the date into a neighbouring day.
  const day = new Date(`${isoDate}T12:00:00Z`).getUTCDay();
  // JS Sunday is 0; ISO Sunday is 7.
  return day === 0 ? 7 : day;
}

/** Calendar date ("YYYY-MM-DD") of instant `ms` as seen in `timeZone`. */
function localDate(ms, timeZone) {
  // Reuse the cached formatter's parts rather than a second formatter.
  const p = Object.fromEntries(formatterFor(timeZone).formatToParts(ms).map((x) => [x.type, x.value]));
  // Zero-padded already (2-digit options).
  return `${p.year}-${p.month}-${p.day}`;
}

/** Next calendar day of a "YYYY-MM-DD" string. */
function nextDate(isoDate) {
  // Noon UTC again: adding a day can never land on a DST-shifted midnight.
  const t = new Date(`${isoDate}T12:00:00Z`);
  // Date handles month/year rollover.
  t.setUTCDate(t.getUTCDate() + 1);
  // Back to the date-only string.
  return t.toISOString().slice(0, 10);
}

/** Half-open interval overlap: [a1,a2) and [b1,b2) share at least one instant. */
const overlaps = (a1, a2, b1, b2) => a1 < b2 && b1 < a2;

/**
 * Generate bookable slots.
 *
 * @param {object} p
 * @param {Array}  p.rules       active rules: {dayOfWeek, startTime, endTime, timezone, slotIntervalMinutes, offeringId, effectiveFrom?, effectiveUntil?}
 * @param {Array}  p.exceptions  {kind: 'BLOCKED'|'EXTRA', startAt, endAt}
 * @param {Array}  p.busy        provider's live bookings {startAt, endAt}
 * @param {string} p.offeringId  rules scoped to another offering are ignored
 * @param {number} p.durationMinutes
 * @param {number} p.bufferAfterMinutes  kept free after each busy session
 * @param {number} p.minNoticeMinutes
 * @param {number} p.fromMs / p.toMs     window to generate in
 * @param {number} p.nowMs
 * @returns {{startAt: string, endAt: string}[]} sorted, de-duplicated
 */
export function generateSlots(p) {
  // Everything in epoch ms internally; ISO only at the edge.
  const durMs = p.durationMinutes * 60_000;
  // A busy session blocks its own window plus the buffer after it, and a new
  // slot also needs the buffer after itself before the next busy one.
  const bufMs = (p.bufferAfterMinutes ?? 0) * 60_000;
  // Earliest start the provider accepts (min notice), and the window start.
  const earliest = Math.max(p.fromMs, p.nowMs + p.minNoticeMinutes * 60_000);
  // Absolute intervals once, not per candidate.
  const blocked = p.exceptions.filter((e) => e.kind === 'BLOCKED').map((e) => [Date.parse(e.startAt), Date.parse(e.endAt)]);
  // Busy bookings, widened by the buffer on the trailing side.
  const busy = p.busy.map((b) => [Date.parse(b.startAt), Date.parse(b.endAt) + bufMs]);
  // Map keyed by start ms de-duplicates overlapping rule/exception windows.
  const out = new Map();

  /** Keep a candidate start if it survives every exclusion. */
  const consider = (startMs) => {
    // Respect the requested window and min notice.
    if (startMs < earliest || startMs + durMs > p.toMs) return;
    // The slot's own footprint includes its trailing buffer.
    const end = startMs + durMs;
    // A holiday/blocked window anywhere in the session kills the slot.
    if (blocked.some(([b1, b2]) => overlaps(startMs, end, b1, b2))) return;
    // Already-accepted sessions (plus buffer) make the provider unavailable.
    if (busy.some(([b1, b2]) => overlaps(startMs, end + bufMs, b1, b2))) return;
    // Survived: record it once.
    out.set(startMs, { startAt: new Date(startMs).toISOString(), endAt: new Date(end).toISOString() });
  };

  // Weekly rules: walk each calendar date in each rule's own zone.
  for (const rule of p.rules) {
    // A rule scoped to a different offering does not apply here.
    if (rule.offeringId && rule.offeringId !== p.offeringId) continue;
    // Step between candidate starts inside the window.
    const stepMs = (rule.slotIntervalMinutes ?? 30) * 60_000;
    // Start one local day early so a window straddling the UTC range edge
    // (e.g. late evening in UTC+5:30) is not missed; consider() trims.
    let date = localDate(p.fromMs - 86_400_000, rule.timezone);
    // Stop one local day past the end for the same reason.
    const lastDate = localDate(p.toMs + 86_400_000, rule.timezone);
    // Inclusive walk over local dates.
    while (date <= lastDate) {
      // Rule applies on this weekday and inside its effective range.
      const inRange = (!rule.effectiveFrom || date >= rule.effectiveFrom)
        && (!rule.effectiveUntil || date <= rule.effectiveUntil);
      if (inRange && isoWeekday(date) === rule.dayOfWeek) {
        // Window edges in UTC for THIS date (offset may differ per date).
        const winStart = zonedTimeToUtc(date, rule.startTime.slice(0, 5), rule.timezone);
        const winEnd = zonedTimeToUtc(date, rule.endTime.slice(0, 5), rule.timezone);
        // Skip a window whose edge falls in a DST gap rather than guess.
        if (winStart !== null && winEnd !== null) {
          // Candidates every step while the whole session fits the window.
          for (let s = winStart; s + durMs <= winEnd; s += stepMs) consider(s);
        }
      }
      // Next local date.
      date = nextDate(date);
    }
  }

  // EXTRA exceptions: one-off windows, stepped by the session length so a
  // single "extra Saturday morning" yields back-to-back sessions.
  for (const e of p.exceptions) {
    // BLOCKED was handled above as an exclusion.
    if (e.kind !== 'EXTRA') continue;
    // Absolute instants already; no zone maths.
    const [w1, w2] = [Date.parse(e.startAt), Date.parse(e.endAt)];
    // Back-to-back candidates that fit entirely inside the window.
    for (let s = w1; s + durMs <= w2; s += durMs + bufMs) consider(s);
  }

  // Chronological, which is the order a person scans a calendar in.
  return [...out.entries()].sort((a, b) => a[0] - b[0]).map(([, slot]) => slot);
}

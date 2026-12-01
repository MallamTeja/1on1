/**
 * backend/src/repositories/offeringRepository.memory.js — the test double for
 * offerings, availability and cancellation policy. Same functions, same return
 * shapes as ./offeringRepository.pg.js; selected by ./offeringRepository.js.
 *
 * Constraint emulation: where pg would raise a named constraint error, this
 * throws an Error carrying the same `code` + `constraint`, so the route's one
 * error mapper works for both stores and the hermetic tests exercise it.
 *
 * Atomicity: no function awaits between its check and its write, so Node's
 * single thread makes each one atomic — the property pg gets from SQL.
 */
// App-generated, time-ordered ids, same as the pg path (§3 of the data model).
import { uuidv7 } from '../db/uuidv7.js';

/** The seeded STANDARD policy, identical to migration 0030's INSERTs. */
export const DEFAULT_POLICY_ID = '00000000-0000-7000-8000-00000000c0de';
// One policy object; ids mimic the identity column (1..4) the seed produces.
const POLICIES = new Map([[DEFAULT_POLICY_ID, {
  id: DEFAULT_POLICY_ID, code: 'STANDARD', name: 'Standard cancellation policy', noShowRefundPct: 0,
  rules: [
    { id: 1, cancelledBy: 'REQUESTER', minHoursBefore: 3, feePercent: 10, label: 'More than 3 hours before: 10% fee, 90% refund' },
    { id: 2, cancelledBy: 'REQUESTER', minHoursBefore: 1, feePercent: 20, label: '1 to 3 hours before: 20% fee, 80% refund' },
    { id: 3, cancelledBy: 'REQUESTER', minHoursBefore: 0, feePercent: 50, label: 'Less than 1 hour before: 50% fee, 50% refund' },
    { id: 4, cancelledBy: 'PROVIDER',  minHoursBefore: 0, feePercent: 0,  label: 'Provider cancelled: 100% refund' },
  ],
}]]);

/** offeringId -> offering row. */
const offerings = new Map();
/** ruleId -> availability rule (with providerId). */
const rules = new Map();
/** exceptionId -> availability exception (with providerId). */
const exceptions = new Map();

/** Build an Error that looks like node-postgres's for a named constraint. */
function pgLikeError(code, constraint, message) {
  // Same three fields the route mapper reads off a real pg error.
  return Object.assign(new Error(message), { code, constraint });
}

/** Strictly increasing ISO timestamps, so ordering never ties. */
let lastMs = 0;
// Wall clock, nudged forward on a same-ms call.
const nowIso = () => new Date((lastMs = Math.max(Date.now(), lastMs + 1))).toISOString();

/** Detached copy, so callers can never mutate the stored row in place. */
const copy = (o) => (o ? structuredClone(o) : null);

/* ------------------------------------------------------------- offerings */

export async function createOffering(input) {
  // uq_offering_title: one title per provider.
  for (const o of offerings.values()) {
    if (o.providerId === input.providerId && o.title === input.title) {
      throw pgLikeError('23505', 'uq_offering_title', 'duplicate title');
    }
  }
  // Timestamps for both columns at once; same instant, as DEFAULT now() gives.
  const at = nowIso();
  // Defaults mirror migration 0030's column DEFAULTs.
  const row = {
    id: uuidv7(), status: 'DRAFT', cancellationPolicyId: DEFAULT_POLICY_ID,
    description: null, requirements: null, currency: 'INR', priceAmount: 0,
    maxParticipants: 1, minNoticeMinutes: 60, bufferAfterMinutes: 0,
    ...input, createdAt: at, updatedAt: at,
  };
  // Store, then hand back a copy.
  offerings.set(row.id, row);
  return copy(row);
}

export async function findOffering(id) {
  // Miss -> null, as in pg.
  return copy(offerings.get(id));
}

export async function updateOffering(id, patch) {
  // Missing row -> null; the route answers 404.
  const row = offerings.get(id);
  if (!row) return null;
  // Title uniqueness re-checked only when the title actually changes.
  if (patch.title !== undefined && patch.title !== row.title) {
    for (const o of offerings.values()) {
      if (o.id !== id && o.providerId === row.providerId && o.title === patch.title) {
        throw pgLikeError('23505', 'uq_offering_title', 'duplicate title');
      }
    }
  }
  // Only provided keys change (PATCH semantics).
  Object.assign(row, patch, { updatedAt: nowIso() });
  return copy(row);
}

/** Compare-and-set the status; null when the row is missing or not in `from`. */
export async function setOfferingStatus(id, from, to) {
  // Same predicate the pg UPDATE ... WHERE status = ANY($from) uses.
  const row = offerings.get(id);
  if (!row || !from.includes(row.status)) return null;
  // Move and stamp.
  Object.assign(row, { status: to, updatedAt: nowIso() });
  return copy(row);
}

/** Filtered page, newest first. Returns { rows, total }. */
export async function listOfferings({ providerId, statuses, q, priceMax, free, durationMin, durationMax, page, size }) {
  // Lower-cased once for a case-insensitive title match (pg uses ILIKE).
  const needle = q ? q.toLowerCase() : null;
  // Same predicates as the pg WHERE clause, in the same order.
  const all = [...offerings.values()].filter((o) =>
    (!providerId || o.providerId === providerId)
    && (!statuses || statuses.includes(o.status))
    && (!needle || o.title.toLowerCase().includes(needle))
    && (priceMax === undefined || o.priceAmount <= priceMax)
    && (free === undefined || (o.priceAmount === 0) === free)
    && (durationMin === undefined || o.durationMinutes >= durationMin)
    && (durationMax === undefined || o.durationMinutes <= durationMax));
  // Newest first; ids are UUIDv7 so they sort by creation time too.
  all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  // Page slice; total for the PageResponse envelope.
  return { rows: all.slice(page * size, page * size + size).map(copy), total: all.length };
}

/* ---------------------------------------------------------------- policy */

export async function findPolicy(id) {
  // Unknown id -> null; offerings always point at a seeded one here.
  return copy(POLICIES.get(id));
}

/* ---------------------------------------------------------- availability */

export async function listRules(providerId) {
  // Provider's active rules, ordered like a weekly calendar.
  return [...rules.values()]
    .filter((r) => r.providerId === providerId && r.isActive)
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || a.startTime.localeCompare(b.startTime))
    .map(copy);
}

/** Replace the provider's whole weekly set atomically. */
export async function replaceRules(providerId, next) {
  // Emulate ex_avail_no_overlap BEFORE touching state, so a rejected set
  // leaves the old rules intact (pg rolls the transaction back).
  for (let i = 0; i < next.length; i++) {
    for (let j = i + 1; j < next.length; j++) {
      const [a, b] = [next[i], next[j]];
      // Same equality columns as the GiST constraint (offering NULL = sentinel).
      const sameScope = a.dayOfWeek === b.dayOfWeek && a.timezone === b.timezone
        && (a.offeringId ?? null) === (b.offeringId ?? null);
      // "HH:MM" strings compare correctly as text; '[)' half-open overlap.
      if (sameScope && a.startTime < b.endTime && b.startTime < a.endTime) {
        throw pgLikeError('23P01', 'ex_avail_no_overlap', 'overlapping availability');
      }
    }
  }
  // Drop the old set...
  for (const [id, r] of rules) if (r.providerId === providerId) rules.delete(id);
  // ...and store the new one.
  for (const r of next) {
    const row = { id: uuidv7(), providerId, isActive: true, slotIntervalMinutes: 30, offeringId: null, effectiveFrom: null, effectiveUntil: null, ...r };
    rules.set(row.id, row);
  }
  // Read back through the one ordering.
  return listRules(providerId);
}

export async function listExceptions(providerId, fromIso = null, toIso = null) {
  // Optional window filter for slot generation; full list for the editor.
  return [...exceptions.values()]
    .filter((e) => e.providerId === providerId
      && (!fromIso || e.endAt > fromIso) && (!toIso || e.startAt < toIso))
    .sort((a, b) => (a.startAt < b.startAt ? -1 : 1))
    .map(copy);
}

export async function addException(providerId, { kind, startAt, endAt, reason }) {
  // Emulate ex_avail_exc_no_overlap: same kind may not overlap.
  for (const e of exceptions.values()) {
    if (e.providerId === providerId && e.kind === kind && startAt < e.endAt && e.startAt < endAt) {
      throw pgLikeError('23P01', 'ex_avail_exc_no_overlap', 'overlapping exception');
    }
  }
  // Normalised ISO already (route validated); store.
  const row = { id: uuidv7(), providerId, kind, startAt, endAt, reason: reason ?? null };
  exceptions.set(row.id, row);
  return copy(row);
}

export async function deleteException(providerId, id) {
  // Owner-scoped: someone else's id reads as "not found", never deletes.
  const e = exceptions.get(id);
  if (!e || e.providerId !== providerId) return false;
  // Gone.
  exceptions.delete(id);
  return true;
}

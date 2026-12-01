/**
 * backend/src/repositories/offeringRepository.pg.js — offerings, availability
 * and cancellation policy in PostgreSQL (migration 0030). Same functions and
 * return shapes as ./offeringRepository.memory.js.
 *
 * Every query is parameterised. Constraint errors (uq_offering_title,
 * ex_avail_no_overlap, ...) propagate unchanged; the route maps them by name.
 */
// Pool helpers: query for one-statement work, withTransaction for multi.
import { query, withTransaction } from '../db/pool.js';
// App-generated UUIDv7 ids (data model §3), never a column DEFAULT.
import { uuidv7 } from '../db/uuidv7.js';

// The seeded STANDARD policy id, also the column DEFAULT in migration 0030.
export const DEFAULT_POLICY_ID = '00000000-0000-7000-8000-00000000c0de';

// One column list for every offering read, so all reads map identically.
const OFFERING_COLUMNS = `
  id, provider_id, title, description, format, duration_minutes, price_amount,
  currency, max_participants, requirements, min_notice_minutes,
  buffer_after_minutes, status, cancellation_policy_id, created_at, updated_at`;

/** DB row -> the camelCase shape the memory store also returns. */
function toOffering(r) {
  // Null in, null out, so callers can map a miss without a branch.
  if (!r) return null;
  return {
    id: r.id, providerId: r.provider_id, title: r.title, description: r.description,
    format: r.format, durationMinutes: r.duration_minutes,
    // NUMERIC arrives as a string (exactness); the API speaks numbers.
    priceAmount: Number(r.price_amount),
    // CHAR(3) is blank-padded by definition; trim keeps 'INR' exact.
    currency: r.currency.trim(),
    maxParticipants: r.max_participants, requirements: r.requirements,
    minNoticeMinutes: r.min_notice_minutes, bufferAfterMinutes: r.buffer_after_minutes,
    status: r.status, cancellationPolicyId: r.cancellation_policy_id,
    // Date objects -> ISO, matching the memory store's strings.
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
  };
}

// camelCase field -> column, the ONLY columns a create/patch may write. An
// allowlist, so a stray request key can never reach SQL as an identifier.
const WRITABLE = {
  title: 'title', description: 'description', format: 'format',
  durationMinutes: 'duration_minutes', priceAmount: 'price_amount', currency: 'currency',
  maxParticipants: 'max_participants', requirements: 'requirements',
  minNoticeMinutes: 'min_notice_minutes', bufferAfterMinutes: 'buffer_after_minutes',
};

/* ------------------------------------------------------------- offerings */

export async function createOffering(input) {
  // Only known keys become columns; values always travel as parameters.
  const keys = Object.keys(input).filter((k) => WRITABLE[k]);
  // id and provider first, then whatever optional fields were supplied.
  const cols = ['id', 'provider_id', ...keys.map((k) => WRITABLE[k])];
  const vals = [uuidv7(), input.providerId, ...keys.map((k) => input[k])];
  // $1..$n placeholders matching vals one-for-one.
  const marks = vals.map((_, i) => `$${i + 1}`).join(', ');
  const { rows } = await query(
    `INSERT INTO session_offering (${cols.join(', ')}) VALUES (${marks}) RETURNING ${OFFERING_COLUMNS}`,
    vals
  );
  // The inserted row, with DB defaults filled in.
  return toOffering(rows[0]);
}

export async function findOffering(id) {
  // Single-row lookup by primary key.
  const { rows } = await query(`SELECT ${OFFERING_COLUMNS} FROM session_offering WHERE id = $1`, [id]);
  return toOffering(rows[0]);
}

export async function updateOffering(id, patch) {
  // Allowlisted keys only; nothing to set means just read it back.
  const keys = Object.keys(patch).filter((k) => WRITABLE[k]);
  if (keys.length === 0) return findOffering(id);
  // "col = $n" for each key; $1 is reserved for the id.
  const sets = keys.map((k, i) => `${WRITABLE[k]} = $${i + 2}`);
  const { rows } = await query(
    `UPDATE session_offering SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING ${OFFERING_COLUMNS}`,
    [id, ...keys.map((k) => patch[k])]
  );
  // Zero rows -> null -> 404 upstream.
  return toOffering(rows[0]);
}

export async function setOfferingStatus(id, from, to) {
  // Compare-and-set in one statement: two concurrent publish/archive calls
  // cannot both win, and a stale UI cannot move an ARCHIVED offering.
  const { rows } = await query(
    `UPDATE session_offering SET status = $3, updated_at = now()
      WHERE id = $1 AND status = ANY($2::varchar[]) RETURNING ${OFFERING_COLUMNS}`,
    [id, from, to]
  );
  return toOffering(rows[0]);
}

export async function listOfferings({ providerId, statuses, q, priceMax, free, durationMin, durationMax, page, size }) {
  // Predicates and params grown together so $n always lines up.
  const where = [];
  const params = [];
  // Helper: push a value and return its placeholder.
  const p = (v) => { params.push(v); return `$${params.length}`; };
  if (providerId) where.push(`provider_id = ${p(providerId)}`);
  if (statuses) where.push(`status = ANY(${p(statuses)}::varchar[])`);
  // Title only, case-insensitive, like the donor; % escaping via concat keeps
  // user input a parameter, never part of the pattern syntax around it.
  if (q) where.push(`title ILIKE '%' || ${p(q)} || '%'`);
  if (priceMax !== undefined) where.push(`price_amount <= ${p(priceMax)}`);
  if (free !== undefined) where.push(free ? 'price_amount = 0' : 'price_amount <> 0');
  if (durationMin !== undefined) where.push(`duration_minutes >= ${p(durationMin)}`);
  if (durationMax !== undefined) where.push(`duration_minutes <= ${p(durationMax)}`);
  // Empty filter -> match everything.
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  // Total via a window function: one round trip for page + count.
  const { rows } = await query(
    `SELECT ${OFFERING_COLUMNS}, count(*) OVER () AS total_count
       FROM session_offering ${clause}
      ORDER BY created_at DESC, id DESC
      LIMIT ${p(size)} OFFSET ${p(page * size)}`,
    params
  );
  // ponytail: OFFSET paging; the data model prefers keyset, switch when a
  // provider has hundreds of offerings (today: a handful each).
  return { rows: rows.map(toOffering), total: rows[0] ? Number(rows[0].total_count) : 0 };
}

/* ---------------------------------------------------------------- policy */

export async function findPolicy(id) {
  // Policy plus its rules in two cheap PK/FK lookups.
  const { rows: [policy] } = await query(
    `SELECT id, code, name, no_show_refund_pct FROM cancellation_policy WHERE id = $1`, [id]
  );
  if (!policy) return null;
  const { rows } = await query(
    `SELECT id, cancelled_by, min_hours_before, fee_percent, label
       FROM cancellation_policy_rule WHERE policy_id = $1 ORDER BY cancelled_by, min_hours_before DESC`,
    [id]
  );
  // NUMERICs -> numbers; bigint id -> number (small identity values).
  return {
    id: policy.id, code: policy.code, name: policy.name,
    noShowRefundPct: Number(policy.no_show_refund_pct),
    rules: rows.map((r) => ({
      id: Number(r.id), cancelledBy: r.cancelled_by, minHoursBefore: Number(r.min_hours_before),
      feePercent: Number(r.fee_percent), label: r.label,
    })),
  };
}

/* ---------------------------------------------------------- availability */

/** Rule row -> API shape. TIME arrives as "HH:MM:SS"; the API speaks "HH:MM". */
const toRule = (r) => ({
  id: r.id, providerId: r.provider_id, offeringId: r.offering_id, dayOfWeek: r.day_of_week,
  startTime: r.start_time.slice(0, 5), endTime: r.end_time.slice(0, 5), timezone: r.timezone,
  slotIntervalMinutes: r.slot_interval_minutes, isActive: r.is_active,
  // DATE comes back as a JS Date at local midnight unless typed; ::text below
  // keeps it a plain "YYYY-MM-DD" with no zone drift.
  effectiveFrom: r.effective_from, effectiveUntil: r.effective_until,
});

const RULE_COLUMNS = `id, provider_id, offering_id, day_of_week, start_time::text AS start_time,
  end_time::text AS end_time, timezone, slot_interval_minutes, is_active,
  effective_from::text AS effective_from, effective_until::text AS effective_until`;

export async function listRules(providerId) {
  // Active rules in calendar order (the ix_avail_provider_day index).
  const { rows } = await query(
    `SELECT ${RULE_COLUMNS} FROM availability_rule
      WHERE provider_id = $1 AND is_active ORDER BY day_of_week, start_time`,
    [providerId]
  );
  return rows.map(toRule);
}

export async function replaceRules(providerId, next) {
  // Delete + insert in ONE transaction: an overlap (23P01) rolls the whole
  // replacement back, so the provider never ends up with half a week.
  await withTransaction(async (client) => {
    // Hard delete: rules have no history value, and is_active stays for a
    // future "pause availability" toggle.
    await client.query(`DELETE FROM availability_rule WHERE provider_id = $1`, [providerId]);
    for (const r of next) {
      // effective_from omitted -> CURRENT_DATE default; fine for weekly rules.
      await client.query(
        `INSERT INTO availability_rule
           (id, provider_id, offering_id, day_of_week, start_time, end_time, timezone, slot_interval_minutes)
         VALUES ($1, $2, $3, $4, $5::time, $6::time, $7, $8)`,
        [uuidv7(), providerId, r.offeringId ?? null, r.dayOfWeek, r.startTime, r.endTime, r.timezone, r.slotIntervalMinutes ?? 30]
      );
    }
  });
  // Read back through the one mapper.
  return listRules(providerId);
}

/** Exception row -> API shape. */
const toException = (r) => ({
  id: r.id, providerId: r.provider_id, kind: r.exception_kind,
  startAt: r.start_at.toISOString(), endAt: r.end_at.toISOString(), reason: r.reason,
});

export async function listExceptions(providerId, fromIso = null, toIso = null) {
  // Optional overlap window: NULL bounds disable themselves in SQL.
  const { rows } = await query(
    `SELECT id, provider_id, exception_kind, start_at, end_at, reason FROM availability_exception
      WHERE provider_id = $1
        AND ($2::timestamptz IS NULL OR end_at > $2)
        AND ($3::timestamptz IS NULL OR start_at < $3)
      ORDER BY start_at`,
    [providerId, fromIso, toIso]
  );
  return rows.map(toException);
}

export async function addException(providerId, { kind, startAt, endAt, reason }) {
  // ex_avail_exc_no_overlap rejects same-kind overlaps (23P01 -> 409).
  const { rows } = await query(
    `INSERT INTO availability_exception (id, provider_id, exception_kind, start_at, end_at, reason)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, provider_id, exception_kind, start_at, end_at, reason`,
    [uuidv7(), providerId, kind, startAt, endAt, reason ?? null]
  );
  return toException(rows[0]);
}

export async function deleteException(providerId, id) {
  // provider_id in the WHERE makes it owner-only without a separate read.
  const { rowCount } = await query(
    `DELETE FROM availability_exception WHERE id = $1 AND provider_id = $2`, [id, providerId]
  );
  return rowCount > 0;
}

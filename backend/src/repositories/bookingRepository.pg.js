/**
 * backend/src/repositories/bookingRepository.pg.js — bookings in PostgreSQL
 * (migration 0030). Same API and shapes as ./bookingRepository.memory.js.
 *
 * THE RACE GUARANTEE LIVES IN THE SCHEMA, NOT HERE. transition() just writes;
 * if two accepts for overlapping windows race, the second UPDATE raises
 * 23P01 (ex_booking_provider_no_overlap) inside its transaction, the whole
 * transition rolls back, and the route answers 409. No app-level check, lock
 * or retry is needed or wanted (data model §7.1).
 */
// query for reads, withTransaction for every multi-row write.
import { query, withTransaction } from '../db/pool.js';
// App-generated UUIDv7 ids.
import { uuidv7 } from '../db/uuidv7.js';

// Every booking read selects the same columns so one mapper serves all.
const BOOKING_COLUMNS = `
  b.id, b.offering_id, b.provider_id, b.requester_id, b.status,
  b.scheduled_start_at, b.scheduled_end_at, b.title_snapshot, b.duration_minutes,
  b.price_amount, b.currency, b.max_participants, b.cancellation_policy_id,
  b.seats_taken, b.requester_note, b.provider_note,
  b.proposed_start_at, b.proposed_end_at, b.proposed_by,
  b.reschedule_count, b.requested_at, b.accepted_at, b.rejected_at, b.started_at,
  b.ended_at, b.cancelled_at, b.created_at, b.updated_at`;

/** Nullable timestamptz -> ISO string or null. */
const iso = (d) => (d ? d.toISOString() : null);

/** session_booking row -> the camelCase row the memory store returns. */
function toBooking(r) {
  return {
    id: r.id, offeringId: r.offering_id, providerId: r.provider_id, requesterId: r.requester_id,
    status: r.status, scheduledStartAt: iso(r.scheduled_start_at), scheduledEndAt: iso(r.scheduled_end_at),
    titleSnapshot: r.title_snapshot, durationMinutes: r.duration_minutes,
    // NUMERIC string -> number; CHAR(3) padding trimmed.
    priceAmount: Number(r.price_amount), currency: r.currency.trim(),
    maxParticipants: r.max_participants, cancellationPolicyId: r.cancellation_policy_id,
    seatsTaken: r.seats_taken, requesterNote: r.requester_note, providerNote: r.provider_note,
    rescheduleCount: r.reschedule_count,
    // Pending reschedule proposal (null when none); scheduled* stay agreed.
    proposedStartAt: iso(r.proposed_start_at), proposedEndAt: iso(r.proposed_end_at), proposedBy: r.proposed_by,
    requestedAt: iso(r.requested_at), acceptedAt: iso(r.accepted_at), rejectedAt: iso(r.rejected_at),
    startedAt: iso(r.started_at), endedAt: iso(r.ended_at), cancelledAt: iso(r.cancelled_at),
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  };
}

/** Attach slots, payment and cancellation to booking rows (3 batched queries). */
async function hydrate(rows, db = { query }) {
  // Nothing to attach to.
  if (rows.length === 0) return [];
  // One id array drives all three lookups (ANY($1) instead of N queries).
  const ids = rows.map((r) => r.id);
  const [slots, payments, cancels, pending] = await Promise.all([
    db.query(`SELECT id, booking_id, start_at, end_at, priority, chosen FROM booking_preferred_slot
               WHERE booking_id = ANY($1::uuid[]) ORDER BY priority`, [ids]),
    db.query(`SELECT id, booking_id, payer_id, payee_id, amount, currency, status, method,
                     refunded_amount, paid_at, created_at FROM payment
               WHERE booking_id = ANY($1::uuid[]) ORDER BY created_at`, [ids]),
    db.query(`SELECT booking_id, cancelled_by, actor_role, cancelled_at, hours_before, original_amount,
                     fee_amount, refund_amount, currency, rule_label, reason FROM booking_cancellation
               WHERE booking_id = ANY($1::uuid[])`, [ids]),
    // Claimed-but-unverified refunds (no-show), summed per payment.
    db.query(`SELECT r.payment_id, sum(r.amount) AS amount FROM refund r
                JOIN payment p ON p.id = r.payment_id
               WHERE p.booking_id = ANY($1::uuid[]) AND r.status = 'PENDING'
               GROUP BY r.payment_id`, [ids]),
  ]);
  // Fold each child list into its booking.
  return rows.map((r) => ({
    ...toBooking(r),
    slots: slots.rows.filter((s) => s.booking_id === r.id).map((s) => ({
      id: s.id, startAt: iso(s.start_at), endAt: iso(s.end_at), priority: s.priority, chosen: s.chosen,
    })),
    // Latest payment row is the live one (uq_payment_live allows one).
    payment: (() => {
      const p = payments.rows.filter((x) => x.booking_id === r.id).at(-1);
      return p ? {
        id: p.id, bookingId: p.booking_id, payerId: p.payer_id, payeeId: p.payee_id,
        amount: Number(p.amount), currency: p.currency.trim(), status: p.status, method: p.method,
        refundedAmount: Number(p.refunded_amount), paidAt: iso(p.paid_at), createdAt: iso(p.created_at),
        // 0 when nothing is awaiting verification.
        pendingRefundAmount: Number(pending.rows.find((x) => x.payment_id === p.id)?.amount ?? 0),
      } : null;
    })(),
    // At most one (PK = booking_id).
    cancellation: (() => {
      const c = cancels.rows.find((x) => x.booking_id === r.id);
      return c ? {
        cancelledBy: c.cancelled_by, actorRole: c.actor_role, cancelledAt: iso(c.cancelled_at),
        hoursBefore: Number(c.hours_before), originalAmount: Number(c.original_amount),
        feeAmount: Number(c.fee_amount), refundAmount: Number(c.refund_amount),
        currency: c.currency.trim(), ruleLabel: c.rule_label, reason: c.reason,
      } : null;
    })(),
  }));
}

export async function createBooking({ booking, slots, payment, history }) {
  // Booking id minted here so slots/payment/history can reference it in the
  // same transaction before the row is visible to anyone else.
  const id = uuidv7();
  await withTransaction(async (client) => {
    // The booking itself; uq_booking_live_request may raise 23505 here.
    await client.query(
      `INSERT INTO session_booking
         (id, offering_id, provider_id, requester_id, scheduled_start_at, scheduled_end_at,
          title_snapshot, duration_minutes, price_amount, currency, max_participants,
          cancellation_policy_id, requester_note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [id, booking.offeringId, booking.providerId, booking.requesterId, booking.scheduledStartAt,
        booking.scheduledEndAt, booking.titleSnapshot, booking.durationMinutes, booking.priceAmount,
        booking.currency, booking.maxParticipants, booking.cancellationPolicyId, booking.requesterNote ?? null]
    );
    // Preferred slots, ranked.
    for (const s of slots) {
      await client.query(
        `INSERT INTO booking_preferred_slot (id, booking_id, start_at, end_at, priority) VALUES ($1,$2,$3,$4,$5)`,
        [uuidv7(), id, s.startAt, s.endAt, s.priority]
      );
    }
    // Mock payment row, written with the booking or not at all.
    if (payment) {
      await client.query(
        `INSERT INTO payment (id, booking_id, payer_id, payee_id, amount, currency, status, method, idempotency_key, paid_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [uuidv7(), id, payment.payerId, payment.payeeId, payment.amount, payment.currency,
          payment.status, payment.method, `booking:${id}`, payment.paidAt]
      );
    }
    // null -> REQUESTED history row.
    await client.query(
      `INSERT INTO booking_status_history (booking_id, from_status, to_status, actor_id, actor_role, reason)
       VALUES ($1, NULL, 'REQUESTED', $2, $3, $4)`,
      [id, history.actorId, history.actorRole, history.reason ?? null]
    );
  });
  // Read back fully hydrated, after commit.
  return findBooking(id);
}

export async function findBooking(id) {
  // PK lookup, then children.
  const { rows } = await query(`SELECT ${BOOKING_COLUMNS} FROM session_booking b WHERE b.id = $1`, [id]);
  return (await hydrate(rows))[0] ?? null;
}

export async function listBookings({ userId, role, status, page, size }) {
  // Column name comes from a two-value switch, never from input.
  const side = role === 'provider' ? 'b.provider_id' : 'b.requester_id';
  // Count in the same statement via a window function.
  const { rows } = await query(
    `SELECT ${BOOKING_COLUMNS}, count(*) OVER () AS total_count
       FROM session_booking b
      WHERE ${side} = $1 AND ($2::varchar IS NULL OR b.status = $2)
      ORDER BY b.scheduled_start_at DESC, b.id DESC
      LIMIT $3 OFFSET $4`,
    [userId, status ?? null, size, page * size]
  );
  return { rows: await hydrate(rows), total: rows[0] ? Number(rows[0].total_count) : 0 };
}

export async function busyWindows(providerId, fromIso, toIso) {
  // Same live set the exclusion constraint guards; served by ix_booking_provider_time.
  const { rows } = await query(
    `SELECT scheduled_start_at, scheduled_end_at FROM session_booking
      WHERE provider_id = $1 AND status IN ('ACCEPTED','RESCHEDULED','IN_PROGRESS')
        AND scheduled_end_at > $2 AND scheduled_start_at < $3`,
    [providerId, fromIso, toIso]
  );
  return rows.map((r) => ({ startAt: iso(r.scheduled_start_at), endAt: iso(r.scheduled_end_at) }));
}

export async function countForOffering(offeringId) {
  // ix_booking_offering serves this.
  const { rows } = await query(`SELECT count(*)::int AS n FROM session_booking WHERE offering_id = $1`, [offeringId]);
  return rows[0].n;
}

export async function lastTransitionTo(id, toStatus) {
  // Newest first; ix_status_history_booking covers (booking_id, created_at).
  const { rows } = await query(
    `SELECT actor_id, actor_role, created_at FROM booking_status_history
      WHERE booking_id = $1 AND to_status = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [id, toStatus]
  );
  return rows[0] ? { actorId: rows[0].actor_id, actorRole: rows[0].actor_role } : null;
}

// camelCase -> column for the milestone fields a transition may set.
// Allowlist: no request key can become an SQL identifier.
const SETTABLE = {
  scheduledStartAt: 'scheduled_start_at', scheduledEndAt: 'scheduled_end_at',
  acceptedAt: 'accepted_at', rejectedAt: 'rejected_at', startedAt: 'started_at',
  endedAt: 'ended_at', cancelledAt: 'cancelled_at', providerNote: 'provider_note',
  // The reschedule proposal: set on propose, cleared (null) on confirm/decline.
  proposedStartAt: 'proposed_start_at', proposedEndAt: 'proposed_end_at', proposedBy: 'proposed_by',
};

export async function transition(t) {
  // One transaction: status, slot, history, cancellation and refund commit
  // together or not at all (PRD §11: history written with the transition).
  const moved = await withTransaction(async (client) => {
    // Build "col = $n" for the allowlisted milestone fields.
    const keys = Object.keys(t.set ?? {}).filter((k) => SETTABLE[k]);
    // $1 id, $2 from, $3 to; milestone values from $4.
    const sets = keys.map((k, i) => `${SETTABLE[k]} = $${i + 4}`);
    // Compare-and-set on status: a concurrent transition that got there first
    // leaves zero rows here -> null -> 409. The exclusion constraints fire on
    // this same statement when entering a live status.
    const { rowCount } = await client.query(
      `UPDATE session_booking
          SET status = $3, updated_at = now()
              ${sets.length ? `, ${sets.join(', ')}` : ''}
              ${t.incrementReschedule ? ', reschedule_count = reschedule_count + 1' : ''}
        WHERE id = $1 AND status = $2`,
      [t.id, t.from, t.to, ...keys.map((k) => t.set[k])]
    );
    // Lost the compare-and-set: nothing else may be written.
    if (rowCount === 0) return false;
    if (t.chosenSlotId) {
      // Scoped to this booking, so a slot id from another booking matches nothing.
      const r = await client.query(
        `UPDATE booking_preferred_slot SET chosen = TRUE WHERE id = $1 AND booking_id = $2`,
        [t.chosenSlotId, t.id]
      );
      // Unknown slot: undo the whole transition rather than accept a wrong time.
      if (r.rowCount === 0) throw Object.assign(new Error('slot not in booking'), { code: 'SLOT_NOT_FOUND' });
    }
    // The audit row, same transaction.
    await client.query(
      `INSERT INTO booking_status_history (booking_id, from_status, to_status, actor_id, actor_role, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [t.id, t.from, t.to, t.history.actorId, t.history.actorRole, t.history.reason ?? null]
    );
    if (t.cancellation) {
      // PRD §15 store list; ck_cancel_money re-checks fee + refund = original.
      const c = t.cancellation;
      await client.query(
        `INSERT INTO booking_cancellation
           (booking_id, cancelled_by, actor_role, hours_before, original_amount, fee_amount,
            refund_amount, currency, policy_id, rule_id, rule_label, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [t.id, c.cancelledBy, c.actorRole, c.hoursBefore, c.originalAmount, c.feeAmount,
          c.refundAmount, c.currency, c.policyId, c.ruleId, c.ruleLabel, c.reason ?? null]
      );
    }
    if (t.refund) {
      // Simulated refund row + payment update, both inside the transition.
      const f = t.refund;
      await client.query(
        `INSERT INTO refund (id, payment_id, amount, currency, reason, status, processed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [uuidv7(), f.paymentId, f.amount, f.currency, f.reason, f.refundStatus, f.processedAt]
      );
      // A PENDING refund (unverified no-show claim) moves no money yet: the
      // payment stays as it is until the claim is verified and settled.
      if (f.refundStatus === 'COMPLETED') {
        await client.query(
          `UPDATE payment SET status = $2, refunded_amount = $3, updated_at = now() WHERE id = $1`,
          [f.paymentId, f.paymentStatus, f.refundedAmount]
        );
      }
    }
    // Everything written.
    return true;
  }).catch((err) => {
    // A bad slot id reads like "not in that state" to the caller: null.
    if (err.code === 'SLOT_NOT_FOUND') return false;
    // Constraint violations (23P01 etc.) propagate for the route to map.
    throw err;
  });
  // Committed -> fresh read; lost -> null.
  return moved ? findBooking(t.id) : null;
}

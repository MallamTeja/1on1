/**
 * backend/src/repositories/meetingRepository.pg.js — meetings and chat in SQL.
 * Tables from migration 0050; participants come from the joined booking.
 */
// Shared pool helper, read-only.
import { query } from '../db/pool.js';
// Node-side UUIDv7 ids.
import { uuidv7 } from '../db/uuidv7.js';

/** ISO string from a pg Date (or pass-through), null-safe. */
const iso = (d) => (d instanceof Date ? d.toISOString() : d ?? null);

/** Insert-or-get the booking's room. Race-free via uq_meeting_booking. */
export async function createForBooking(bookingId) {
  // ON CONFLICT on the unique booking_id: a second caller inserts nothing.
  await query(
    `INSERT INTO meeting (id, booking_id) VALUES ($1, $2) ON CONFLICT (booking_id) DO NOTHING`,
    [uuidv7(), bookingId]
  );
  // Read back whichever row won (ours or a concurrent caller's).
  const { rows } = await query(`SELECT id FROM meeting WHERE booking_id = $1`, [bookingId]);
  // The stable answer for this booking, first call or tenth.
  return rows[0].id;
}

/** A meeting with the booking fields the authz and UI need. */
export async function findMeeting(id) {
  // JOIN so "who may join" is read from the booking in the same query.
  const { rows } = await query(
    `SELECT m.id, m.booking_id, m.status, m.started_at, m.ended_at,
            b.requester_id, b.provider_id, b.scheduled_start_at, b.scheduled_end_at, b.status AS booking_status
       FROM meeting m JOIN session_booking b ON b.id = m.booking_id
      WHERE m.id = $1`,
    [id]
  );
  // null on miss; the route answers 404.
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id, bookingId: r.booking_id, status: r.status,
    requesterId: r.requester_id, providerId: r.provider_id, bookingStatus: r.booking_status,
    scheduledStartAt: iso(r.scheduled_start_at), scheduledEndAt: iso(r.scheduled_end_at),
    startedAt: iso(r.started_at), endedAt: iso(r.ended_at),
  };
}

/** First join flips SCHEDULED -> ACTIVE; later joins change nothing. */
export async function markActive(id) {
  // The status guard makes it idempotent and never reopens an ENDED room.
  await query(`UPDATE meeting SET status = 'ACTIVE', started_at = now() WHERE id = $1 AND status = 'SCHEDULED'`, [id]);
}

/** Row -> the donor's MeetingChatMessage wire shape (text/sentAt), plus senderName. */
function toMessage(r) {
  return {
    id: r.id, meetingId: r.meeting_id, senderId: r.sender_id, senderName: r.sender_name ?? null,
    text: r.body, sentAt: iso(r.created_at),
    // Internal µs keyset key; stripped by the route.
    cursorTs: r.cursor_ts,
  };
}

/** Shared SELECT: live sender name via JOIN, µs cursor like the feed. */
const MESSAGE_SELECT = `
  SELECT mm.id, mm.meeting_id, mm.sender_id, mm.body, mm.created_at,
         to_char(mm.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
         a.full_name AS sender_name
    FROM meeting_message mm
    LEFT JOIN app_user a ON a.id = mm.sender_id
`;

/** Persist one chat line and return it in the wire shape. */
export async function addMessage({ meetingId, senderId, body }) {
  // Id first, so the read-back needs no RETURNING join.
  const id = uuidv7();
  // ck_meeting_message_body backs up the handler's length check.
  await query(`INSERT INTO meeting_message (id, meeting_id, sender_id, body) VALUES ($1, $2, $3, $4)`, [id, meetingId, senderId, body]);
  // Same shape as history rows.
  const { rows } = await query(`${MESSAGE_SELECT} WHERE mm.id = $1`, [id]);
  return toMessage(rows[0]);
}

/** One keyset page of history, newest first. */
export async function listMessages({ meetingId, cursor, limit }) {
  // $1 meeting.
  const params = [meetingId];
  let where = 'mm.meeting_id = $1';
  // Strictly older than the cursor.
  if (cursor) { params.push(cursor.ts, cursor.id); where += ' AND (mm.created_at, mm.id) < ($2::timestamptz, $3::uuid)'; }
  // limit+1 probe for hasNext.
  params.push(limit + 1);
  const { rows } = await query(
    `${MESSAGE_SELECT} WHERE ${where} ORDER BY mm.created_at DESC, mm.id DESC LIMIT $${params.length}`,
    params
  );
  const page = rows.slice(0, limit).map(toMessage);
  const last = page[page.length - 1];
  return { content: page, next: rows.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

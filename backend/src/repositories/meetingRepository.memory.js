/**
 * backend/src/repositories/meetingRepository.memory.js — IN-MEMORY DOUBLE.
 * Same behaviour as the pg store; bookings are read through peer 1's facade
 * (read-only), mirroring pg's JOIN on session_booking.
 */
// Time-ordered ids, as in pg.
import { uuidv7 } from '../db/uuidv7.js';
// Booking lookup (memory store under test) — read-only use of peer 1's facade.
import { findBooking } from './bookingRepository.js';
// Live sender names, mirroring pg's JOIN on app_user.
import { findProfile } from './profileRepository.memory.js';

/** meetingId -> meeting row. */
const meetings = new Map();
/** bookingId -> meetingId: the stand-in for uq_meeting_booking. */
const byBooking = new Map();
/** messageId -> chat row. */
const messages = new Map();

/** Monotonic ms clock: distinct, ordered timestamps for keyset tests. */
let lastMs = 0;
function nowIso() {
  // Never repeat, never go backwards.
  lastMs = Math.max(Date.now(), lastMs + 1);
  return new Date(lastMs).toISOString();
}

/** Insert-or-get; the Map check + set has no await between, so no race. */
export async function createForBooking(bookingId) {
  // Existing room for this booking: same id every time.
  const existing = byBooking.get(bookingId);
  if (existing) return existing;
  // New room.
  const id = uuidv7();
  meetings.set(id, { id, bookingId, status: 'SCHEDULED', startedAt: null, endedAt: null });
  byBooking.set(bookingId, id);
  return id;
}

/** Meeting + booking participant fields, like pg's JOIN. */
export async function findMeeting(id) {
  const m = meetings.get(id);
  if (!m) return null;
  // The booking is the source of truth for who may join.
  const b = await findBooking(m.bookingId);
  if (!b) return null;
  return {
    ...m, requesterId: b.requesterId, providerId: b.providerId, bookingStatus: b.status,
    scheduledStartAt: b.scheduledStartAt, scheduledEndAt: b.scheduledEndAt,
  };
}

/** SCHEDULED -> ACTIVE on first join only. */
export async function markActive(id) {
  const m = meetings.get(id);
  if (m && m.status === 'SCHEDULED') { m.status = 'ACTIVE'; m.startedAt = nowIso(); }
}

/** Stored row -> ChatMessage with the live sender name. */
async function toMessage(r) {
  const sender = r.senderId ? await findProfile(r.senderId) : null;
  return { id: r.id, meetingId: r.meetingId, senderId: r.senderId, senderName: sender?.fullName ?? null, text: r.body, sentAt: r.createdAt, cursorTs: r.createdAt };
}

/** Persist one chat line. */
export async function addMessage({ meetingId, senderId, body }) {
  const r = { id: uuidv7(), meetingId, senderId, body, createdAt: nowIso() };
  messages.set(r.id, r);
  return toMessage(r);
}

/** Keyset page, newest first. */
export async function listMessages({ meetingId, cursor, limit }) {
  const rows = [...messages.values()].filter((r) => r.meetingId === meetingId &&
    (!cursor || r.createdAt < cursor.ts || (r.createdAt === cursor.ts && r.id < cursor.id)));
  // (created_at DESC, id DESC).
  rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1));
  const page = await Promise.all(rows.slice(0, limit).map(toMessage));
  const last = page[page.length - 1];
  return { content: page, next: rows.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

// Never ship a heap store.
if (process.env.NODE_ENV === 'production') {
  throw new Error('meetingRepository.memory.js must not load in production; set USER_REPOSITORY=pg.');
}

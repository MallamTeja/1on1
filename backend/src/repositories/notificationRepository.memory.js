/**
 * backend/src/repositories/notificationRepository.memory.js — IN-MEMORY DOUBLE.
 *
 * Same behaviour as the pg store through the HTTP API, including the unread
 * dedupe and keyset order, so `node --test` needs no database.
 */
// Time-ordered ids, as in pg.
import { uuidv7 } from '../db/uuidv7.js';
// Live actor names, mirroring pg's JOIN on app_user.
import { findProfile } from './profileRepository.memory.js';
// Live post excerpts, mirroring pg's JOIN on post (memory twin, scoped read).
import { findVisiblePost } from './postRepository.memory.js';

/** id -> stored notification. */
const rows = new Map();

/** Monotonic ms clock so two inserts in one ms still order deterministically. */
let lastMs = 0;
// Strictly increasing ISO timestamps.
function nowIso() {
  // Never repeat, never go backwards.
  lastMs = Math.max(Date.now(), lastMs + 1);
  // Fixed-width ISO: string order == time order.
  return new Date(lastMs).toISOString();
}

/** The dedupe key — pg's uq_notification_unread_dedupe columns. */
function dedupeKey(n) {
  // null and undefined both stringify alike, matching NULLS NOT DISTINCT.
  return [n.recipientId, n.type, n.entityType ?? '', n.entityId ?? '', n.actorId ?? ''].join('|');
}

/** Stored row -> NotificationResponse, with live joins like pg. */
async function toNotification(n) {
  // Actor card, if the account exists.
  const actor = n.actorId ? await findProfile(n.actorId) : null;
  // Post excerpt only for POST pointers to a live post. The recipient of a
  // post notification is the post's author, so reading it as them is right.
  const post = n.entityType === 'POST' ? await findVisiblePost(n.entityId, n.recipientId) : null;
  // Same optional keys as pg's payload.
  const payload = {};
  if (actor) { payload.actorName = actor.fullName; payload.actorUsername = actor.username; }
  if (post?.body) payload.postExcerpt = post.body.slice(0, 140);
  return {
    id: n.id, notificationType: n.type, actorId: n.actorId, entityType: n.entityType,
    entityId: n.entityId, payload, read: n.readAt !== null, readAt: n.readAt, createdAt: n.createdAt,
    // Internal keyset field, stripped by the route.
    cursorTs: n.createdAt,
  };
}

/** Insert unless an identical UNREAD row exists. */
export async function insertNotification({ recipientId, actorId, type, entityType, entityId }) {
  // Candidate row.
  const n = { id: uuidv7(), recipientId, actorId, type, entityType, entityId, readAt: null, createdAt: nowIso() };
  // The partial-unique-index rule: only unread rows participate.
  const key = dedupeKey(n);
  for (const existing of rows.values()) if (existing.readAt === null && dedupeKey(existing) === key) return false;
  // Stored.
  rows.set(n.id, n);
  return true;
}

/** Keyset page, newest first, scoped to the recipient. */
export async function listNotifications({ recipientId, cursor, limit }) {
  // Ownership filter + cursor, as in pg's WHERE.
  const mine = [...rows.values()].filter((n) => n.recipientId === recipientId &&
    (!cursor || n.createdAt < cursor.ts || (n.createdAt === cursor.ts && n.id < cursor.id)));
  // (created_at DESC, id DESC).
  mine.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1));
  // The page.
  const page = await Promise.all(mine.slice(0, limit).map(toNotification));
  // Cursor from the last row shown.
  const last = page[page.length - 1];
  return { content: page, next: mine.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

/** Unread count for the bell. */
export async function unreadCount(recipientId) {
  // Linear scan; a test store is small.
  let count = 0;
  for (const n of rows.values()) if (n.recipientId === recipientId && n.readAt === null) count++;
  return count;
}

/** Mark one read if it is the recipient's; null otherwise (route -> 404). */
export async function markRead(recipientId, id) {
  // Ownership check is part of the lookup, as in pg's WHERE.
  const n = rows.get(id);
  if (!n || n.recipientId !== recipientId) return null;
  // Keep the first read time on repeats (pg's COALESCE).
  if (n.readAt === null) n.readAt = nowIso();
  return toNotification(n);
}

/** Mark one type+entity read for the recipient (pg's WHERE); returns how many flipped. */
export async function markEntityRead({ recipientId, type, entityType, entityId }) {
  // One timestamp for the batch, like one UPDATE.
  const at = nowIso();
  let count = 0;
  // Field names as stored by insertNotification in this double.
  for (const n of rows.values()) {
    if (n.recipientId === recipientId && n.type === type && n.entityType === entityType && n.entityId === entityId && n.readAt === null) { n.readAt = at; count++; }
  }
  return count;
}

/** Mark all unread read; returns how many flipped. */
export async function markAllRead(recipientId) {
  // One timestamp for the whole batch, like one UPDATE statement.
  const at = nowIso();
  let count = 0;
  for (const n of rows.values()) if (n.recipientId === recipientId && n.readAt === null) { n.readAt = at; count++; }
  return count;
}

// Same production refusal as every memory double.
if (process.env.NODE_ENV === 'production') {
  // Fails the import graph at boot.
  throw new Error('notificationRepository.memory.js must not load in production; set USER_REPOSITORY=pg.');
}

/**
 * backend/src/repositories/messageRepository.memory.js — IN-MEMORY DOUBLE.
 * Same behaviour and wire shapes as the pg store, for hermetic tests.
 */
// Time-ordered ids, as in pg.
import { uuidv7 } from '../db/uuidv7.js';
// Live names for the inbox, mirroring pg's JOIN on app_user.
import { findProfile } from './profileRepository.memory.js';

/** conversationId -> { id, userLowId, userHighId, lowLastReadAt, highLastReadAt, lastMessageAt } */
const conversations = new Map();
/** "low|high" -> conversationId: the stand-in for uq_conversation_pair. */
const byPair = new Map();
/** messageId -> { id, conversationId, senderId, body, createdAt } */
const messages = new Map();

/** Monotonic ms clock: distinct, ordered timestamps for keyset tests. */
let lastMs = 0;
function nowIso() {
  // Never repeat, never go backwards.
  lastMs = Math.max(Date.now(), lastMs + 1);
  return new Date(lastMs).toISOString();
}
/** ISO strings of equal length compare correctly as strings; null is "never". */
const maxIso = (a, b) => (a === null ? b : b === null ? a : a > b ? a : b);
/** (ts, id) DESC comparator shared by both lists. */
const desc = (aTs, aId, bTs, bId) => (aTs < bTs ? 1 : aTs > bTs ? -1 : aId < bId ? 1 : -1);
/** Strictly-before-the-cursor test for (ts, id) DESC keyset. */
const before = (ts, id, cursor) => !cursor || ts < cursor.ts || (ts === cursor.ts && id < cursor.id);

/** Insert-or-get; Map check + set with no await between, so no race. */
export async function getOrCreateConversation(userA, userB) {
  // Canonical order, as pg's CHECK requires.
  const [low, high] = userA < userB ? [userA, userB] : [userB, userA];
  const key = `${low}|${high}`;
  // Either direction finds the same row.
  const existing = byPair.get(key);
  if (existing) return existing;
  const id = uuidv7();
  conversations.set(id, { id, userLowId: low, userHighId: high, lowLastReadAt: null, highLastReadAt: null, lastMessageAt: null });
  byPair.set(key, id);
  return id;
}

/** Pair + activity, like pg's SELECT. */
export async function findConversation(id) {
  const c = conversations.get(id);
  // Copy only the public fields; read pointers stay internal.
  return c ? { id: c.id, userLowId: c.userLowId, userHighId: c.userHighId, lastMessageAt: c.lastMessageAt } : null;
}

/** Stored row -> wire shape. */
const toMessage = (r) => ({ id: r.id, conversationId: r.conversationId, senderId: r.senderId, text: r.body, sentAt: r.createdAt, cursorTs: r.createdAt });

/** Persist, bump inbox order, advance the sender's pointer (pg's CTE). */
export async function addMessage({ conversationId, senderId, body }) {
  const r = { id: uuidv7(), conversationId, senderId, body, createdAt: nowIso() };
  messages.set(r.id, r);
  const c = conversations.get(conversationId);
  c.lastMessageAt = r.createdAt;
  // Replying means you have read the thread.
  if (c.userLowId === senderId) c.lowLastReadAt = maxIso(c.lowLastReadAt, r.createdAt);
  else c.highLastReadAt = maxIso(c.highLastReadAt, r.createdAt);
  return toMessage(r);
}

/** Keyset page, newest first. */
export async function listMessages({ conversationId, cursor, limit }) {
  const rows = [...messages.values()].filter((r) => r.conversationId === conversationId && before(r.createdAt, r.id, cursor));
  rows.sort((a, b) => desc(a.createdAt, a.id, b.createdAt, b.id));
  const page = rows.slice(0, limit).map(toMessage);
  const last = page[page.length - 1];
  return { content: page, next: rows.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

/** My read pointer in one conversation. */
const myRead = (c, userId) => (c.userLowId === userId ? c.lowLastReadAt : c.highLastReadAt);
/** Their messages newer than my pointer. */
function unreadIn(c, userId) {
  const mark = myRead(c, userId);
  let n = 0;
  for (const m of messages.values()) if (m.conversationId === c.id && m.senderId !== userId && (mark === null || m.createdAt > mark)) n++;
  return n;
}

/** The inbox, latest activity first, non-empty only. */
export async function listConversations({ userId, cursor, limit }) {
  const mine = [...conversations.values()].filter((c) =>
    (c.userLowId === userId || c.userHighId === userId) && c.lastMessageAt !== null && before(c.lastMessageAt, c.id, cursor));
  mine.sort((a, b) => desc(a.lastMessageAt, a.id, b.lastMessageAt, b.id));
  const page = await Promise.all(mine.slice(0, limit).map(async (c) => {
    const otherId = c.userLowId === userId ? c.userHighId : c.userLowId;
    const other = await findProfile(otherId);
    // Newest message for the preview.
    const lm = (await listMessages({ conversationId: c.id, cursor: null, limit: 1 })).content[0] ?? null;
    return {
      id: c.id,
      otherUser: { id: other ? otherId : null, fullName: other?.fullName ?? 'Deleted user', headline: other?.headline ?? null, avatarUrl: other?.avatarUrl ?? null },
      lastMessage: lm ? { id: lm.id, senderId: lm.senderId, text: lm.text, sentAt: lm.sentAt } : null,
      lastMessageAt: c.lastMessageAt,
      unreadCount: unreadIn(c, userId),
      cursorTs: c.lastMessageAt,
    };
  }));
  const last = page[page.length - 1];
  return { content: page, next: mine.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

/** Pointer up to the newest message (pg's GREATEST(max(created_at))). */
export async function markRead({ conversationId, userId }) {
  const c = conversations.get(conversationId);
  if (!c) return;
  let newest = null;
  for (const m of messages.values()) if (m.conversationId === conversationId) newest = maxIso(newest, m.createdAt);
  // Empty thread: nothing to read.
  if (newest === null) return;
  if (c.userLowId === userId) c.lowLastReadAt = maxIso(c.lowLastReadAt, newest);
  else if (c.userHighId === userId) c.highLastReadAt = maxIso(c.highLastReadAt, newest);
}

/** Total unread across my conversations. */
export async function unreadCount(userId) {
  let n = 0;
  for (const c of conversations.values()) if (c.userLowId === userId || c.userHighId === userId) n += unreadIn(c, userId);
  return n;
}

// Never ship a heap store.
if (process.env.NODE_ENV === 'production') {
  throw new Error('messageRepository.memory.js must not load in production; set USER_REPOSITORY=pg.');
}

/**
 * backend/src/repositories/messageRepository.pg.js — conversations and
 * direct messages in SQL. Tables from migration 0060. Every value is a bound
 * parameter; the only interpolated SQL is constant fragments chosen here.
 */
// Shared pool helper, read-only.
import { query } from '../db/pool.js';
// Node-side UUIDv7 ids.
import { uuidv7 } from '../db/uuidv7.js';

/** ISO string from a pg Date (or pass-through), null-safe. */
const iso = (d) => (d instanceof Date ? d.toISOString() : d ?? null);
/** µs-precision cursor text, identical to the feed's (to_char keeps all 6 digits). */
const CURSOR = (col) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Insert-or-get the pair's thread. Race-free via uq_conversation_pair. */
export async function getOrCreateConversation(userA, userB) {
  // Canonical order: the CHECK requires low < high, and it makes A->B == B->A.
  const [low, high] = userA < userB ? [userA, userB] : [userB, userA];
  // A concurrent opener inserts nothing; DO NOTHING keeps this a single round trip.
  await query(
    `INSERT INTO conversation (id, user_low_id, user_high_id) VALUES ($1, $2, $3)
     ON CONFLICT (user_low_id, user_high_id) DO NOTHING`,
    [uuidv7(), low, high]
  );
  // Read back whichever row won.
  const { rows } = await query(`SELECT id FROM conversation WHERE user_low_id = $1 AND user_high_id = $2`, [low, high]);
  // Stable across calls and directions.
  return rows[0].id;
}

/** The pair and activity of one conversation; the route decides access. */
export async function findConversation(id) {
  // Only what authorisation and the thread header need.
  const { rows } = await query(
    `SELECT id, user_low_id, user_high_id, last_message_at FROM conversation WHERE id = $1`,
    [id]
  );
  // null on miss -> 404.
  const r = rows[0];
  if (!r) return null;
  return { id: r.id, userLowId: r.user_low_id, userHighId: r.user_high_id, lastMessageAt: iso(r.last_message_at) };
}

/** Row -> DirectMessage wire shape (text/sentAt, like meeting chat). */
function toMessage(r) {
  return {
    id: r.id, conversationId: r.conversation_id, senderId: r.sender_id,
    text: r.body, sentAt: iso(r.created_at),
    // Internal keyset key; stripped by the route.
    cursorTs: r.cursor_ts,
  };
}

/**
 * Persist one message, bump the inbox order, and advance the SENDER's read
 * pointer (replying means you have read the thread) — one statement, so the
 * three can never disagree.
 */
export async function addMessage({ conversationId, senderId, body }) {
  // Data-modifying CTEs run atomically in one statement.
  const { rows } = await query(
    `WITH m AS (
       INSERT INTO conversation_message (id, conversation_id, sender_id, body)
       VALUES ($1, $2, $3, $4)
       RETURNING id, conversation_id, sender_id, body, created_at
     ), c AS (
       UPDATE conversation SET
         last_message_at   = (SELECT created_at FROM m),
         -- Only the sender's own pointer moves; GREATEST never rewinds it.
         low_last_read_at  = CASE WHEN user_low_id  = $3 THEN GREATEST(low_last_read_at,  (SELECT created_at FROM m)) ELSE low_last_read_at  END,
         high_last_read_at = CASE WHEN user_high_id = $3 THEN GREATEST(high_last_read_at, (SELECT created_at FROM m)) ELSE high_last_read_at END
       WHERE id = $2
     )
     SELECT m.*, ${CURSOR('m.created_at')} AS cursor_ts FROM m`,
    [uuidv7(), conversationId, senderId, body]
  );
  return toMessage(rows[0]);
}

/** One keyset page of a thread, newest first. */
export async function listMessages({ conversationId, cursor, limit }) {
  // $1 conversation.
  const params = [conversationId];
  let where = 'conversation_id = $1';
  // Strictly older than the cursor (µs-exact, so no row is skipped or repeated).
  if (cursor) { params.push(cursor.ts, cursor.id); where += ' AND (created_at, id) < ($2::timestamptz, $3::uuid)'; }
  // limit+1 probe for hasNext.
  params.push(limit + 1);
  const { rows } = await query(
    `SELECT id, conversation_id, sender_id, body, created_at, ${CURSOR('created_at')} AS cursor_ts
       FROM conversation_message WHERE ${where}
      ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params
  );
  const page = rows.slice(0, limit).map(toMessage);
  const last = page[page.length - 1];
  return { content: page, next: rows.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

/**
 * The inbox: my non-empty conversations, latest activity first, each with
 * the other person, the last message and my unread count (LATERALs, so each
 * is an index probe per row of the page, not a scan).
 */
export async function listConversations({ userId, cursor, limit }) {
  // $1 me.
  const params = [userId];
  // Empty threads never show (see 0060 header).
  let where = '(c.user_low_id = $1 OR c.user_high_id = $1) AND c.last_message_at IS NOT NULL';
  // Keyset on (last_message_at, id).
  if (cursor) { params.push(cursor.ts, cursor.id); where += ' AND (c.last_message_at, c.id) < ($2::timestamptz, $3::uuid)'; }
  params.push(limit + 1);
  const { rows } = await query(
    `SELECT c.id, c.last_message_at, ${CURSOR('c.last_message_at')} AS cursor_ts,
            o.id AS other_id, o.full_name AS other_name, o.headline AS other_headline, o.avatar_url AS other_avatar,
            lm.id AS lm_id, lm.sender_id AS lm_sender, lm.body AS lm_body, lm.created_at AS lm_at,
            un.n AS unread
       FROM conversation c
       -- "The other one" and "my read pointer" depend on which side I am.
       CROSS JOIN LATERAL (SELECT
           CASE WHEN c.user_low_id = $1 THEN c.user_high_id ELSE c.user_low_id END AS other_id,
           CASE WHEN c.user_low_id = $1 THEN c.low_last_read_at ELSE c.high_last_read_at END AS my_read) side
       -- Soft-deleted accounts render as "Deleted user" (LEFT JOIN, filtered).
       LEFT JOIN app_user o ON o.id = side.other_id AND o.account_status <> 'DELETED'
       -- Newest message for the preview line.
       LEFT JOIN LATERAL (SELECT id, sender_id, body, created_at FROM conversation_message
                           WHERE conversation_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1) lm ON true
       -- Their messages newer than my pointer.
       CROSS JOIN LATERAL (SELECT count(*)::int AS n FROM conversation_message
                            WHERE conversation_id = c.id AND sender_id <> $1
                              AND created_at > COALESCE(side.my_read, '-infinity'::timestamptz)) un
      WHERE ${where}
      ORDER BY c.last_message_at DESC, c.id DESC LIMIT $${params.length}`,
    params
  );
  // Same wire shape as the memory double.
  const page = rows.slice(0, limit).map((r) => ({
    id: r.id,
    otherUser: { id: r.other_id ?? null, fullName: r.other_name ?? 'Deleted user', headline: r.other_headline ?? null, avatarUrl: r.other_avatar ?? null },
    lastMessage: r.lm_id ? { id: r.lm_id, senderId: r.lm_sender, text: r.lm_body, sentAt: iso(r.lm_at) } : null,
    lastMessageAt: iso(r.last_message_at),
    unreadCount: r.unread,
    cursorTs: r.cursor_ts,
  }));
  const last = page[page.length - 1];
  return { content: page, next: rows.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

/**
 * Move my read pointer up to the newest message in the thread. The newest
 * message's own timestamp (not now()) is the honest "read up to" mark, and
 * GREATEST makes a stale/duplicate call a no-op.
 */
export async function markRead({ conversationId, userId }) {
  // Only my side's column changes; the other CASE arm rewrites the same value.
  await query(
    `UPDATE conversation c SET
       low_last_read_at  = CASE WHEN c.user_low_id  = $2 THEN GREATEST(c.low_last_read_at,  mx.at) ELSE c.low_last_read_at  END,
       high_last_read_at = CASE WHEN c.user_high_id = $2 THEN GREATEST(c.high_last_read_at, mx.at) ELSE c.high_last_read_at END
       FROM (SELECT max(created_at) AS at FROM conversation_message WHERE conversation_id = $1) mx
      WHERE c.id = $1 AND mx.at IS NOT NULL`,
    [conversationId, userId]
  );
}

/** Total unread messages for the nav badge. */
export async function unreadCount(userId) {
  // My side's pointer per conversation, then count their newer messages.
  const { rows } = await query(
    `SELECT count(*)::int AS n
       FROM conversation c
       JOIN conversation_message m ON m.conversation_id = c.id AND m.sender_id <> $1
      WHERE (c.user_low_id  = $1 AND m.created_at > COALESCE(c.low_last_read_at,  '-infinity'::timestamptz))
         OR (c.user_high_id = $1 AND m.created_at > COALESCE(c.high_last_read_at, '-infinity'::timestamptz))`,
    [userId]
  );
  return rows[0].n;
}

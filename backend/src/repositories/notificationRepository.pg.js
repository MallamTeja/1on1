/**
 * backend/src/repositories/notificationRepository.pg.js — notifications in SQL.
 *
 * Table from migration 0040. Dedupe is the partial unique index
 * uq_notification_unread_dedupe + ON CONFLICT DO NOTHING: atomic, no
 * read-then-write window between two concurrent likes.
 */
// Shared pool helper, read-only.
import { query } from '../db/pool.js';
// Node-side UUIDv7 ids, per the data-model PK convention.
import { uuidv7 } from '../db/uuidv7.js';

/**
 * Columns + live joins for the API shape. The actor and the post excerpt are
 * read NOW, not snapshotted at insert (see 0040's header). `cursor_ts` is
 * created_at at µs precision, the same keyset trick as the feed.
 */
const NOTIFICATION_SELECT = `
  SELECT n.id, n.notification_type, n.actor_id, n.entity_type, n.entity_id,
         n.read_at, n.created_at,
         to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts,
         a.full_name AS actor_name, a.username AS actor_username,
         -- First 140 chars of a live post; NULL when not a post or deleted.
         left(p.body, 140) AS post_excerpt
    FROM notification n
    -- LEFT: the actor may have deleted their account (actor_id SET NULL).
    LEFT JOIN app_user a ON a.id = n.actor_id
    -- LEFT + typed join: only POST pointers resolve, deleted posts don't.
    LEFT JOIN post p ON n.entity_type = 'POST' AND p.id = n.entity_id AND p.deleted_at IS NULL
`;

/** Row -> NotificationResponse (the donor's DTO keys). */
function toNotification(row) {
  // Missing row -> null, the "not yours / not found" signal for the route.
  if (!row) return null;
  // payload: what the page renders from; keys absent when unknown.
  const payload = {};
  // Actor display, when the actor still exists.
  if (row.actor_name) { payload.actorName = row.actor_name; payload.actorUsername = row.actor_username; }
  // Post context, when it resolves.
  if (row.post_excerpt) payload.postExcerpt = row.post_excerpt;
  return {
    id: row.id,
    notificationType: row.notification_type,
    actorId: row.actor_id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    payload,
    // Convenience boolean the donor sent alongside readAt.
    read: row.read_at !== null,
    readAt: row.read_at instanceof Date ? row.read_at.toISOString() : row.read_at,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    // Internal keyset field; stripped by the route.
    cursorTs: row.cursor_ts,
  };
}

/** Store one notification unless an identical unread one exists. */
export async function insertNotification({ recipientId, actorId, type, entityType, entityId }) {
  // Target-less ON CONFLICT: absorbs a hit on uq_notification_unread_dedupe.
  const { rowCount } = await query(
    `INSERT INTO notification (id, recipient_id, actor_id, notification_type, entity_type, entity_id)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
    [uuidv7(), recipientId, actorId, type, entityType, entityId]
  );
  // 0 = deduped.
  return rowCount === 1;
}

/** One keyset page of a recipient's notifications, newest first. */
export async function listNotifications({ recipientId, cursor, limit }) {
  // $1 recipient.
  const params = [recipientId];
  // Ownership is the WHERE clause, not a filter applied afterwards.
  let where = 'n.recipient_id = $1';
  // Strictly older than the cursor in (created_at DESC, id DESC) order.
  if (cursor) { params.push(cursor.ts, cursor.id); where += ' AND (n.created_at, n.id) < ($2::timestamptz, $3::uuid)'; }
  // limit+1 probe for hasNext without a COUNT.
  params.push(limit + 1);
  const { rows } = await query(
    `${NOTIFICATION_SELECT} WHERE ${where} ORDER BY n.created_at DESC, n.id DESC LIMIT $${params.length}`,
    params
  );
  // The page without the probe row.
  const page = rows.slice(0, limit).map(toNotification);
  // Cursor = last row shown, only when more exist.
  const last = page[page.length - 1];
  return { content: page, next: rows.length > limit ? { ts: last.cursorTs, id: last.id } : null };
}

/** The bell number. Served by ix_notification_unread. */
export async function unreadCount(recipientId) {
  // ::int so the driver returns a number, not a bigint string.
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM notification WHERE recipient_id = $1 AND read_at IS NULL`,
    [recipientId]
  );
  return rows[0].n;
}

/** Mark one read — only if it belongs to the recipient. */
export async function markRead(recipientId, id) {
  // COALESCE keeps the FIRST read time on a repeat call (idempotent).
  const { rowCount } = await query(
    `UPDATE notification SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND recipient_id = $2`,
    [id, recipientId]
  );
  // Someone else's id (or none): null -> the route answers 404, not 403.
  if (rowCount === 0) return null;
  // Re-read through the shared SELECT for the response shape.
  const { rows } = await query(`${NOTIFICATION_SELECT} WHERE n.id = $1`, [id]);
  return toNotification(rows[0]);
}

/** Mark the recipient's unread notifications of one type about one entity read. */
export async function markEntityRead({ recipientId, type, entityType, entityId }) {
  // Hits the partial unread index; only unread rows change.
  const { rowCount } = await query(
    `UPDATE notification SET read_at = now()
      WHERE recipient_id = $1 AND notification_type = $2 AND entity_type = $3 AND entity_id = $4 AND read_at IS NULL`,
    [recipientId, type, entityType, entityId]
  );
  // How many were cleared (0 is normal: nothing was ringing).
  return rowCount;
}

/** Mark every unread notification of the recipient read. */
export async function markAllRead(recipientId) {
  // Only unread rows change, so the count is "how many were cleared".
  const { rowCount } = await query(
    `UPDATE notification SET read_at = now() WHERE recipient_id = $1 AND read_at IS NULL`,
    [recipientId]
  );
  return rowCount;
}

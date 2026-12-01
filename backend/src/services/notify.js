/**
 * =============================================================================
 * backend/src/services/notify.js — the one way any feature raises a notification
 * =============================================================================
 *
 *   await notify({ recipientId, type, actorId, entityType, entityId })  // -> boolean
 *
 * CONTRACT (other peers depend on it — peer 1's booking flow calls this):
 *   * NEVER THROWS INTO THE CALLER. A notification is a side effect of a follow,
 *     a like or a booking; if the notification store is down, the follow must
 *     still succeed. Every failure — bad input, database down, a bug in here —
 *     is logged and swallowed, and the promise resolves to false.
 *   * Self-notification is a no-op (actorId === recipientId resolves false):
 *     liking your own post must not ring your own bell.
 *   * Dedupe is the store's job (one UNREAD row per recipient/type/entity/actor),
 *     so callers may call freely — a like/unlike/like loop rings once.
 *   * Resolves true only when a NEW notification was stored.
 *
 * Callers may `await` it (cheap: one INSERT) or fire-and-forget with `void`;
 * because it never rejects, `void notify(...)` can never become an unhandled
 * rejection.
 *
 * Type strings are 1on1_sb's NotificationType enum names (ck_notification_type
 * in migration 0040). The wave brief's POST_LIKED / POST_COMMENTED are the same
 * events under the donor names NEW_LIKE / NEW_COMMENT.
 * =============================================================================
 */
// The store seam (memory under test, pg in production).
import * as store from '../repositories/notificationRepository.js';

/** Every type the CHECK constraint allows — validated here so a typo is a
 *  logged no-op instead of a constraint violation in the caller's request. */
export const NOTIFICATION_TYPES = Object.freeze([
  'NEW_FOLLOWER', 'NEW_COMMENT', 'NEW_LIKE', 'REPOST', 'MENTION', 'NEW_MESSAGE',
  'SESSION_REQUESTED', 'SESSION_ACCEPTED', 'SESSION_REJECTED', 'SESSION_RESCHEDULED',
  'SESSION_REMINDER', 'SESSION_CANCELLED', 'SESSION_COMPLETED',
  'PAYMENT_CONFIRMED', 'REFUND_PROCESSED',
  'CERTIFICATE_ISSUED', 'BADGE_AWARDED', 'AI_TASK_COMPLETE', 'MODERATION_ACTION',
]);

/** Pointer kinds the CHECK allows (ck_notification_entity_type). */
export const NOTIFICATION_ENTITY_TYPES = Object.freeze([
  'USER', 'POST', 'COMMENT', 'BOOKING', 'PAYMENT', 'MESSAGE', 'MEETING', 'CERTIFICATION',
  'OFFERING', 'REVIEW', 'BADGE',
  // Wave 6 (migration 0060): NEW_MESSAGE points at the DM thread.
  'CONVERSATION',
]);

/** UUID shape; ids are bound parameters anyway, this just rejects junk early. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * REALTIME SEAM — named on purpose for the later Socket.IO wave.
 * Today nothing subscribes and clients poll GET /api/notifications/unread-count
 * (Vercel rewrites cannot proxy WebSockets, and the https page cannot open
 * ws:// to the box until TLS exists). The socket wave registers one function
 * here to push "your count changed" to recipientId; notify() already calls it
 * after every successful insert, so no caller changes when that lands.
 */
let publishNotification = () => {};

/** Register the realtime publisher (Socket.IO wave). Replaces the no-op. */
export function setNotificationPublisher(fn) {
  // Accept only a function so a bad registration can't break notify().
  publishNotification = typeof fn === 'function' ? fn : () => {};
}

/**
 * Raise a notification. See the file header for the full contract.
 * @returns {Promise<boolean>} true if a new notification was stored.
 */
export async function notify({ recipientId, type, actorId = null, entityType = null, entityId = null } = {}) {
  // ONE try around everything: input checks, store, publisher. Nothing escapes.
  try {
    // Recipient is mandatory and must look like a user id.
    if (typeof recipientId !== 'string' || !UUID_RE.test(recipientId)) {
      // Logged, not thrown: a caller bug must not fail the caller's request.
      console.warn('[notify] skipped: invalid recipientId', { type });
      return false;
    }
    // Unknown type would violate ck_notification_type at INSERT.
    if (!NOTIFICATION_TYPES.includes(type)) {
      console.warn('[notify] skipped: unknown type', { type });
      return false;
    }
    // Optional actor, but well-formed when present.
    if (actorId !== null && (typeof actorId !== 'string' || !UUID_RE.test(actorId))) {
      console.warn('[notify] skipped: invalid actorId', { type });
      return false;
    }
    // Pointer kind must be known when given.
    if (entityType !== null && !NOTIFICATION_ENTITY_TYPES.includes(entityType)) {
      console.warn('[notify] skipped: unknown entityType', { type, entityType });
      return false;
    }
    // Pointer id must be a UUID when given.
    if (entityId !== null && (typeof entityId !== 'string' || !UUID_RE.test(entityId))) {
      console.warn('[notify] skipped: invalid entityId', { type });
      return false;
    }
    // Never notify yourself (also a CHECK in 0040; this avoids the round trip).
    if (actorId !== null && actorId.toLowerCase() === recipientId.toLowerCase()) return false;
    // Store; false means an identical unread notification already exists.
    const stored = await store.insertNotification({
      recipientId: recipientId.toLowerCase(),
      actorId: actorId?.toLowerCase() ?? null,
      type,
      entityType,
      entityId: entityId?.toLowerCase() ?? null,
    });
    // Realtime seam: only for genuinely new notifications.
    if (stored) publishNotification(recipientId.toLowerCase());
    return stored;
  } catch (err) {
    // Database down, constraint surprise, publisher bug: log with context, swallow.
    console.error('[notify] failed; caller unaffected', { type, recipientId }, err?.message ?? err);
    return false;
  }
}

/**
 * backend/src/routes/notifications.js — the signed-in user's inbox.
 *
 *   GET  /api/notifications?cursor&size   keyset page, newest first   auth
 *   GET  /api/notifications/unread-count  { unreadCount } (the bell)  auth
 *   POST /api/notifications/:id/read      mark one read (idempotent)  auth, owner only
 *   POST /api/notifications/read-all      { marked }                  auth
 *
 * SPEC: 1on1_sb NotificationController. Differences: keyset paging instead of
 * page/size (same reason as the feed: stable under inserts, constant cost at
 * depth), and someone else's notification id answers 404 — never 403 — so the
 * endpoint cannot be used to probe which ids exist.
 *
 * Writes come from services/notify.js (follow, like, comment today; bookings
 * from peer 1), never from this router.
 */
// Router mounted at /api/notifications.
import { Router } from 'express';
// Every route here is the viewer's own data.
import { requireAuth } from '../middleware/requireAuth.js';
// Deliberate errors + async forwarding.
import { HttpError, badRequest, asyncHandler } from '../lib/httpError.js';
// The store seam.
import * as store from '../repositories/notificationRepository.js';
// Same opaque cursor and size clamp as the feed — one validator for both keysets.
import { decodeCursor, encodeCursor, parseSize } from './feed.js';

// Named export, like the other routers.
export const notificationsRouter = Router();

// One guard for the whole router: nothing here is public.
notificationsRouter.use(requireAuth);

/** UUID shape check, so a junk id is 400 rather than a pg 22P02 -> 500. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Drop the repository's internal keyset field before responding. */
function publicNotification(n) {
  // Clients get the opaque cursor, never the raw timestamp key.
  const { cursorTs: _cursorTs, ...rest } = n;
  return rest;
}

notificationsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    // Validate paging params before touching the store.
    const cursor = decodeCursor(req.query.cursor);
    const size = parseSize(req.query.size);
    // Ownership is enforced by the query itself (recipient = token's user).
    const { content, next } = await store.listNotifications({ recipientId: req.user.id, cursor, limit: size });
    // Same envelope as the feed.
    res.json({ content: content.map(publicNotification), size, hasNext: next !== null, nextCursor: encodeCursor(next) });
  })
);

// Before '/:id/...' routes is not required (different shapes), but listed
// first because it is the hottest endpoint: every signed-in page polls it.
notificationsRouter.get(
  '/unread-count',
  asyncHandler(async (req, res) => {
    // The donor's UnreadCountResponse shape.
    res.json({ unreadCount: await store.unreadCount(req.user.id) });
  })
);

notificationsRouter.post(
  '/read-all',
  asyncHandler(async (req, res) => {
    // The donor's MarkAllReadResponse: how many flipped from unread to read.
    res.json({ marked: await store.markAllRead(req.user.id) });
  })
);

notificationsRouter.post(
  '/:id/read',
  asyncHandler(async (req, res) => {
    // Malformed id is a client bug.
    if (!UUID_RE.test(req.params.id)) throw badRequest("Parameter 'id' has the wrong format.");
    // The store only updates a row whose recipient is the caller.
    const n = await store.markRead(req.user.id, req.params.id.toLowerCase());
    // Missing OR someone else's: one answer, so ids can't be probed.
    if (!n) throw new HttpError(404, 'Notification not found');
    // Idempotent: a repeat returns the same already-read notification.
    res.json(publicNotification(n));
  })
);

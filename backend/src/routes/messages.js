/**
 * =============================================================================
 * backend/src/routes/messages.js — 1:1 direct messages (PRD §22, §28)
 * =============================================================================
 *
 * Mounted at /api/conversations. Every route needs a session.
 *
 *   GET  /unread-count                 { unreadCount }           nav badge
 *   GET  /?cursor&size                 inbox page                latest activity first
 *   POST /            { userId }       { id, otherUser }         get-or-create (idempotent)
 *   GET  /:id                          { id, otherUser }         participant only
 *   GET  /:id/messages?cursor&size     thread page               newest first
 *   POST /:id/messages { text }        201 DirectMessage         persist, THEN push, THEN notify
 *   POST /:id/read                     204                       read pointer to newest
 *
 * ACCESS: only the conversation's two users. A missing conversation and
 * someone else's conversation both answer 404 "Conversation not found", so
 * ids cannot be probed.
 *
 * DELIVERY: REST is the source of truth. After the INSERT commits, the
 * message is pushed to both users' `user:<id>` socket rooms ('dm:message');
 * the client polls while its socket is down (prod realtime is blocked on
 * TLS), so a lost push only delays a message, never loses it.
 * =============================================================================
 */
// Router mounted at /api/conversations.
import { Router } from 'express';
// Every route is per-user.
import { requireAuth } from '../middleware/requireAuth.js';
// Deliberate errors + async forwarding.
import { HttpError, badRequest, asyncHandler } from '../lib/httpError.js';
// The DM store (memory under test, pg in production).
import * as store from '../repositories/messageRepository.js';
// Live names for otherUser; also "does this user exist (and is not deleted)".
import { findProfile } from '../repositories/profileRepository.js';
// Same opaque keyset cursor + size clamp as feed, notifications and meeting chat.
import { decodeCursor, encodeCursor, parseSize } from './feed.js';
// Per-user socket push (no-op when realtime is not attached).
import { emitToUser } from '../realtime/userEvents.js';
// The bell; never throws into this request.
import { notify } from '../services/notify.js';
// Reading a thread clears its NEW_MESSAGE bell item.
import { markEntityRead } from '../repositories/notificationRepository.js';

// Named export, like the other routers.
export const messagesRouter = Router();
// One guard for the whole router.
messagesRouter.use(requireAuth);

/** UUID shape check before any query. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Same cap as meeting chat and ck_conversation_message_body. */
export const MAX_MESSAGE_LENGTH = 4000;
/** The socket event both sides listen for. */
export const DM_EVENT = 'dm:message';

/** The non-me member of a conversation. */
const otherOf = (c, me) => (c.userLowId === me ? c.userHighId : c.userLowId);

/** Public card for the other person; deleted accounts keep a placeholder name. */
async function userCard(id) {
  const p = await findProfile(id);
  // A soft-deleted user still has a thread; render it without a profile link.
  return p ? { id, fullName: p.fullName, headline: p.headline ?? null, avatarUrl: p.avatarUrl ?? null } : { id: null, fullName: 'Deleted user', headline: null, avatarUrl: null };
}

/** Load the conversation if the caller is in it, else 404. */
async function conversationFor(req) {
  // Malformed id: 400 before any query.
  if (!UUID_RE.test(req.params.id)) throw badRequest("Parameter 'id' has the wrong format.");
  const c = await store.findConversation(req.params.id.toLowerCase());
  // Missing or not yours: the same answer.
  if (!c || (c.userLowId !== req.user.id && c.userHighId !== req.user.id)) throw new HttpError(404, 'Conversation not found');
  return c;
}

/** Strip the internal keyset field from a message. */
const wire = ({ cursorTs: _c, ...m }) => m;

messagesRouter.get(
  '/unread-count',
  asyncHandler(async (req, res) => {
    // Same envelope as the bell's endpoint.
    res.json({ unreadCount: await store.unreadCount(req.user.id) });
  })
);

messagesRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    // Validate paging before the query.
    const cursor = decodeCursor(req.query.cursor);
    const size = parseSize(req.query.size);
    const { content, next } = await store.listConversations({ userId: req.user.id, cursor, limit: size });
    // Same envelope as every other keyset list.
    res.json({ content: content.map(wire), size, hasNext: next !== null, nextCursor: encodeCursor(next) });
  })
);

messagesRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    // One user id, UUID-shaped.
    const raw = req.body?.userId;
    if (typeof raw !== 'string' || !UUID_RE.test(raw)) throw badRequest('userId must be a UUID.');
    const otherId = raw.toLowerCase();
    // Messaging yourself is refused (also the DB's low < high CHECK).
    if (otherId === req.user.id) throw badRequest('You cannot message yourself.');
    // The recipient must exist and not be deleted.
    if (!(await findProfile(otherId))) throw new HttpError(404, 'User not found');
    // Insert-or-get: either direction, any number of times, one thread.
    const id = await store.getOrCreateConversation(req.user.id, otherId);
    res.json({ id, otherUser: await userCard(otherId) });
  })
);

messagesRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const c = await conversationFor(req);
    // Thread header.
    res.json({ id: c.id, otherUser: await userCard(otherOf(c, req.user.id)) });
  })
);

messagesRouter.get(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const c = await conversationFor(req);
    const cursor = decodeCursor(req.query.cursor);
    const size = parseSize(req.query.size);
    const { content, next } = await store.listMessages({ conversationId: c.id, cursor, limit: size });
    res.json({ content: content.map(wire), size, hasNext: next !== null, nextCursor: encodeCursor(next) });
  })
);

messagesRouter.post(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const c = await conversationFor(req);
    // Text only (attachments are a later S3 parcel); not blank; capped.
    const text = req.body?.text;
    if (typeof text !== 'string' || text.trim() === '') throw badRequest('text is required.');
    if (text.length > MAX_MESSAGE_LENGTH) throw badRequest(`text must be at most ${MAX_MESSAGE_LENGTH} characters.`);
    const recipientId = otherOf(c, req.user.id);
    // 1. PERSIST. If this throws, nothing was pushed or notified.
    const message = wire(await store.addMessage({ conversationId: c.id, senderId: req.user.id, body: text }));
    // 2. PUSH to the recipient, and to the sender's other tabs.
    emitToUser(recipientId, DM_EVENT, message);
    emitToUser(req.user.id, DM_EVENT, message);
    // 3. BELL: one unread item per (recipient, conversation, sender) — dedupe
    // means a burst of ten messages rings once. Never throws; not awaited.
    void notify({ recipientId, type: 'NEW_MESSAGE', actorId: req.user.id, entityType: 'CONVERSATION', entityId: c.id });
    res.status(201).json(message);
  })
);

messagesRouter.post(
  '/:id/read',
  asyncHandler(async (req, res) => {
    const c = await conversationFor(req);
    await store.markRead({ conversationId: c.id, userId: req.user.id });
    // Bell item for this thread goes too, so the next message rings again.
    // Swallowed: the read pointer already moved, which is what matters.
    await markEntityRead({ recipientId: req.user.id, type: 'NEW_MESSAGE', entityType: 'CONVERSATION', entityId: c.id }).catch(() => {});
    res.status(204).end();
  })
);

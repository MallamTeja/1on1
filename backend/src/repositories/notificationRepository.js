/**
 * backend/src/repositories/notificationRepository.js — which notification store.
 *
 * Same seam and same single switch as the profile/post repositories: pg rows
 * reference app_user rows the pg user store wrote, so the two worlds must never
 * be mixed. Top-level await so a misconfigured production boot fails at import.
 */
// The already-validated 'pg' | 'memory' choice; read-only import.
import { activeRepository } from './userRepository.js';

// Literal specifiers so static analysis sees both implementations.
const implementation = await (activeRepository === 'pg'
  ? import('./notificationRepository.pg.js')
  : import('./notificationRepository.memory.js'));

/** insertNotification({ recipientId, actorId, type, entityType, entityId }) ->
 *  true if stored, false if an identical UNREAD one already exists (dedupe). */
export const insertNotification = implementation.insertNotification;
/** listNotifications({ recipientId, cursor: {ts,id}|null, limit }) -> { content, next } */
export const listNotifications = implementation.listNotifications;
/** unreadCount(recipientId) -> number */
export const unreadCount = implementation.unreadCount;
/** markRead(recipientId, id) -> notification | null (null = not theirs or missing) */
export const markRead = implementation.markRead;
/** markAllRead(recipientId) -> number of rows that flipped to read */
export const markAllRead = implementation.markAllRead;
/** markEntityRead({ recipientId, type, entityType, entityId }) -> count. Reading
 *  a DM thread clears its NEW_MESSAGE bell item, so dedupe re-arms for the next. */
export const markEntityRead = implementation.markEntityRead;

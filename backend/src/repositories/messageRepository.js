/**
 * backend/src/repositories/messageRepository.js — which direct-message store.
 *
 * Same single USER_REPOSITORY switch as every other store: pg conversations
 * reference pg users, so the worlds must never mix. Top-level await so a
 * misconfigured production boot fails at import, not on the first message.
 */
// The validated 'pg' | 'memory' choice; read-only import.
import { activeRepository } from './userRepository.js';

// Literal specifiers so static analysis sees both files.
const implementation = await (activeRepository === 'pg'
  ? import('./messageRepository.pg.js')
  : import('./messageRepository.memory.js'));

/** getOrCreateConversation(userA, userB) -> conversationId. Same id for either order. */
export const getOrCreateConversation = implementation.getOrCreateConversation;
/** findConversation(id) -> { id, userLowId, userHighId, lastMessageAt } | null */
export const findConversation = implementation.findConversation;
/** addMessage({ conversationId, senderId, body }) -> DirectMessage { id, conversationId, senderId, text, sentAt } */
export const addMessage = implementation.addMessage;
/** listMessages({ conversationId, cursor, limit }) -> { content (newest first), next } */
export const listMessages = implementation.listMessages;
/** listConversations({ userId, cursor, limit }) -> { content (latest activity first), next } */
export const listConversations = implementation.listConversations;
/** markRead({ conversationId, userId }) -> void. Read pointer up to the newest message. */
export const markRead = implementation.markRead;
/** unreadCount(userId) -> number of unread messages across all conversations. */
export const unreadCount = implementation.unreadCount;

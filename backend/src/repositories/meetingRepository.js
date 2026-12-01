/**
 * backend/src/repositories/meetingRepository.js — which meeting store.
 *
 * Same single USER_REPOSITORY switch as every other store: pg meetings
 * reference pg bookings, so the worlds must never mix. Top-level await so a
 * misconfigured production boot fails at import, not on the first join.
 */
// The validated 'pg' | 'memory' choice; read-only import.
import { activeRepository } from './userRepository.js';

// Literal specifiers so static analysis sees both files.
const implementation = await (activeRepository === 'pg'
  ? import('./meetingRepository.pg.js')
  : import('./meetingRepository.memory.js'));

/** createForBooking(bookingId) -> meetingId. Idempotent (one room per booking). */
export const createForBooking = implementation.createForBooking;
/** findMeeting(id) -> { id, bookingId, status, requesterId, providerId,
 *  scheduledStartAt, scheduledEndAt, startedAt, endedAt } | null */
export const findMeeting = implementation.findMeeting;
/** markActive(id) -> void. SCHEDULED -> ACTIVE on first join; no-op otherwise. */
export const markActive = implementation.markActive;
/** addMessage({ meetingId, senderId, body }) -> MeetingChatMessage { id, meetingId, senderId, senderName, text, sentAt } */
export const addMessage = implementation.addMessage;
/** listMessages({ meetingId, cursor, limit }) -> { content (newest first), next } */
export const listMessages = implementation.listMessages;

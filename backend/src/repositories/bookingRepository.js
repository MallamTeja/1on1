/**
 * backend/src/repositories/bookingRepository.js — picks the pg or memory
 * booking store, keyed off the same selection as every other repository.
 */
// Single source of "which store is live".
import { activeRepository } from './userRepository.js';

// Chosen once at import, before any route can run.
const implementation = await (activeRepository === 'pg'
  ? import('./bookingRepository.pg.js')
  : import('./bookingRepository.memory.js'));

/** createBooking({booking, slots, payment, history}) -> booking. 23505 on duplicate live request. */
export const createBooking = implementation.createBooking;
/** findBooking(id) -> booking (with slots, payment, cancellation) | null. */
export const findBooking = implementation.findBooking;
/** listBookings({userId, role, status, page, size}) -> { rows, total }. */
export const listBookings = implementation.listBookings;
/** busyWindows(providerId, fromIso, toIso) -> [{startAt, endAt}] of live bookings. */
export const busyWindows = implementation.busyWindows;
/** countForOffering(offeringId) -> number. */
export const countForOffering = implementation.countForOffering;
/** lastTransitionTo(id, toStatus) -> {actorId, actorRole} | null. */
export const lastTransitionTo = implementation.lastTransitionTo;
/** transition(t) -> booking | null (null = not in `from` any more). 23P01 on overlap. */
export const transition = implementation.transition;

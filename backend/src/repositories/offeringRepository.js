/**
 * backend/src/repositories/offeringRepository.js — picks the pg or memory
 * offering store, the same way profileRepository.js does: keyed off the user
 * store selection, so every repository in one process talks to ONE backend.
 */
// The single source of "which store is live" (USER_REPOSITORY / NODE_ENV).
import { activeRepository } from './userRepository.js';

// Top-level await: the choice is made once at import, before any route runs.
const implementation = await (activeRepository === 'pg'
  ? import('./offeringRepository.pg.js')
  : import('./offeringRepository.memory.js'));

/** The seeded STANDARD cancellation policy id. */
export const DEFAULT_POLICY_ID = implementation.DEFAULT_POLICY_ID;
/** createOffering({providerId, title, format, durationMinutes, ...}) -> offering. */
export const createOffering = implementation.createOffering;
/** findOffering(id) -> offering | null. */
export const findOffering = implementation.findOffering;
/** updateOffering(id, patch) -> offering | null. Never changes status. */
export const updateOffering = implementation.updateOffering;
/** setOfferingStatus(id, fromStatuses[], to) -> offering | null (compare-and-set). */
export const setOfferingStatus = implementation.setOfferingStatus;
/** listOfferings(filters) -> { rows, total }. */
export const listOfferings = implementation.listOfferings;
/** findPolicy(id) -> { id, code, name, noShowRefundPct, rules[] } | null. */
export const findPolicy = implementation.findPolicy;
/** listRules(providerId) -> active weekly rules. */
export const listRules = implementation.listRules;
/** replaceRules(providerId, rules[]) -> rules. Atomic; overlap -> 23P01. */
export const replaceRules = implementation.replaceRules;
/** listExceptions(providerId, fromIso?, toIso?) -> exceptions. */
export const listExceptions = implementation.listExceptions;
/** addException(providerId, {kind, startAt, endAt, reason}) -> exception. */
export const addException = implementation.addException;
/** deleteException(providerId, id) -> boolean (owner-scoped). */
export const deleteException = implementation.deleteException;

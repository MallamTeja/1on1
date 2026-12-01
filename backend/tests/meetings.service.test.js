/**
 * backend/tests/meetings.service.test.js — createMeetingForBooking()'s contract,
 * in-process on the memory stores (the contract peer 1's accept hook relies on).
 */
// node:test + node:assert only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
// Unit under test + the membership rule.
import { createMeetingForBooking, isParticipant } from '../src/services/meetings.js';
// Seed a booking directly in the memory store (no HTTP needed for this contract).
import { createBooking } from '../src/repositories/bookingRepository.js';
// Observe the stored meeting.
import { findMeeting } from '../src/repositories/meetingRepository.js';

/** A minimal booking row in the memory store; returns its view. */
async function seedBooking() {
  const requesterId = randomUUID();
  const providerId = randomUUID();
  // Only the fields the meeting code reads; memory has no FKs to satisfy.
  return createBooking({
    booking: { offeringId: randomUUID(), requesterId, providerId, scheduledStartAt: new Date(Date.now() + 3_600_000).toISOString(), scheduledEndAt: new Date(Date.now() + 7_200_000).toISOString() },
    slots: [],
    payment: null,
    history: { actorId: requesterId },
  });
}

// Seeds the MEMORY booking store directly, so it cannot run under pg (FKs to
// real offerings/users). On pg, realtime.test.js covers idempotency over HTTP.
describe('createMeetingForBooking()', { skip: process.env.USER_REPOSITORY === 'pg' && 'memory-seeded; pg covered by realtime.test.js' }, () => {
  test('is idempotent: the same booking always yields the same meetingId', async () => {
    const b = await seedBooking();
    const first = await createMeetingForBooking(b.id);
    const second = await createMeetingForBooking(b.id);
    // Concurrent callers too (a double-clicked accept).
    const [x, y] = await Promise.all([createMeetingForBooking(b.id), createMeetingForBooking(b.id)]);
    assert.match(first.meetingId, /^[0-9a-f-]{36}$/);
    assert.deepEqual([second.meetingId, x.meetingId, y.meetingId], [first.meetingId, first.meetingId, first.meetingId]);
    // Upper-case input is the same booking.
    assert.equal((await createMeetingForBooking(b.id.toUpperCase())).meetingId, first.meetingId);
  });

  test('participants are exactly the booking\'s requester and provider', async () => {
    const b = await seedBooking();
    const { meetingId } = await createMeetingForBooking(b.id);
    const m = await findMeeting(meetingId);
    assert.equal(m.status, 'SCHEDULED');
    assert.equal(isParticipant(m, b.requesterId), true);
    assert.equal(isParticipant(m, b.providerId), true);
    assert.equal(isParticipant(m, randomUUID()), false);
    assert.equal(isParticipant(m, null), false);
  });

  test('unknown booking is 404, malformed id is 400', async () => {
    await assert.rejects(createMeetingForBooking(randomUUID()), (e) => e.status === 404);
    await assert.rejects(createMeetingForBooking('nope'), (e) => e.status === 400);
  });
});

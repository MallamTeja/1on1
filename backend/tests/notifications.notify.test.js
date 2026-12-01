/**
 * backend/tests/notifications.notify.test.js — notify()'s contract, in-process.
 *
 * Imports the service directly (memory store: USER_REPOSITORY unset and
 * NODE_ENV not production), because the contract under test is the function's,
 * not an endpoint's: it must never throw, must skip self-notifies, and must
 * dedupe unread duplicates. The "database down" case needs a pg-selected
 * process and lives in notifications.notify-pgdown.test.js.
 */
// node:test + node:assert only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
// The unit under test, plus the store to observe its effect.
import { notify, setNotificationPublisher } from '../src/services/notify.js';
import { unreadCount } from '../src/repositories/notificationRepository.js';
// Real users: on pg, notification.recipient_id/actor_id are FKs to app_user,
// and an orphaned notification is a real bug, so fixtures must not fake ids.
// Read-only use of peer 1's facade (createUser), never an edit.
import { createUser } from '../src/repositories/userRepository.js';

/** A real user id in whichever store is selected (memory or pg). */
async function realUser() {
  // Unique email per call. LOCAL accounts need a hash (credential CHECK); this
  // one never verifies anything, it only satisfies the row's shape.
  const u = await createUser({ email: `notify-${randomUUID()}@example.com`, fullName: 'Notify Fixture', passwordHash: 'fixture-hash-never-verified', googleId: null, authProvider: 'LOCAL' });
  return u.id;
}

describe('notify()', () => {
  test('stores a notification and resolves true', async () => {
    const recipient = await realUser();
    // A NEW_FOLLOWER pointing at the actor, the shape the follow route uses.
    const actor = await realUser();
    assert.equal(await notify({ recipientId: recipient, type: 'NEW_FOLLOWER', actorId: actor, entityType: 'USER', entityId: actor }), true);
    assert.equal(await unreadCount(recipient), 1);
  });

  test('self-notification is a no-op', async () => {
    const me = await realUser();
    // Liking your own post must not ring your own bell.
    assert.equal(await notify({ recipientId: me, type: 'NEW_LIKE', actorId: me, entityType: 'POST', entityId: randomUUID() }), false);
    assert.equal(await unreadCount(me), 0);
  });

  test('dedupes unread duplicates of (recipient, type, entity, actor)', async () => {
    const recipient = await realUser();
    const actor = await realUser();
    // entity_id is a polymorphic pointer (no FK), so a random post id is fine.
    const post = randomUUID();
    const event = { recipientId: recipient, type: 'NEW_LIKE', actorId: actor, entityType: 'POST', entityId: post };
    // like / unlike / like spam: three calls, one unread notification.
    assert.equal(await notify(event), true);
    assert.equal(await notify(event), false);
    assert.equal(await notify(event), false);
    assert.equal(await unreadCount(recipient), 1);
    // A different actor on the same post is a different notification.
    assert.equal(await notify({ ...event, actorId: await realUser() }), true);
    assert.equal(await unreadCount(recipient), 2);
  });

  test('never throws on bad input; resolves false', async () => {
    // Each of these is a caller bug; none may reject.
    for (const bad of [
      undefined,
      {},
      { recipientId: 'not-a-uuid', type: 'NEW_LIKE' },
      { recipientId: randomUUID(), type: 'NOT_A_TYPE' },
      { recipientId: randomUUID(), type: 'NEW_LIKE', actorId: 42 },
      { recipientId: randomUUID(), type: 'NEW_LIKE', entityType: 'Post', entityId: randomUUID() },
      { recipientId: randomUUID(), type: 'NEW_LIKE', entityType: 'POST', entityId: "'; DROP TABLE notification; --" },
    ]) {
      assert.equal(await notify(bad), false, JSON.stringify(bad));
    }
  });

  test('a throwing realtime publisher cannot break notify()', async () => {
    // The Socket.IO seam: even a buggy publisher must not reach the caller.
    setNotificationPublisher(() => { throw new Error('socket exploded'); });
    try {
      // Store succeeds, publisher throws, notify still resolves (false: caught path).
      const result = await notify({ recipientId: await realUser(), type: 'MENTION', actorId: await realUser() });
      assert.equal(typeof result, 'boolean');
    } finally {
      // Restore the no-op so other tests are unaffected.
      setNotificationPublisher(null);
    }
  });
});

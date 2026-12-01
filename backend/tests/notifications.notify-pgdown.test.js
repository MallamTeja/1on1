/**
 * backend/tests/notifications.notify-pgdown.test.js — notify() with the
 * database DOWN must resolve false, never throw.
 *
 * Its own file because node --test runs each file in a separate process, and
 * the store is chosen once at import: this process selects pg and points it at
 * a port nothing listens on, BEFORE importing the service.
 */
// node:test + node:assert only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Select pg and aim it at a dead local port (1 is privileged and never bound
// by Postgres). Set before the dynamic import below; static imports would
// hoist above these lines.
process.env.USER_REPOSITORY = 'pg';
process.env.DATABASE_URL = 'postgresql://postgres@127.0.0.1:1/nothing_here';

test('database down: notify() resolves false and does not throw', async () => {
  // Imported now, so the pg store is the one selected.
  const { notify } = await import('../src/services/notify.js');
  // ECONNREFUSED inside the store must be swallowed by notify().
  const result = await notify({ recipientId: randomUUID(), type: 'NEW_FOLLOWER', actorId: randomUUID(), entityType: 'USER', entityId: randomUUID() });
  assert.equal(result, false);
  // Close the pool so the test process can exit.
  const { closePool } = await import('../src/db/pool.js');
  await closePool();
});

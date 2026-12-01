/**
 * backend/tests/notifications.test.js — the inbox API and the emits that feed it.
 *
 * Hermetic on memory by default; USER_REPOSITORY=pg + DATABASE_URL in the
 * shell runs the same assertions on Postgres (dedupe then exercises the
 * partial unique index, keyset the µs cursor).
 */
// node:test + node:assert only.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Shared harness.
import { startServer, uniqueEmail, postJson } from './helpers/serverProcess.js';

describe('notifications', () => {
  // One server; per-test users keep inboxes independent.
  let server;
  let base;
  before(async () => { server = await startServer(); base = server.baseUrl; });
  after(async () => { await server?.stop(); });

  /** Register; returns { token, id }. */
  async function signUp(name) {
    const res = await postJson(base, '/api/auth/register', { fullName: name, email: uniqueEmail('n'), password: 'a-valid-password-123' });
    assert.equal(res.status, 201);
    const body = await res.json();
    return { token: body.accessToken, id: body.user.id };
  }
  /** JSON call with optional token/body. */
  function call(method, path, token, body) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  /** The bell number for a user. */
  async function unread(user) {
    const res = await call('GET', '/api/notifications/unread-count', user.token);
    assert.equal(res.status, 200);
    return (await res.json()).unreadCount;
  }
  /** A user's first inbox page. */
  async function inbox(user, query = '') {
    const res = await call('GET', `/api/notifications${query}`, user.token);
    assert.equal(res.status, 200);
    return res.json();
  }
  /** A PUBLIC text post by `user`; returns its id. */
  async function postBy(user) {
    const res = await call('POST', '/api/posts', user.token, { postType: 'TEXT', body: 'notify me' });
    return (await res.json()).id;
  }

  test('every endpoint is 401 without a token', async () => {
    for (const [method, path] of [
      ['GET', '/api/notifications'], ['GET', '/api/notifications/unread-count'],
      ['POST', '/api/notifications/read-all'], ['POST', '/api/notifications/00000000-0000-4000-8000-000000000000/read'],
    ]) {
      assert.equal((await call(method, path)).status, 401, `${method} ${path}`);
    }
  });

  test('follow, like and comment each notify the right person, with live actor details', async () => {
    const a = await signUp('Asha Author');
    const b = await signUp('Bala Fan');
    const id = await postBy(a);
    await call('POST', `/api/users/${a.id}/follow`, b.token);
    await call('POST', `/api/posts/${id}/like`, b.token);
    await call('POST', `/api/posts/${id}/comments`, b.token, { body: 'nice' });
    assert.equal(await unread(a), 3);
    // Newest first: comment, like, follow.
    const page = await inbox(a);
    assert.deepEqual(page.content.map((n) => n.notificationType), ['NEW_COMMENT', 'NEW_LIKE', 'NEW_FOLLOWER']);
    // Pointers and the live-joined payload.
    const [comment, like, follow] = page.content;
    assert.equal(like.entityType, 'POST');
    assert.equal(like.entityId, id);
    assert.equal(like.payload.actorName, 'Bala Fan');
    assert.equal(like.payload.postExcerpt, 'notify me');
    assert.equal(comment.actorId, b.id);
    assert.equal(follow.entityType, 'USER');
    assert.equal(follow.read, false);
    // The actor's own inbox is untouched.
    assert.equal(await unread(b), 0);
  });

  test('self-actions never notify, and like spam dedupes to one unread', async () => {
    const a = await signUp('Solo');
    const b = await signUp('Spammer');
    const id = await postBy(a);
    // Liking and commenting on your own post: nothing.
    await call('POST', `/api/posts/${id}/like`, a.token);
    await call('POST', `/api/posts/${id}/comments`, a.token, { body: 'me' });
    assert.equal(await unread(a), 0);
    // like / unlike / like / unlike / like.
    for (let i = 0; i < 3; i++) {
      await call('POST', `/api/posts/${id}/like`, b.token);
      if (i < 2) await call('DELETE', `/api/posts/${id}/like`, b.token);
    }
    assert.equal(await unread(a), 1);
    // After reading it, a fresh like rings again (the dedupe covers UNREAD only).
    await call('POST', '/api/notifications/read-all', a.token);
    await call('DELETE', `/api/posts/${id}/like`, b.token);
    await call('POST', `/api/posts/${id}/like`, b.token);
    assert.equal(await unread(a), 1);
  });

  test('list is keyset-paged with no dupes or gaps', async () => {
    const a = await signUp('Popular');
    // Five distinct followers -> five distinct notifications.
    const fans = [];
    for (let i = 0; i < 5; i++) fans.push(await signUp(`Fan ${i}`));
    for (const f of fans) await call('POST', `/api/users/${a.id}/follow`, f.token);
    const p1 = await inbox(a, '?size=2');
    assert.equal(p1.content.length, 2);
    assert.equal(p1.hasNext, true);
    const p2 = await inbox(a, `?size=2&cursor=${p1.nextCursor}`);
    const p3 = await inbox(a, `?size=2&cursor=${p2.nextCursor}`);
    assert.equal(p3.hasNext, false);
    // All five actors exactly once, newest (last follower) first.
    const actors = [...p1.content, ...p2.content, ...p3.content].map((n) => n.actorId);
    assert.deepEqual(actors, fans.map((f) => f.id).reverse());
    // A forged cursor is a 400.
    assert.equal((await call('GET', '/api/notifications?cursor=zzz', a.token)).status, 400);
  });

  test('read and read-all are owner-only; someone else\'s id is 404', async () => {
    const a = await signUp('Owner');
    const b = await signUp('Nosy');
    const c = await signUp('Liker');
    await call('POST', `/api/users/${a.id}/follow`, c.token);
    await call('POST', `/api/posts/${await postBy(a)}/like`, c.token);
    const [first] = (await inbox(a)).content;
    // B cannot read A's notification — 404, the same as a missing id.
    assert.equal((await call('POST', `/api/notifications/${first.id}/read`, b.token)).status, 404);
    assert.equal((await call('POST', '/api/notifications/00000000-0000-4000-8000-000000000000/read', a.token)).status, 404);
    assert.equal((await call('POST', '/api/notifications/not-a-uuid/read', a.token)).status, 400);
    // B's read-all changes nothing of A's.
    assert.equal((await (await call('POST', '/api/notifications/read-all', b.token)).json()).marked, 0);
    assert.equal(await unread(a), 2);
    // A reads one (idempotently), then all.
    const res = await call('POST', `/api/notifications/${first.id}/read`, a.token);
    assert.equal(res.status, 200);
    const read = await res.json();
    assert.equal(read.read, true);
    assert.equal((await call('POST', `/api/notifications/${first.id}/read`, a.token)).status, 200);
    assert.equal(await unread(a), 1);
    assert.equal((await (await call('POST', '/api/notifications/read-all', a.token)).json()).marked, 1);
    assert.equal(await unread(a), 0);
  });
});

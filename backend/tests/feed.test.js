/**
 * backend/tests/feed.test.js — GET /api/feed: who appears, and keyset paging.
 *
 * Hermetic on the memory stores by default; set USER_REPOSITORY=pg and
 * DATABASE_URL in the shell to run the same assertions against Postgres
 * (startServer inherits the environment).
 */
// node:test + node:assert only.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Shared harness.
import { startServer, uniqueEmail, postJson } from './helpers/serverProcess.js';

describe('feed: timeline', () => {
  // One server for the suite; every test makes its own users, so they never see
  // each other's posts (a feed only shows self + followed).
  let server;
  let base;
  before(async () => { server = await startServer(); base = server.baseUrl; });
  after(async () => { await server?.stop(); });

  /** Register; returns { token, id }. */
  async function signUp(name) {
    const res = await postJson(base, '/api/auth/register', { fullName: name, email: uniqueEmail('f'), password: 'a-valid-password-123' });
    assert.equal(res.status, 201);
    const body = await res.json();
    return { token: body.accessToken, id: body.user.id };
  }
  /** Authenticated JSON call. */
  function call(method, path, token, body) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  /** Create a TEXT post; returns its id. */
  async function post(user, text) {
    const res = await call('POST', '/api/posts', user.token, { postType: 'TEXT', body: text });
    assert.equal(res.status, 201);
    return (await res.json()).id;
  }
  /** GET one feed page. */
  async function feed(user, query = '') {
    const res = await call('GET', `/api/feed${query}`, user.token);
    assert.equal(res.status, 200);
    return res.json();
  }

  test('without a token it is 401', async () => {
    assert.equal((await call('GET', '/api/feed')).status, 401);
  });

  test('shows own posts and followed authors only', async () => {
    const a = await signUp('Reader A');
    const b = await signUp('Followed B');
    const c = await signUp('Stranger C');
    // A follows B but not C.
    assert.equal((await call('POST', `/api/users/${b.id}/follow`, a.token)).status, 201);
    const mine = await post(a, 'from A');
    const fromB = await post(b, 'from B');
    await post(c, 'from C');
    const ids = (await feed(a)).content.map((p) => p.id);
    // Newest first: B's post was created after A's.
    assert.deepEqual(ids, [fromB, mine]);
    // C's feed holds only C's own post.
    assert.equal((await feed(c)).content.length, 1);
  });

  test('keyset pages have no duplicates and no gaps, even with inserts mid-scroll', async () => {
    const a = await signUp('Scroller');
    const b = await signUp('Author');
    await call('POST', `/api/users/${b.id}/follow`, a.token);
    // Seven posts, oldest to newest.
    const created = [];
    for (let i = 0; i < 7; i++) created.push(await post(b, `post ${i}`));
    // Page 1.
    const p1 = await feed(a, '?size=3');
    assert.equal(p1.content.length, 3);
    assert.equal(p1.hasNext, true);
    // A new post lands while the reader is on page 1 — OFFSET would now repeat
    // a row at the top of page 2; keyset must not.
    await post(b, 'late arrival');
    const p2 = await feed(a, `?size=3&cursor=${p1.nextCursor}`);
    const p3 = await feed(a, `?size=3&cursor=${p2.nextCursor}`);
    assert.equal(p3.hasNext, false);
    assert.equal(p3.nextCursor, null);
    // Together: exactly the seven originals, newest first, each once.
    const seen = [...p1.content, ...p2.content, ...p3.content].map((p) => p.id);
    assert.deepEqual(seen, [...created].reverse());
  });

  test('deleted posts leave the feed', async () => {
    const a = await signUp('Deleter');
    const id = await post(a, 'soon gone');
    assert.equal((await call('DELETE', `/api/posts/${id}`, a.token)).status, 204);
    assert.equal((await feed(a)).content.length, 0);
  });

  test('a forged or malformed cursor is 400, size is clamped to 50', async () => {
    const a = await signUp('Prober');
    // Not base64url of "<ts>|<uuid>".
    assert.equal((await call('GET', '/api/feed?cursor=abc', a.token)).status, 400);
    // Well-formed base64url but with an SQL-ish payload.
    const evil = Buffer.from("2026-01-01T00:00:00Z|'; DROP TABLE post; --").toString('base64url');
    assert.equal((await call('GET', `/api/feed?cursor=${evil}`, a.token)).status, 400);
    assert.equal((await feed(a, '?size=999')).size, 50);
  });
});

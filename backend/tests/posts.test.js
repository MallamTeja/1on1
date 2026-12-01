/**
 * backend/tests/posts.test.js — create, likes, comments, author-only deletes.
 *
 * Hermetic on memory by default; USER_REPOSITORY=pg + DATABASE_URL in the
 * shell runs it against Postgres (and so exercises the counter triggers).
 */
// node:test + node:assert only.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Shared harness.
import { startServer, uniqueEmail, postJson } from './helpers/serverProcess.js';

describe('posts: create, like, comment, delete', () => {
  // One server; per-test users keep tests independent.
  let server;
  let base;
  before(async () => { server = await startServer(); base = server.baseUrl; });
  after(async () => { await server?.stop(); });

  /** Register; returns { token, id }. */
  async function signUp(name = 'Poster') {
    const res = await postJson(base, '/api/auth/register', { fullName: name, email: uniqueEmail('p'), password: 'a-valid-password-123' });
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
  /** Create a TEXT post and return the response body. */
  async function textPost(user, text = 'hello') {
    const res = await call('POST', '/api/posts', user.token, { postType: 'TEXT', body: text });
    assert.equal(res.status, 201);
    return res.json();
  }

  test('create TEXT returns 201 with the FeedPost shape', async () => {
    const a = await signUp('Shape');
    const res = await call('POST', '/api/posts', a.token, { postType: 'TEXT', body: '  first post  ' });
    assert.equal(res.status, 201);
    assert.match(res.headers.get('location'), /^\/api\/posts\//);
    const p = await res.json();
    // Trimmed, author is the token's user, counters start at zero.
    assert.equal(p.body, 'first post');
    assert.equal(p.author.id, a.id);
    assert.equal(p.likeCount, 0);
    assert.equal(p.commentCount, 0);
    assert.equal(p.likedByViewer, false);
    // The internal keyset field never leaves the server.
    assert.ok(!('cursorTs' in p));
  });

  test('create validates per type; IMAGE is refused this wave; no token is 401', async () => {
    const a = await signUp('Validator');
    for (const body of [
      { postType: 'TEXT', body: '   ' },
      { postType: 'LINK', linkUrl: 'javascript:alert(1)' },
      { postType: 'CODE', body: 'x = 1' },
      { postType: 'IMAGE', mediaUrl: 'https://example.com/a.png' },
      { postType: 'POLL' },
      { postType: 'TEXT', body: 'x'.repeat(10001) },
    ]) {
      assert.equal((await call('POST', '/api/posts', a.token, body)).status, 400, JSON.stringify(body).slice(0, 60));
    }
    // Valid LINK and CODE posts go through.
    assert.equal((await call('POST', '/api/posts', a.token, { postType: 'LINK', linkUrl: 'https://example.com' })).status, 201);
    assert.equal((await call('POST', '/api/posts', a.token, { postType: 'CODE', body: 'x = 1', codeLanguage: 'python' })).status, 201);
    assert.equal((await call('POST', '/api/posts', undefined, { postType: 'TEXT', body: 'x' })).status, 401);
  });

  test('like is idempotent and the count stays consistent', async () => {
    const author = await signUp('Liked');
    const fan = await signUp('Fan');
    const fan2 = await signUp('Fan 2');
    const { id } = await textPost(author);
    // First like creates, the repeat is a 200 no-op.
    assert.equal((await call('POST', `/api/posts/${id}/like`, fan.token)).status, 201);
    assert.equal((await call('POST', `/api/posts/${id}/like`, fan.token)).status, 200);
    assert.equal((await call('POST', `/api/posts/${id}/like`, fan2.token)).status, 201);
    let p = await (await call('GET', `/api/posts/${id}`, fan.token)).json();
    assert.equal(p.likeCount, 2);
    assert.equal(p.likedByViewer, true);
    // Unlike twice: both 204, count drops once.
    assert.equal((await call('DELETE', `/api/posts/${id}/like`, fan.token)).status, 204);
    assert.equal((await call('DELETE', `/api/posts/${id}/like`, fan.token)).status, 204);
    p = await (await call('GET', `/api/posts/${id}`, fan.token)).json();
    assert.equal(p.likeCount, 1);
    assert.equal(p.likedByViewer, false);
    // Anonymous read: likedByViewer is null, not false.
    assert.equal((await (await call('GET', `/api/posts/${id}`)).json()).likedByViewer, null);
    // Like without a token.
    assert.equal((await call('POST', `/api/posts/${id}/like`)).status, 401);
  });

  test('only the author can delete a post: 403, then 204, then 404', async () => {
    const author = await signUp('Owner');
    const other = await signUp('Other');
    const { id } = await textPost(author);
    const denied = await call('DELETE', `/api/posts/${id}`, other.token);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).message, 'You can only delete your own posts');
    assert.equal((await call('DELETE', `/api/posts/${id}`, author.token)).status, 204);
    // Gone for everyone; a second delete is 404.
    assert.equal((await call('GET', `/api/posts/${id}`)).status, 404);
    assert.equal((await call('DELETE', `/api/posts/${id}`, author.token)).status, 404);
    // Malformed id.
    assert.equal((await call('DELETE', '/api/posts/not-a-uuid', author.token)).status, 400);
  });

  /* ------------------------------------------------ visibility (IDOR guard) */

  test('FOLLOWERS post: a non-follower gets 404 on read, like, comment and delete; a follower sees it', async () => {
    const author = await signUp('Private-ish');
    const follower = await signUp('Follower');
    const stranger = await signUp('Stranger');
    // follower follows author; stranger does not.
    assert.equal((await call('POST', `/api/users/${author.id}/follow`, follower.token)).status, 201);
    const res = await call('POST', '/api/posts', author.token, { postType: 'TEXT', body: 'followers only', visibility: 'FOLLOWERS' });
    assert.equal(res.status, 201);
    const { id } = await res.json();
    // Stranger: every path is 404, indistinguishable from a missing post.
    assert.equal((await call('GET', `/api/posts/${id}`, stranger.token)).status, 404);
    assert.equal((await call('GET', `/api/posts/${id}`)).status, 404);
    assert.equal((await call('POST', `/api/posts/${id}/like`, stranger.token)).status, 404);
    assert.equal((await call('POST', `/api/posts/${id}/comments`, stranger.token, { body: 'hi' })).status, 404);
    assert.equal((await call('GET', `/api/posts/${id}/comments`, stranger.token)).status, 404);
    // Delete is 404 too, not 403: a 403 would confirm the post exists.
    assert.equal((await call('DELETE', `/api/posts/${id}`, stranger.token)).status, 404);
    // Follower: can read, like and comment.
    assert.equal((await call('GET', `/api/posts/${id}`, follower.token)).status, 200);
    assert.equal((await call('POST', `/api/posts/${id}/like`, follower.token)).status, 201);
    assert.equal((await call('POST', `/api/posts/${id}/comments`, follower.token, { body: 'hi' })).status, 201);
    // And it is in the follower's feed but not the stranger's.
    const followerFeed = await (await call('GET', '/api/feed', follower.token)).json();
    assert.ok(followerFeed.content.some((p) => p.id === id));
  });

  test('PRIVATE post: visible to its author only, even to followers', async () => {
    const author = await signUp('Diarist');
    const follower = await signUp('Fan of Diarist');
    await call('POST', `/api/users/${author.id}/follow`, follower.token);
    const res = await call('POST', '/api/posts', author.token, { postType: 'TEXT', body: 'note to self', visibility: 'PRIVATE' });
    const { id } = await res.json();
    // Author reads it; follower and anonymous get 404.
    assert.equal((await call('GET', `/api/posts/${id}`, author.token)).status, 200);
    assert.equal((await call('GET', `/api/posts/${id}`, follower.token)).status, 404);
    assert.equal((await call('GET', `/api/posts/${id}`)).status, 404);
    assert.equal((await call('POST', `/api/posts/${id}/like`, follower.token)).status, 404);
    // Not in the follower's feed, but in the author's.
    assert.ok(!(await (await call('GET', '/api/feed', follower.token)).json()).content.some((p) => p.id === id));
    assert.ok((await (await call('GET', '/api/feed', author.token)).json()).content.some((p) => p.id === id));
    // A bogus visibility is a 400, never silently PUBLIC.
    assert.equal((await call('POST', '/api/posts', author.token, { postType: 'TEXT', body: 'x', visibility: 'EVERYONE' })).status, 400);
  });

  test('comments: add, page, author-only delete, and commentCount follows', async () => {
    const author = await signUp('Thread');
    const commenter = await signUp('Commenter');
    const { id } = await textPost(author);
    // Three comments, then page size 2.
    const ids = [];
    for (const text of ['one', 'two', 'three']) {
      const res = await call('POST', `/api/posts/${id}/comments`, commenter.token, { body: text });
      assert.equal(res.status, 201);
      ids.push((await res.json()).id);
    }
    const p0 = await (await call('GET', `/api/posts/${id}/comments?size=2`)).json();
    assert.deepEqual(p0.content.map((c) => c.body), ['one', 'two']);
    assert.equal(p0.hasNext, true);
    const p1 = await (await call('GET', `/api/posts/${id}/comments?size=2&page=1`)).json();
    assert.deepEqual(p1.content.map((c) => c.body), ['three']);
    assert.equal((await (await call('GET', `/api/posts/${id}`)).json()).commentCount, 3);
    // The POST's author cannot delete someone else's comment.
    assert.equal((await call('DELETE', `/api/posts/${id}/comments/${ids[0]}`, author.token)).status, 403);
    // The comment's author can.
    assert.equal((await call('DELETE', `/api/posts/${id}/comments/${ids[0]}`, commenter.token)).status, 204);
    assert.equal((await (await call('GET', `/api/posts/${id}`)).json()).commentCount, 2);
    // Blank body 400, no token 401.
    assert.equal((await call('POST', `/api/posts/${id}/comments`, commenter.token, { body: ' ' })).status, 400);
    assert.equal((await call('POST', `/api/posts/${id}/comments`, undefined, { body: 'x' })).status, 401);
  });
});

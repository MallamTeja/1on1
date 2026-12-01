/**
 * backend/tests/messages.test.js — 1:1 direct messages: REST + socket push.
 *
 * A real spawned server and real socket.io-client connections. Hermetic on
 * memory by default; USER_REPOSITORY=pg + DATABASE_URL in the shell runs the
 * same assertions on Postgres (then uq_conversation_pair, the µs cursor and
 * the CTE in addMessage are what is under test).
 */
// node:test + node:assert only (plus the client under test).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
// The browser client's Node build — same protocol the UI speaks.
import { io as connect } from 'socket.io-client';
// Shared harness.
import { startServer, uniqueEmail, postJson } from './helpers/serverProcess.js';

describe('direct messages', () => {
  // One server; per-test users keep inboxes independent.
  let server;
  let base;
  // Every socket opened, so after() can close them all.
  const sockets = [];
  before(async () => { server = await startServer(); base = server.baseUrl; });
  after(async () => {
    for (const s of sockets) s.disconnect();
    await server?.stop();
  });

  /** Register; returns { token, id, name }. */
  async function signUp(name) {
    const res = await postJson(base, '/api/auth/register', { fullName: name, email: uniqueEmail('dm'), password: 'a-valid-password-123' });
    assert.equal(res.status, 201);
    const body = await res.json();
    return { token: body.accessToken, id: body.user.id, name };
  }
  /** JSON call with optional token/body; returns { status, body }. */
  async function call(method, path, token, body) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    // 204 has no body.
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  /** Open (or get) the thread from `me` to `other`; returns its id. */
  async function open(me, other) {
    const r = await call('POST', '/api/conversations', me.token, { userId: other.id });
    assert.equal(r.status, 200);
    return r.body.id;
  }
  /** Send one message; returns the stored message. */
  async function send(me, cid, text) {
    const r = await call('POST', `/api/conversations/${cid}/messages`, me.token, { text });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  }
  /** The nav-badge number. */
  async function unread(user) {
    return (await call('GET', '/api/conversations/unread-count', user.token)).body.unreadCount;
  }
  /** A connected socket for a user. */
  function socketFor(user) {
    const s = connect(base, { auth: { token: user.token }, transports: ['websocket'], reconnection: false, forceNew: true });
    sockets.push(s);
    return new Promise((resolve, reject) => { s.once('connect', () => resolve(s)); s.once('connect_error', reject); });
  }
  /** Resolve with the next `event` on `s`, or null after `ms`. */
  const nextEvent = (s, event, ms = 800) => new Promise((resolve) => {
    const t = setTimeout(() => { s.off(event, h); resolve(null); }, ms);
    function h(payload) { clearTimeout(t); resolve(payload); }
    s.once(event, h);
  });

  test('every endpoint is 401 without a token', async () => {
    const id = randomUUID();
    for (const [method, path] of [
      ['GET', '/api/conversations'], ['GET', '/api/conversations/unread-count'], ['POST', '/api/conversations'],
      ['GET', `/api/conversations/${id}`], ['GET', `/api/conversations/${id}/messages`],
      ['POST', `/api/conversations/${id}/messages`], ['POST', `/api/conversations/${id}/read`],
    ]) {
      assert.equal((await call(method, path)).status, 401, `${method} ${path}`);
    }
  });

  test('canonical pair: both directions, repeats and concurrent opens give ONE conversation', async () => {
    const a = await signUp('Anu Alpha');
    const b = await signUp('Bhim Beta');
    const ab = await open(a, b);
    const ba = await open(b, a);
    const [x, y] = await Promise.all([open(a, b), open(b, a)]);
    assert.deepEqual([ba, x, y], [ab, ab, ab]);
    // The header names the OTHER person for each side.
    assert.equal((await call('GET', `/api/conversations/${ab}`, a.token)).body.otherUser.fullName, 'Bhim Beta');
    assert.equal((await call('GET', `/api/conversations/${ab}`, b.token)).body.otherUser.fullName, 'Anu Alpha');
    // Yourself: 400. Unknown user: 404. Junk id: 400.
    assert.equal((await call('POST', '/api/conversations', a.token, { userId: a.id })).status, 400);
    assert.equal((await call('POST', '/api/conversations', a.token, { userId: randomUUID() })).status, 404);
    assert.equal((await call('POST', '/api/conversations', a.token, { userId: 'nope' })).status, 400);
  });

  test('a non-participant gets 404 everywhere (same as a missing conversation)', async () => {
    const a = await signUp('Anu');
    const b = await signUp('Bhim');
    const s = await signUp('Stranger');
    const cid = await open(a, b);
    await send(a, cid, 'private');
    for (const [method, path, body] of [
      ['GET', `/api/conversations/${cid}`], ['GET', `/api/conversations/${cid}/messages`],
      ['POST', `/api/conversations/${cid}/messages`, { text: 'let me in' }], ['POST', `/api/conversations/${cid}/read`],
    ]) {
      assert.equal((await call(method, path, s.token, body)).status, 404, `${method} ${path}`);
    }
    // A random id answers the same, and a malformed one is a 400.
    assert.equal((await call('GET', `/api/conversations/${randomUUID()}`, a.token)).status, 404);
    assert.equal((await call('GET', '/api/conversations/not-a-uuid', a.token)).status, 400);
    // The stranger's inbox does not contain it either.
    assert.deepEqual((await call('GET', '/api/conversations', s.token)).body.content, []);
    // And the stranger's post did not land.
    assert.deepEqual((await call('GET', `/api/conversations/${cid}/messages`, b.token)).body.content.map((m) => m.text), ['private']);
  });

  test('thread keyset paging: newest first, no gaps, no repeats', async () => {
    const a = await signUp('Pager A');
    const b = await signUp('Pager B');
    const cid = await open(a, b);
    for (const t of ['m1', 'm2', 'm3', 'm4', 'm5']) await send(t === 'm3' ? b : a, cid, t);
    const seen = [];
    let cursor = '';
    // Walk every page of 2.
    for (let i = 0; i < 5; i++) {
      const r = await call('GET', `/api/conversations/${cid}/messages?size=2${cursor ? `&cursor=${cursor}` : ''}`, a.token);
      assert.equal(r.status, 200);
      seen.push(...r.body.content.map((m) => m.text));
      // No internal fields on the wire.
      assert.ok(r.body.content.every((m) => !('cursorTs' in m)));
      if (!r.body.hasNext) break;
      cursor = r.body.nextCursor;
    }
    assert.deepEqual(seen, ['m5', 'm4', 'm3', 'm2', 'm1']);
    // A forged cursor is a 400, never a 500.
    assert.equal((await call('GET', `/api/conversations/${cid}/messages?cursor=zzz`, a.token)).status, 400);
  });

  test('unread/read: counts, inbox, read pointer, and the bell re-arms after reading', async () => {
    const a = await signUp('Unread A');
    const b = await signUp('Unread B');
    const cid = await open(a, b);
    // An opened-but-empty thread is in nobody's inbox.
    assert.deepEqual((await call('GET', '/api/conversations', b.token)).body.content, []);
    await send(a, cid, 'one');
    await send(a, cid, 'two');
    await send(a, cid, 'three');
    // Recipient: 3 unread; sender: 0 (own messages never count).
    assert.equal(await unread(b), 3);
    assert.equal(await unread(a), 0);
    const inbox = (await call('GET', '/api/conversations', b.token)).body.content;
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].id, cid);
    assert.equal(inbox[0].unreadCount, 3);
    assert.equal(inbox[0].otherUser.fullName, 'Unread A');
    assert.equal(inbox[0].lastMessage.text, 'three');
    // Three messages, ONE bell item (dedupe per recipient/conversation/sender).
    const bell = async () => (await call('GET', '/api/notifications', b.token)).body.content.filter((n) => n.notificationType === 'NEW_MESSAGE' && n.read === false);
    // notify() is fire-and-forget; give it a beat.
    await new Promise((r) => setTimeout(r, 100));
    const ringing = await bell();
    assert.equal(ringing.length, 1);
    assert.equal(ringing[0].entityType, 'CONVERSATION');
    assert.equal(ringing[0].entityId, cid);
    // Read: count to 0, idempotent, and the bell item is cleared.
    assert.equal((await call('POST', `/api/conversations/${cid}/read`, b.token)).status, 204);
    assert.equal((await call('POST', `/api/conversations/${cid}/read`, b.token)).status, 204);
    assert.equal(await unread(b), 0);
    assert.equal((await bell()).length, 0);
    // A new message rings again (dedupe re-armed) and counts 1.
    await send(a, cid, 'four');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await unread(b), 1);
    assert.equal((await bell()).length, 1);
    // B replying marks the thread read for B, and A now has 1 unread.
    await send(b, cid, 'reply');
    assert.equal(await unread(b), 0);
    assert.equal(await unread(a), 1);
  });

  test('length cap and shape: blank, non-string and over 4000 are 400; exactly 4000 is fine', async () => {
    const a = await signUp('Cap A');
    const b = await signUp('Cap B');
    const cid = await open(a, b);
    const post = (body) => call('POST', `/api/conversations/${cid}/messages`, a.token, body);
    assert.equal((await post({ text: '   ' })).status, 400);
    assert.equal((await post({ text: 42 })).status, 400);
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ text: 'x'.repeat(4001) })).status, 400);
    assert.equal((await post({ text: 'x'.repeat(4000) })).status, 201);
  });

  test('persist-then-emit: the recipient is pushed a message that is already readable; nobody else is', async () => {
    const a = await signUp('Push A');
    const b = await signUp('Push B');
    const s = await signUp('Push Stranger');
    const cid = await open(a, b);
    const bs = await socketFor(b);
    const a2 = await socketFor(a);
    const ss = await socketFor(s);
    // Garbage token is refused at the door (same io.use() as meetings).
    await assert.rejects(socketFor({ token: 'not-a-jwt' }), /unauthorized/);
    const toB = nextEvent(bs, 'dm:message');
    const toA2 = nextEvent(a2, 'dm:message');
    const toS = nextEvent(ss, 'dm:message');
    const sent = await send(a, cid, 'live hello');
    const pushed = await toB;
    assert.deepEqual(pushed, sent);
    // The moment the push arrives, REST already has the row (persisted first).
    const thread = (await call('GET', `/api/conversations/${cid}/messages`, b.token)).body.content;
    assert.equal(thread[0].id, pushed.id);
    // The sender's other tab hears it too; the stranger hears nothing.
    assert.equal((await toA2)?.id, sent.id);
    assert.equal(await toS, null);
    // A refused send (too long) pushes nothing.
    const none = nextEvent(bs, 'dm:message', 400);
    assert.equal((await call('POST', `/api/conversations/${cid}/messages`, a.token, { text: 'x'.repeat(4001) })).status, 400);
    assert.equal(await none, null);
  });
});

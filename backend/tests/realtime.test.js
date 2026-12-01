/**
 * backend/tests/realtime.test.js — the meeting room's Socket.IO + REST side.
 *
 * A real spawned server and real socket.io-client connections. Setup goes
 * through peer 1's booking API (offering -> request -> accept), whose accept
 * hook calls createMeetingForBooking(); the room id comes back through
 * GET /api/meetings?bookingId=. Hermetic on memory; set USER_REPOSITORY=pg +
 * DATABASE_URL in the shell to run it against Postgres.
 */
// node:test + node:assert only (plus the client under test).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
// The browser client's Node build — same protocol the UI speaks.
import { io as connect } from 'socket.io-client';
// jose is already a backend dependency; used to forge an EXPIRED token.
import { SignJWT } from 'jose';
// Shared harness + peer 1's booking helpers.
import { startServer } from './helpers/serverProcess.js';
import { client } from './helpers/sessions.js';

// startServer pins this secret, so a token signed with it is "genuine but expired".
const TEST_SECRET = new TextEncoder().encode('test-only-secret-not-used-anywhere-real');

describe('meeting room realtime', () => {
  // One server and one booking-backed meeting for the suite.
  let server;
  let c;
  let provider;
  let requester;
  let stranger;
  let meetingId;
  // Every socket opened, so after() can close them all.
  const sockets = [];

  /** Open a socket with the given token; resolves once connected. */
  function open(token) {
    const s = connect(server.baseUrl, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    sockets.push(s);
    return new Promise((resolve, reject) => {
      s.once('connect', () => resolve(s));
      s.once('connect_error', (err) => reject(err));
    });
  }
  /** Emit with an ack, as a promise. */
  const ask = (s, event, payload) => new Promise((resolve) => s.emit(event, payload, resolve));
  /** Resolve with the next `event` on `s`, or null after `ms`. */
  const next = (s, event, ms = 600) => new Promise((resolve) => {
    const t = setTimeout(() => { s.off(event, h); resolve(null); }, ms);
    function h(payload) { clearTimeout(t); resolve(payload); }
    s.once(event, h);
  });

  before(async () => {
    server = await startServer();
    c = client(server.baseUrl);
    // Provider with a published offering; requester books; provider accepts.
    const pub = await c.publishedOffering('rt');
    provider = pub.provider;
    requester = await c.signUp('rt-req');
    stranger = await c.signUp('rt-stranger');
    const startAt = await c.slotAtLeast(pub.offering.id, 2);
    const b = await c.requestBooking(pub.offering.id, requester, startAt);
    const slot = b.preferredSlots[0];
    await c.expect(c.act(b.id, 'accept', provider, { chosenSlotId: slot.id }), 200);
    // The accept hook made the room; the lookup returns it (and is idempotent).
    const found = await c.expect(c.call('GET', `/api/meetings?bookingId=${b.id}`, { token: requester.token }), 200);
    const again = await c.expect(c.call('GET', `/api/meetings?bookingId=${b.id}`, { token: provider.token }), 200);
    assert.equal(found.meetingId, again.meetingId);
    meetingId = found.meetingId;
    // A stranger cannot even learn the room id.
    assert.equal((await c.call('GET', `/api/meetings?bookingId=${b.id}`, { token: stranger.token })).status, 404);
  });
  after(async () => {
    for (const s of sockets) s.disconnect();
    await server?.stop();
  });

  test('socket auth: missing, garbage and expired tokens are refused at connect', async () => {
    // No token at all.
    await assert.rejects(open(undefined), /unauthorized/);
    // Not a JWT.
    await assert.rejects(open('not-a-jwt'), /unauthorized/);
    // Correctly signed, right issuer/audience, but expired a minute ago.
    const expired = await new SignJWT({ email: 'x@example.com' })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(requester.id)
      .setIssuer('1on1-api').setAudience('1on1-app')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 600).setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(TEST_SECRET);
    await assert.rejects(open(expired), /unauthorized/);
  });

  test('REST: participants and join are participant-only (404 otherwise)', async () => {
    const people = await c.expect(c.call('GET', `/api/meetings/${meetingId}/participants`, { token: requester.token }), 200);
    assert.deepEqual(people.map((p) => p.userId).sort(), [provider.id, requester.id].sort());
    const join = await c.expect(c.call('GET', `/api/meetings/${meetingId}/join`, { token: provider.token }), 200);
    assert.ok(join.iceServers.every((u) => u.startsWith('stun:')));
    assert.equal((await c.call('GET', `/api/meetings/${meetingId}/participants`, { token: stranger.token })).status, 404);
    assert.equal((await c.call('GET', `/api/meetings/${meetingId}/join`, { token: stranger.token })).status, 404);
    assert.equal((await c.call('GET', `/api/meetings/${randomUUID()}/join`, { token: provider.token })).status, 404);
    assert.equal((await c.call('GET', `/api/meetings/${meetingId}/join`)).status, 401);
  });

  test('join, roster, signaling relay — and nothing leaks to non-members or forged targets', async () => {
    const ps = await open(provider.token);
    const rs = await open(requester.token);
    const ss = await open(stranger.token);
    // Non-participant join is refused, and they are not placed in the room.
    assert.deepEqual(await ask(ss, 'meeting:join', { meetingId }), { ok: false, error: 'not-found' });
    // Provider joins an empty room.
    assert.deepEqual(await ask(ps, 'meeting:join', { meetingId }), { ok: true, existingParticipants: [] });
    // Requester joins: provider hears participant-joined; requester sees provider present.
    const joined = next(ps, 'meeting:roster');
    const rJoin = await ask(rs, 'meeting:join', { meetingId });
    assert.equal(rJoin.ok, true);
    assert.deepEqual(rJoin.existingParticipants.map((p) => p.userId), [provider.id]);
    const ev = await joined;
    assert.equal(ev.type, 'participant-joined');
    assert.equal(ev.userId, requester.id);

    // A real offer: delivered to the target only, sender stamped by the server.
    const got = next(ps, 'meeting:signal');
    const strangerSaw = next(ss, 'meeting:signal');
    rs.emit('meeting:signal', { meetingId, type: 'offer', targetUserId: provider.id, sdp: 'v=0 fake-sdp' });
    const sig = await got;
    assert.equal(sig.fromUserId, requester.id);
    assert.equal(sig.sdp, 'v=0 fake-sdp');
    assert.equal(await strangerSaw, null);

    // Forged target: the stranger's id (connected, but not a participant) — dropped.
    const leak = next(ss, 'meeting:signal');
    rs.emit('meeting:signal', { meetingId, type: 'offer', targetUserId: stranger.id, sdp: 'v=0' });
    assert.equal(await leak, null);

    // A non-member trying to signal INTO the room: dropped, provider hears nothing.
    const intrusion = next(ps, 'meeting:signal');
    ss.emit('meeting:signal', { meetingId, type: 'offer', targetUserId: provider.id, sdp: 'v=0 evil' });
    assert.equal(await intrusion, null);

    // Oversized SDP from a member: dropped too.
    const big = next(ps, 'meeting:signal');
    rs.emit('meeting:signal', { meetingId, type: 'offer', targetUserId: provider.id, sdp: 'x'.repeat(70 * 1024) });
    assert.equal(await big, null);

    // Leaving announces participant-left to the other side.
    const left = next(ps, 'meeting:roster');
    rs.emit('meeting:leave', { meetingId });
    const lev = await left;
    assert.deepEqual([lev.type, lev.userId, lev.reason], ['participant-left', requester.id, 'explicit']);
  });

  test('chat: delivered both ways, persisted, and paginated by keyset', async () => {
    const ps = await open(provider.token);
    const rs = await open(requester.token);
    await ask(ps, 'meeting:join', { meetingId });
    await ask(rs, 'meeting:join', { meetingId });
    // Provider -> requester.
    const toR = next(rs, 'meeting:chat');
    assert.equal((await ask(ps, 'meeting:chat', { meetingId, text: 'hello from provider' })).ok, true);
    assert.equal((await toR).text, 'hello from provider');
    // Requester -> provider.
    const toP = next(ps, 'meeting:chat');
    assert.equal((await ask(rs, 'meeting:chat', { meetingId, text: 'hi provider' })).ok, true);
    const m = await toP;
    assert.equal(m.senderId, requester.id);
    // Blank and oversized are refused.
    assert.equal((await ask(rs, 'meeting:chat', { meetingId, text: '   ' })).ok, false);
    assert.equal((await ask(rs, 'meeting:chat', { meetingId, text: 'x'.repeat(4001) })).ok, false);
    // A third message, then page the history 2 at a time, newest first.
    await ask(rs, 'meeting:chat', { meetingId, text: 'third' });
    const p1 = await c.expect(c.call('GET', `/api/meetings/${meetingId}/messages?size=2`, { token: provider.token }), 200);
    assert.deepEqual(p1.content.map((x) => x.text), ['third', 'hi provider']);
    assert.equal(p1.hasNext, true);
    const p2 = await c.expect(c.call('GET', `/api/meetings/${meetingId}/messages?size=2&cursor=${p1.nextCursor}`, { token: provider.token }), 200);
    assert.deepEqual(p2.content.map((x) => x.text), ['hello from provider']);
    assert.equal(p2.hasNext, false);
    // History is participant-only.
    assert.equal((await c.call('GET', `/api/meetings/${meetingId}/messages`, { token: stranger.token })).status, 404);
  });
});

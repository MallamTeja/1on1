/**
 * backend/tests/users.test.js — profiles and follows over real HTTP.
 *
 * Runs against the in-memory stores (the default outside production), in a
 * spawned server, exactly like auth.test.js. Each test registers its own
 * accounts via uniqueEmail(), so tests stay isolated without restarts.
 *
 * What is prioritised: the status codes and JSON keys the ported Profile page
 * branches on (followedByViewer, self, 201 vs 200, always-204 unfollow), and
 * the trust boundaries (401 without a token, self-follow, input validation).
 */
// node:test + node:assert only — the repo's zero-test-dependency rule.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Shared harness: spawns src/server.js on a free port.
import { startServer, uniqueEmail, postJson } from './helpers/serverProcess.js';

// A UUID that is well-formed but belongs to nobody — exercises 404, not 400.
const GHOST_ID = '00000000-0000-4000-8000-000000000000';

describe('users: profile + follow', () => {
  // One server for the whole suite; per-test accounts keep tests independent.
  let server;
  // Base URL of that server.
  let base;

  // Boot once: process spawn dominates test time.
  before(async () => {
    server = await startServer();
    base = server.baseUrl;
  });
  // Always stop the child, or node --test hangs on the open handle.
  after(async () => { await server?.stop(); });

  /** Register a fresh account; returns { token, id }. */
  async function signUp(label) {
    // The real register endpoint, so tokens are genuine, not forged.
    const res = await postJson(base, '/api/auth/register', {
      fullName: `Test ${label}`,
      email: uniqueEmail(label),
      password: 'a-valid-password-123',
    });
    // A failed signup would make every later assertion misleading.
    assert.equal(res.status, 201);
    // AuthResponse: accessToken + user.
    const body = await res.json();
    return { token: body.accessToken, id: body.user.id };
  }

  /** fetch with an optional bearer token and JSON body. */
  function call(method, path, { token, body } = {}) {
    // Headers built conditionally so "no token" really sends none.
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    // Plain fetch: Node 24 ships it.
    return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  /* ---------------------------------------------------------------- reads */

  test('GET /me without a token is 401', async () => {
    // The trust boundary: no token, no profile.
    assert.equal((await call('GET', '/api/users/me')).status, 401);
  });

  test('GET /me returns the ProfileResponse shape, self=true, no secrets', async () => {
    // Fresh account so defaults are known.
    const me = await signUp('me');
    const res = await call('GET', '/api/users/me', { token: me.token });
    assert.equal(res.status, 200);
    // Raw text first, to catch a leaked field under any key.
    const raw = await res.text();
    assert.ok(!raw.includes('passwordHash') && !raw.includes('password_hash'));
    const body = JSON.parse(raw);
    // Keys Profile.tsx reads; a missing one renders as "undefined" silently.
    for (const key of ['id', 'username', 'fullName', 'headline', 'bio', 'avatarUrl', 'location',
      'timezone', 'isProvider', 'verificationStatus', 'ratingAvg', 'ratingCount',
      'followerCount', 'followingCount', 'skills', 'experience', 'education', 'projects', 'links']) {
      assert.ok(key in body, `missing ${key}`);
    }
    // Email is not part of a profile — it is private to /api/auth/me.
    assert.ok(!('email' in body));
    assert.equal(body.id, me.id);
    assert.equal(body.self, true);
    assert.equal(body.followedByViewer, null);
    // Column defaults from migration 0002.
    assert.equal(body.timezone, 'Asia/Kolkata');
    assert.equal(body.followerCount, 0);
  });

  test('GET /:id works anonymously with followedByViewer=null', async () => {
    const target = await signUp('anon-target');
    const res = await call('GET', `/api/users/${target.id}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.self, false);
    assert.equal(body.followedByViewer, null);
  });

  test('GET /:id with an invalid token degrades to anonymous, not 401', async () => {
    // Public read: a stale token must not lock someone out of a profile page.
    const target = await signUp('stale-target');
    const res = await call('GET', `/api/users/${target.id}`, { token: 'not-a-jwt' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).followedByViewer, null);
  });

  test('GET /:id: malformed id is 400, unknown id is 404', async () => {
    // 400 before the DB, so pg never raises 22P02 -> 500.
    assert.equal((await call('GET', '/api/users/not-a-uuid')).status, 400);
    // Well-formed but absent.
    const res = await call('GET', `/api/users/${GHOST_ID}`);
    assert.equal(res.status, 404);
    // The UI shows this sentence verbatim.
    assert.equal((await res.json()).message, 'User not found');
  });

  /* -------------------------------------------------------------- follows */

  test('follow is 201 then 200 (idempotent), and counters move once', async () => {
    const a = await signUp('fa');
    const b = await signUp('fb');
    // First follow creates the edge.
    assert.equal((await call('POST', `/api/users/${b.id}/follow`, { token: a.token })).status, 201);
    // Second is a no-op, reported as 200 not an error.
    assert.equal((await call('POST', `/api/users/${b.id}/follow`, { token: a.token })).status, 200);
    // Viewer context and target counters.
    const seen = await (await call('GET', `/api/users/${b.id}`, { token: a.token })).json();
    assert.equal(seen.followedByViewer, true);
    assert.equal(seen.followerCount, 1);
    // The actor's own following count.
    const mine = await (await call('GET', '/api/users/me', { token: a.token })).json();
    assert.equal(mine.followingCount, 1);
  });

  test('unfollow is 204, drops counters, and stays 204 when repeated', async () => {
    const a = await signUp('ua');
    const b = await signUp('ub');
    await call('POST', `/api/users/${b.id}/follow`, { token: a.token });
    // Real removal.
    assert.equal((await call('DELETE', `/api/users/${b.id}/follow`, { token: a.token })).status, 204);
    // Nothing left to remove — still the desired end state.
    assert.equal((await call('DELETE', `/api/users/${b.id}/follow`, { token: a.token })).status, 204);
    // Even for a user that never existed (donor parity: no existence check).
    assert.equal((await call('DELETE', `/api/users/${GHOST_ID}/follow`, { token: a.token })).status, 204);
    const seen = await (await call('GET', `/api/users/${b.id}`, { token: a.token })).json();
    assert.equal(seen.followedByViewer, false);
    assert.equal(seen.followerCount, 0);
  });

  test('self-follow is rejected with 400', async () => {
    const a = await signUp('self');
    const res = await call('POST', `/api/users/${a.id}/follow`, { token: a.token });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).message, 'You cannot follow yourself');
  });

  test('following an unknown user is 404', async () => {
    const a = await signUp('ghost');
    assert.equal((await call('POST', `/api/users/${GHOST_ID}/follow`, { token: a.token })).status, 404);
  });

  test('follow and unfollow without a token are 401', async () => {
    const b = await signUp('noauth');
    assert.equal((await call('POST', `/api/users/${b.id}/follow`)).status, 401);
    assert.equal((await call('DELETE', `/api/users/${b.id}/follow`)).status, 401);
  });

  /* ---------------------------------------------------------- PATCH /me */

  test('PATCH /me edits fields, "" clears to null, omitted keys are untouched', async () => {
    const a = await signUp('edit');
    // Set two fields.
    let res = await call('PATCH', '/api/users/me', { token: a.token, body: { headline: '  Mentor  ', location: 'Pune' } });
    assert.equal(res.status, 200);
    let body = await res.json();
    // Trimmed on the way in.
    assert.equal(body.headline, 'Mentor');
    assert.equal(body.location, 'Pune');
    // Clear one, leave the other alone.
    res = await call('PATCH', '/api/users/me', { token: a.token, body: { headline: '' } });
    body = await res.json();
    assert.equal(body.headline, null);
    assert.equal(body.location, 'Pune');
    // The edit is visible to other viewers too, not just echoed.
    const pub = await (await call('GET', `/api/users/${a.id}`)).json();
    assert.equal(pub.location, 'Pune');
  });

  test('PATCH /me rejects bad input with 400', async () => {
    const a = await signUp('bad');
    // Each body below must be refused; one loop keeps the cases visible.
    for (const body of [
      { fullName: '   ' },
      { headline: 'x'.repeat(201) },
      { avatarUrl: 'javascript:alert(1)' },
      { timezone: 'Mars/Olympus' },
      { isProvider: 'yes' },
      { skills: [{ name: 'Go' }] },
      [],
    ]) {
      const res = await call('PATCH', '/api/users/me', { token: a.token, body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  test('PATCH /me without a token is 401', async () => {
    assert.equal((await call('PATCH', '/api/users/me', { body: { headline: 'x' } })).status, 401);
  });
});

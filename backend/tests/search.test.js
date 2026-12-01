/**
 * backend/tests/search.test.js — GET /api/users/search over real HTTP.
 *
 * Hermetic: runs on the in-memory stores in the default `node --test` run.
 * The same file runs against Postgres when the shell sets USER_REPOSITORY=pg
 * and DATABASE_URL (see the wave-2 report for the exact command).
 *
 * The store is shared across tests in one server process, so every test tags
 * its users' names with a unique token and searches for that token — results
 * from other tests can never leak into an assertion.
 */
// node:test + node:assert only — the repo's zero-test-dependency rule.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Shared harness: spawns src/server.js on a free port.
import { startServer, uniqueEmail, postJson } from './helpers/serverProcess.js';

describe('users: search', () => {
  // One server for the suite.
  let server;
  // Its base URL.
  let base;
  // startServer inherits the shell env, so USER_REPOSITORY=pg + DATABASE_URL
  // set on the command line point this same suite at Postgres.
  before(async () => {
    server = await startServer();
    base = server.baseUrl;
  });
  // Always stop the child process.
  after(async () => { await server?.stop(); });

  /** Unique letters-only token; digits-free so it reads as part of a name. */
  function tag() {
    // Random letters keep names valid and make each test's set disjoint.
    return Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');
  }

  /** Register a user with a chosen full name; returns { token, id }. */
  async function signUp(fullName) {
    // Real register endpoint, so the token is genuine.
    const res = await postJson(base, '/api/auth/register', {
      fullName, email: uniqueEmail('s'), password: 'a-valid-password-123',
    });
    // A failed signup would make the search assertions meaningless.
    assert.equal(res.status, 201);
    const body = await res.json();
    return { token: body.accessToken, id: body.user.id };
  }

  /** GET /api/users/search with the given params (raw strings, URL-encoded here). */
  function search(params, token) {
    // URLSearchParams encodes %, quotes and spaces exactly as a browser would.
    const qs = new URLSearchParams(params).toString();
    return fetch(`${base}/api/users/search?${qs}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  }

  test('without a token it is 401', async () => {
    // Search is auth-required (anti-enumeration), unlike GET /:id.
    assert.equal((await search({ q: 'a' })).status, 401);
  });

  test('matches a name substring case-insensitively, with the UserSummary shape', async () => {
    const t = tag();
    const target = await signUp(`Ananya ${t}`);
    const viewer = await signUp(`Viewer ${tag()}`);
    // Mixed case and a fragment: ILIKE '%...%' semantics.
    const res = await search({ q: t.slice(2, 8).toUpperCase() }, viewer.token);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.totalElements, 1);
    assert.equal(body.content[0].id, target.id);
    // The keys the Search page's PersonCard reads, and no secrets.
    assert.deepEqual(Object.keys(body.content[0]).sort(), [
      'avatarUrl', 'followedByViewer', 'fullName', 'headline', 'id', 'isProvider',
      'location', 'ratingAvg', 'ratingCount', 'username',
    ]);
    // Signed-in viewer who doesn't follow: false, not null.
    assert.equal(body.content[0].followedByViewer, false);
    // Follow, then search again: the card reflects the edge.
    await fetch(`${base}/api/users/${target.id}/follow`, { method: 'POST', headers: { Authorization: `Bearer ${viewer.token}` } });
    const again = await (await search({ q: t }, viewer.token)).json();
    assert.equal(again.content[0].followedByViewer, true);
  });

  test('no match is an empty page, not an error', async () => {
    const viewer = await signUp(`Viewer ${tag()}`);
    const body = await (await search({ q: `nobody${tag()}` }, viewer.token)).json();
    assert.deepEqual(body.content, []);
    assert.equal(body.totalElements, 0);
    assert.equal(body.hasNext, false);
  });

  test('pagination: size is capped at 50 and pages split the result set', async () => {
    const t = tag();
    // Three matches, so size=2 gives a full first page and a one-row second.
    for (const n of ['One', 'Two', 'Three']) await signUp(`${n} ${t}`);
    const viewer = await signUp(`Viewer ${tag()}`);
    // Over-asking is clamped, not refused.
    const capped = await (await search({ q: t, size: '500' }, viewer.token)).json();
    assert.equal(capped.size, 50);
    assert.equal(capped.totalElements, 3);
    // First page.
    const p0 = await (await search({ q: t, size: '2', page: '0' }, viewer.token)).json();
    assert.equal(p0.content.length, 2);
    assert.equal(p0.hasNext, true);
    assert.equal(p0.totalPages, 2);
    // Second page holds the remaining row, with no overlap.
    const p1 = await (await search({ q: t, size: '2', page: '1' }, viewer.token)).json();
    assert.equal(p1.content.length, 1);
    assert.equal(p1.hasNext, false);
    const ids = new Set([...p0.content, ...p1.content].map((u) => u.id));
    assert.equal(ids.size, 3);
  });

  test('injection-shaped input is matched literally', async () => {
    const t = tag();
    // An underscore name and a near-twin that an unescaped `_` wildcard would also match.
    const under = await signUp(`A_b ${t}`);
    await signUp(`Axb ${t}`);
    const viewer = await signUp(`Viewer ${tag()}`);
    // `_` must be a literal underscore, not "any one character".
    const lit = await (await search({ q: `A_b ${t}` }, viewer.token)).json();
    assert.deepEqual(lit.content.map((u) => u.id), [under.id]);
    // `%` must be a literal percent: only names containing "%" may come back.
    const pct = await search({ q: '%' }, viewer.token);
    assert.equal(pct.status, 200);
    for (const u of (await pct.json()).content) assert.ok(u.fullName.includes('%'));
    // Classic SQL injection: parameterised, so it is just a string that matches nobody.
    const sqli = await search({ q: `'; DROP TABLE app_user; --` }, viewer.token);
    assert.equal(sqli.status, 200);
    assert.equal((await sqli.json()).totalElements, 0);
    // And the table is still there: the earlier user is still findable.
    assert.equal((await (await search({ q: `A_b ${t}` }, viewer.token)).json()).totalElements, 1);
  });

  test('location and provider filters narrow the results', async () => {
    const t = tag();
    const a = await signUp(`Prov ${t}`);
    await signUp(`Plain ${t}`);
    // Make one provider in Pune via the real PATCH path.
    await fetch(`${base}/api/users/me`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ isProvider: true, location: 'Pune' }),
    });
    const viewer = await signUp(`Viewer ${tag()}`);
    const prov = await (await search({ q: t, provider: 'true' }, viewer.token)).json();
    assert.deepEqual(prov.content.map((u) => u.id), [a.id]);
    const loc = await (await search({ q: t, location: 'pun' }, viewer.token)).json();
    assert.deepEqual(loc.content.map((u) => u.id), [a.id]);
  });

  test('bad parameters are 400', async () => {
    const viewer = await signUp(`Viewer ${tag()}`);
    // Each must be refused with a reason rather than silently reinterpreted.
    for (const params of [
      { page: '-1' }, { page: '1.5' }, { page: '501' }, { size: 'ten' },
      { provider: 'yes' }, { skill: 'React' }, { q: 'x'.repeat(101) },
    ]) {
      assert.equal((await search(params, viewer.token)).status, 400, JSON.stringify(params));
    }
    // Repeated params arrive as an array: refused, not coerced.
    const dup = await fetch(`${base}/api/users/search?q=a&q=b`, { headers: { Authorization: `Bearer ${viewer.token}` } });
    assert.equal(dup.status, 400);
  });
});

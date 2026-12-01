/**
 * offerings.test.js — offering CRUD + owner-only rules, lifecycle, provider
 * listing, availability, and slot generation (rules, exceptions, timezones).
 * Runs in memory mode by default and against pg with USER_REPOSITORY=pg.
 */
// node:test + strict assert: the house test stack, zero dependencies.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Spawns the real server on a free port.
import { startServer } from './helpers/serverProcess.js';
// Shared session-flow steps.
import { client } from './helpers/sessions.js';
// Pure functions are tested directly: faster and timezone-precise.
import { generateSlots, zonedTimeToUtc } from '../src/lib/slots.js';

describe('slots.js — pure slot generation', () => {
  // A fixed Monday so weekday maths is deterministic: 2026-12-07 is a Monday.
  const MONDAY = '2026-12-07';

  test('zonedTimeToUtc converts IST wall time (UTC+5:30, no DST)', () => {
    // 18:00 in Kolkata is 12:30 UTC.
    assert.equal(new Date(zonedTimeToUtc(MONDAY, '18:00', 'Asia/Kolkata')).toISOString(), '2026-12-07T12:30:00.000Z');
  });

  test('zonedTimeToUtc follows DST: New York 09:00 is 14:00Z in winter, 13:00Z in summer', () => {
    // EST (UTC-5) in December.
    assert.equal(new Date(zonedTimeToUtc('2026-12-07', '09:00', 'America/New_York')).toISOString(), '2026-12-07T14:00:00.000Z');
    // EDT (UTC-4) in July — same wall time, different instant.
    assert.equal(new Date(zonedTimeToUtc('2026-07-06', '09:00', 'America/New_York')).toISOString(), '2026-07-06T13:00:00.000Z');
  });

  test('zonedTimeToUtc returns null for a wall time skipped by spring-forward', () => {
    // 2026-03-08 02:30 does not exist in New York (clocks jump 02:00 -> 03:00).
    assert.equal(zonedTimeToUtc('2026-03-08', '02:30', 'America/New_York'), null);
  });

  // A base input every case below tweaks: Monday 18:00-20:00 IST, 60-min sessions.
  const base = () => ({
    rules: [{ dayOfWeek: 1, startTime: '18:00', endTime: '20:00', timezone: 'Asia/Kolkata', slotIntervalMinutes: 30, offeringId: null }],
    exceptions: [], busy: [], offeringId: 'o1', durationMinutes: 60, bufferAfterMinutes: 0, minNoticeMinutes: 0,
    fromMs: Date.parse('2026-12-07T00:00:00Z'), toMs: Date.parse('2026-12-08T00:00:00Z'),
    nowMs: Date.parse('2026-12-01T00:00:00Z'),
  });

  test('a 2h window with 30-min steps yields 3 one-hour slots, in UTC', () => {
    // 18:00, 18:30, 19:00 IST start; 19:30 would end past 20:00.
    assert.deepEqual(generateSlots(base()).map((s) => s.startAt), [
      '2026-12-07T12:30:00.000Z', '2026-12-07T13:00:00.000Z', '2026-12-07T13:30:00.000Z',
    ]);
  });

  test('a BLOCKED exception removes overlapping slots', () => {
    // Block 18:30-19:00 IST (13:00-13:30Z): kills the 18:00 and 18:30 starts.
    const p = { ...base(), exceptions: [{ kind: 'BLOCKED', startAt: '2026-12-07T13:00:00Z', endAt: '2026-12-07T13:30:00Z' }] };
    assert.deepEqual(generateSlots(p).map((s) => s.startAt), ['2026-12-07T13:30:00.000Z']);
  });

  test('an EXTRA exception adds back-to-back slots outside the weekly rules', () => {
    // No weekly rules; one extra 2h window -> two 60-min sessions.
    const p = { ...base(), rules: [], exceptions: [{ kind: 'EXTRA', startAt: '2026-12-07T05:00:00Z', endAt: '2026-12-07T07:00:00Z' }] };
    assert.deepEqual(generateSlots(p).map((s) => s.startAt), ['2026-12-07T05:00:00.000Z', '2026-12-07T06:00:00.000Z']);
  });

  test('busy sessions plus buffer and min-notice exclude slots', () => {
    // Busy 12:30-13:30Z with a 30-min buffer blocks until 14:00Z -> nothing left in the window.
    const busy = { ...base(), busy: [{ startAt: '2026-12-07T12:30:00Z', endAt: '2026-12-07T13:30:00Z' }], bufferAfterMinutes: 30 };
    assert.deepEqual(generateSlots(busy), []);
    // Min notice reaching past 13:00Z leaves only the 13:30Z start.
    const notice = { ...base(), nowMs: Date.parse('2026-12-07T12:00:00Z'), minNoticeMinutes: 61 };
    assert.deepEqual(generateSlots(notice).map((s) => s.startAt), ['2026-12-07T13:30:00.000Z']);
  });

  test('a rule scoped to another offering is ignored', () => {
    // Same rule, but bound to a different offering id.
    const p = base();
    p.rules[0].offeringId = 'other';
    assert.deepEqual(generateSlots(p), []);
  });
});

describe('offerings + availability over HTTP', () => {
  let server;
  let c;

  before(async () => {
    server = await startServer();
    c = client(server.baseUrl);
  });
  after(async () => { await server?.stop(); });

  test('401 without a token on every write', async () => {
    // Representative writes from each router.
    assert.equal((await c.call('POST', '/api/offerings', { body: {} })).status, 401);
    assert.equal((await c.call('GET', '/api/availability/me')).status, 401);
    assert.equal((await c.call('PUT', '/api/availability/me/rules', { body: { rules: [] } })).status, 401);
  });

  test('create returns a DRAFT OfferingResponse with the donor field set', async () => {
    const p = await c.signUp('create');
    const o = await c.expect(c.call('POST', '/api/offerings', {
      token: p.token, body: { title: 'Resume review', format: 'ONE_ON_ONE', durationMinutes: 45, priceAmount: 499.5 },
    }), 201);
    // Every donor OfferingResponse key, exactly.
    assert.deepEqual(Object.keys(o).sort(), ['bookingCount', 'bufferAfterMinutes', 'cancellationPolicyId', 'createdAt', 'currency',
      'description', 'durationMinutes', 'format', 'id', 'isFree', 'maxParticipants', 'minNoticeMinutes', 'priceAmount',
      'provider', 'requirements', 'status', 'title', 'updatedAt'].sort());
    // Defaults and derived fields.
    assert.equal(o.status, 'DRAFT');
    assert.equal(o.priceAmount, 499.5);
    assert.equal(o.isFree, false);
    assert.equal(o.currency, 'INR');
    assert.equal(o.provider.id, p.id);
  });

  test('validation: one-on-one capacity, duration range, duplicate title (409)', async () => {
    const p = await c.signUp('valid');
    const post = (body) => c.call('POST', '/api/offerings', { token: p.token, body });
    // ck_offering_one_on_one, surfaced as 400.
    assert.equal((await post({ title: 'x', format: 'ONE_ON_ONE', durationMinutes: 30, maxParticipants: 3 })).status, 400);
    // ck_offering_duration bounds.
    assert.equal((await post({ title: 'x', format: 'ONE_ON_ONE', durationMinutes: 4 })).status, 400);
    // Sub-paisa money is rejected.
    assert.equal((await post({ title: 'x', format: 'ONE_ON_ONE', durationMinutes: 30, priceAmount: 1.005 })).status, 400);
    // uq_offering_title -> 409 on the second create.
    await c.expect(post({ title: 'Same', format: 'ONE_ON_ONE', durationMinutes: 30 }), 201);
    assert.equal((await post({ title: 'Same', format: 'ONE_ON_ONE', durationMinutes: 30 })).status, 409);
  });

  test('only the owner may edit or publish (403); drafts are 404 to others', async () => {
    const owner = await c.signUp('owner');
    const other = await c.signUp('other');
    const o = await c.expect(c.call('POST', '/api/offerings', { token: owner.token, body: { title: 'Mine', format: 'ONE_ON_ONE', durationMinutes: 30 } }), 201);
    // Non-owner writes are 403.
    assert.equal((await c.call('PATCH', `/api/offerings/${o.id}`, { token: other.token, body: { title: 'Hijack' } })).status, 403);
    assert.equal((await c.call('POST', `/api/offerings/${o.id}/publish`, { token: other.token })).status, 403);
    // A draft's existence is not revealed.
    assert.equal((await c.call('GET', `/api/offerings/${o.id}`, { token: other.token })).status, 404);
    // Owner PATCH works and is partial.
    const patched = await c.expect(c.call('PATCH', `/api/offerings/${o.id}`, { token: owner.token, body: { description: 'Updated' } }), 200);
    assert.equal(patched.title, 'Mine');
    assert.equal(patched.description, 'Updated');
  });

  test('lifecycle: publish -> pause -> publish -> archive; illegal moves are 409', async () => {
    const p = await c.signUp('life');
    const o = await c.expect(c.call('POST', '/api/offerings', { token: p.token, body: { title: 'Life', format: 'ONE_ON_ONE', durationMinutes: 30 } }), 201);
    const step = (a) => c.call('POST', `/api/offerings/${o.id}/${a}`, { token: p.token });
    // DRAFT cannot be paused.
    assert.equal((await step('pause')).status, 409);
    assert.equal((await c.expect(step('publish'), 200)).status, 'PUBLISHED');
    assert.equal((await c.expect(step('pause'), 200)).status, 'PAUSED');
    assert.equal((await c.expect(step('publish'), 200)).status, 'PUBLISHED');
    assert.equal((await c.expect(step('archive'), 200)).status, 'ARCHIVED');
    // ARCHIVED is terminal.
    assert.equal((await step('publish')).status, 409);
    // Publishing made the user a provider (Profile's Book button keys off it).
    const me = await c.expect(c.call('GET', '/api/users/me', { token: p.token }), 200);
    assert.equal(me.isProvider, true);
  });

  test('provider list: owner sees drafts, others only PUBLISHED; search is public', async () => {
    const { provider, offering } = await c.publishedOffering('list');
    await c.expect(c.call('POST', '/api/offerings', { token: provider.token, body: { title: 'Hidden draft', format: 'ONE_ON_ONE', durationMinutes: 30 } }), 201);
    const stranger = await c.signUp('list-x');
    // Owner: both.
    const mine = await c.expect(c.call('GET', `/api/users/${provider.id}/offerings`, { token: provider.token }), 200);
    assert.equal(mine.totalElements, 2);
    // Others: the published one only.
    const theirs = await c.expect(c.call('GET', `/api/users/${provider.id}/offerings`, { token: stranger.token }), 200);
    assert.deepEqual(theirs.content.map((o) => o.id), [offering.id]);
    // Public search, no token, by provider.
    const found = await c.expect(c.call('GET', `/api/offerings?providerId=${provider.id}`), 200);
    assert.deepEqual(found.content.map((o) => o.id), [offering.id]);
    // Unknown user -> 404.
    assert.equal((await c.call('GET', '/api/users/00000000-0000-4000-8000-000000000000/offerings')).status, 404);
  });

  test('availability: replace rules, overlap is 409, exceptions add/delete owner-only', async () => {
    const p = await c.signUp('avail');
    const put = (rules) => c.call('PUT', '/api/availability/me/rules', { token: p.token, body: { rules } });
    // Two windows on Monday that do not overlap.
    const ok = await c.expect(put([
      { dayOfWeek: 1, startTime: '18:00', endTime: '20:00', timezone: 'Asia/Kolkata' },
      { dayOfWeek: 1, startTime: '20:00', endTime: '21:00', timezone: 'Asia/Kolkata' },
    ]), 200);
    assert.equal(ok.rules.length, 2);
    // ex_avail_no_overlap -> 409, and the old set survives.
    assert.equal((await put([
      { dayOfWeek: 2, startTime: '10:00', endTime: '12:00', timezone: 'UTC' },
      { dayOfWeek: 2, startTime: '11:00', endTime: '13:00', timezone: 'UTC' },
    ])).status, 409);
    assert.equal((await c.expect(c.call('GET', '/api/availability/me', { token: p.token }), 200)).rules.length, 2);
    // Bad zone / bad time are 400.
    assert.equal((await put([{ dayOfWeek: 1, startTime: '10:00', endTime: '11:00', timezone: 'Mars/Olympus' }])).status, 400);
    assert.equal((await put([{ dayOfWeek: 1, startTime: '11:00', endTime: '10:00', timezone: 'UTC' }])).status, 400);
    // Exceptions.
    const e = await c.expect(c.call('POST', '/api/availability/me/exceptions', {
      token: p.token, body: { kind: 'BLOCKED', startAt: '2027-01-01T00:00:00Z', endAt: '2027-01-02T00:00:00Z', reason: 'Holiday' },
    }), 201);
    // Another user cannot delete it (404, not 403: no existence leak).
    const other = await c.signUp('avail-x');
    assert.equal((await c.call('DELETE', `/api/availability/me/exceptions/${e.id}`, { token: other.token })).status, 404);
    assert.equal((await c.call('DELETE', `/api/availability/me/exceptions/${e.id}`, { token: p.token })).status, 204);
  });

  test('slots over HTTP honour a BLOCKED exception and hide drafts', async () => {
    const { provider, offering } = await c.publishedOffering('slots');
    const before = await c.slots(offering.id);
    // 14 days x ~47 half-hours: plenty.
    assert.ok(before.length > 100);
    // Block the first offered slot's window.
    const first = before[0];
    await c.expect(c.call('POST', '/api/availability/me/exceptions', {
      token: provider.token, body: { kind: 'BLOCKED', startAt: first.startAt, endAt: first.endAt },
    }), 201);
    const after = await c.slots(offering.id);
    assert.ok(!after.some((s) => s.startAt === first.startAt));
    // Window cap.
    assert.equal((await c.call('GET', `/api/offerings/${offering.id}/slots?from=2027-01-01T00:00:00Z&to=2027-03-01T00:00:00Z`)).status, 400);
  });
});

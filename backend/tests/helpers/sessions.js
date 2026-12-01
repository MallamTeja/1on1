/**
 * tests/helpers/sessions.js — shared HTTP steps for the offerings and
 * bookings suites: sign up, publish an offering with always-open availability,
 * pick bookable slots, request a booking.
 *
 * The same helpers run against the memory store (hermetic default) and pg
 * (USER_REPOSITORY=pg), so a scenario is written once and proves both.
 */
// The shared server + unique-email helpers every suite uses.
import { uniqueEmail, postJson } from './serverProcess.js';
// Strict assertions: a helper step failing should fail loudly at the step.
import assert from 'node:assert/strict';
// Clock-stub plumbing: a temp offset file the preloaded stub reads.
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A temp offset file for clockStub.js plus the startServer options that wire
 * it in. Suites that must move server time (start/complete/no-show gates)
 * pass `serverOptions` to startServer and `offsetFile` to client().
 */
export function serverClock() {
  // One file per suite process; the stub re-reads it on every Date.now().
  const offsetFile = join(tmpdir(), `clock-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
  // Start at real time.
  writeFileSync(offsetFile, '0');
  return {
    offsetFile,
    serverOptions: { env: { CLOCK_OFFSET_FILE: offsetFile }, preload: fileURLToPath(new URL('./clockStub.js', import.meta.url)) },
    // Cleanup for after().
    cleanup: () => rmSync(offsetFile, { force: true }),
  };
}

/** Build a small client bound to one server base URL (+ optional clock file). */
export function client(base, { offsetFile = null } = {}) {
  /** fetch with optional bearer token and JSON body. */
  const call = (method, path, { token, body } = {}) => {
    // Only the headers this request actually needs.
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };

  /** Register a fresh account -> { token, id, email }. */
  const signUp = async (label) => {
    // Kept so a test can log in again after moving the server clock.
    const email = uniqueEmail(label);
    const res = await postJson(base, '/api/auth/register', {
      fullName: `Test ${label}`, email, password: 'a-valid-password-123',
    });
    // A failed signup would make every later assertion misleading.
    assert.equal(res.status, 201);
    const body = await res.json();
    return { token: body.accessToken, id: body.user.id, email };
  };

  /** Fresh access token for an existing user (mutates and returns `user`). */
  const relogin = async (user) => {
    const res = await postJson(base, '/api/auth/login', { email: user.email, password: 'a-valid-password-123' });
    assert.equal(res.status, 200);
    // Tokens minted before a clock jump are expired in the shifted time.
    user.token = (await res.json()).accessToken;
    return user;
  };

  /** JSON body of a response, asserting the status first (message on failure). */
  const expect = async (resPromise, status) => {
    const res = await resPromise;
    const text = await res.text();
    // Include the body so a wrong status explains itself in the test output.
    assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${text}`);
    return text ? JSON.parse(text) : null;
  };

  /**
   * A provider with one PUBLISHED offering and availability on every day,
   * 00:00-23:59 UTC every 30 min — so tests can book any half-hour slot.
   */
  const publishedOffering = async (label, overrides = {}) => {
    const provider = await signUp(`${label}-prov`);
    const offering = await expect(call('POST', '/api/offerings', {
      token: provider.token,
      // minNotice 0 so near-future slots (1-3 h bands) are bookable.
      body: { title: `Session ${label}`, format: 'ONE_ON_ONE', durationMinutes: 30, priceAmount: 999, minNoticeMinutes: 0, ...overrides },
    }), 201);
    // Seven provider-wide windows, one per ISO weekday.
    const rules = [1, 2, 3, 4, 5, 6, 7].map((dayOfWeek) => ({ dayOfWeek, startTime: '00:00', endTime: '23:59', timezone: 'UTC' }));
    await expect(call('PUT', '/api/availability/me/rules', { token: provider.token, body: { rules } }), 200);
    await expect(call('POST', `/api/offerings/${offering.id}/publish`, { token: provider.token }), 200);
    return { provider, offering };
  };

  /** Bookable slot starts for an offering (default window: next 14 days). */
  const slots = async (offeringId, token) => {
    const body = await expect(call('GET', `/api/offerings/${offeringId}/slots`, { token }), 200);
    return body.slots;
  };

  /** First offered slot starting at least `minHours` from now. */
  const slotAtLeast = async (offeringId, minHours, token) => {
    const cutoff = Date.now() + minHours * 3_600_000;
    const s = (await slots(offeringId, token)).find((x) => Date.parse(x.startAt) >= cutoff);
    // Availability covers every day, so this cannot be missing.
    assert.ok(s, `no slot ${minHours}h out`);
    return s.startAt;
  };

  /** Requester asks for `startAt` (priority 1) -> BookingResponse. */
  const requestBooking = async (offeringId, requester, startAt, extra = {}) =>
    expect(call('POST', `/api/offerings/${offeringId}/bookings`, {
      token: requester.token, body: { preferredSlots: [{ startAt, priority: 1 }], ...extra },
    }), 201);

  /** POST /api/bookings/:id/:action -> raw Response (status asserted by caller). */
  const act = (bookingId, action, who, body) => call('POST', `/api/bookings/${bookingId}/${action}`, { token: who.token, body });

  /**
   * Move the SERVER clock so its "now" is at least `targetMs` (never back: a
   * backwards jump would make tokens minted "later" look issued in the
   * future). Tokens minted before a jump expire in server time, so every
   * user passed in is logged in again.
   */
  const jumpTo = async (targetMs, users = []) => {
    // Only meaningful for a suite started with serverClock().
    assert.ok(offsetFile, 'jumpTo needs a client created with { offsetFile }');
    const current = Number(readFileSync(offsetFile, 'utf8')) || 0;
    // Offset that makes server-now == targetMs, never smaller than before.
    writeFileSync(offsetFile, String(Math.max(current, targetMs - Date.now())));
    for (const u of users) await relogin(u);
  };

  /** Drive an ACCEPTED booking through start + complete at its agreed time. */
  const complete = async (booking, provider, requester) => {
    // One minute past the agreed start: inside both gates.
    await jumpTo(Date.parse(booking.scheduledStartAt) + 60_000, [provider, requester]);
    await expect(act(booking.id, 'start', provider), 200);
    return expect(act(booking.id, 'complete', requester), 200);
  };

  return { call, signUp, relogin, expect, publishedOffering, slots, slotAtLeast, requestBooking, act, jumpTo, complete };
}

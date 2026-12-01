/**
 * bookings.test.js — requesting a session, the whole state machine (every
 * legal move, illegal moves -> 409, wrong party -> 403), the double-accept
 * race, mock payment, and cancellation/no-show refund maths.
 *
 * Runs hermetically in memory mode. Under USER_REPOSITORY=pg the SAME race
 * test fires two accepts in parallel against Postgres, where only the
 * ex_booking_provider_no_overlap exclusion constraint can stop the second.
 */
// House test stack.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
// Real server per suite.
import { startServer } from './helpers/serverProcess.js';
// Shared session-flow steps.
import { client, serverClock } from './helpers/sessions.js';
// Pure money maths is checked directly too.
import { cancellationQuote, canTransition, TRANSITIONS } from '../src/lib/sessionRules.js';
// Clock-stub plumbing: a temp offset file, located via tmpdir, read by the stub.
import { writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// Direct SQL for the history assertion under pg (pure-JS driver).
import pg from 'pg';

describe('sessionRules.js — pure', () => {
  // The seeded STANDARD policy's rules, as the repositories return them.
  const RULES = [
    { id: 1, cancelledBy: 'REQUESTER', minHoursBefore: 3, feePercent: 10, label: '>3h' },
    { id: 2, cancelledBy: 'REQUESTER', minHoursBefore: 1, feePercent: 20, label: '1-3h' },
    { id: 3, cancelledBy: 'REQUESTER', minHoursBefore: 0, feePercent: 50, label: '<1h' },
    { id: 4, cancelledBy: 'PROVIDER', minHoursBefore: 0, feePercent: 0, label: 'provider' },
  ];
  // A fixed "now" and a session 10 hours later.
  const now = Date.parse('2026-12-07T00:00:00Z');
  const at = (h) => new Date(now + h * 3_600_000).toISOString();
  const quote = (side, hours, status = 'ACCEPTED', paid = 999) =>
    cancellationQuote({ status, side, paidAmount: paid, scheduledStartAt: at(hours), nowMs: now, rules: RULES });

  test('PRD §15 bands: 10% / 20% / 50% fee by hours before; fee + refund = paid', () => {
    // More than 3 hours.
    assert.deepEqual([quote('REQUESTER', 10).feeAmount, quote('REQUESTER', 10).refundAmount], [99.9, 899.1]);
    // Band edges are inclusive at the lower bound: exactly 3h is the >=3h band.
    assert.equal(quote('REQUESTER', 3).feeAmount, 99.9);
    // 1-3 hours.
    assert.deepEqual([quote('REQUESTER', 2).feeAmount, quote('REQUESTER', 2).refundAmount], [199.8, 799.2]);
    // Under an hour, and after the start (negative) both land in the last band.
    assert.equal(quote('REQUESTER', 0.5).refundAmount, 499.5);
    assert.equal(quote('REQUESTER', -1).refundAmount, 499.5);
    // The sum always equals what was paid (ck_cancel_money).
    for (const h of [10, 2, 0.5]) { const q = quote('REQUESTER', h); assert.equal(q.feeAmount + q.refundAmount, 999); }
  });

  test('provider cancel = 100% refund; REQUESTED cancel = 100%; free = no money', () => {
    assert.equal(quote('PROVIDER', 0.1).refundAmount, 999);
    assert.equal(quote('REQUESTER', 0.1, 'REQUESTED').refundAmount, 999);
    assert.deepEqual([quote('REQUESTER', 10, 'ACCEPTED', 0).feeAmount, quote('REQUESTER', 10, 'ACCEPTED', 0).refundAmount], [0, 0]);
  });

  test('transition table: terminal statuses go nowhere; COMPLETED needs IN_PROGRESS', () => {
    for (const s of ['REJECTED', 'CANCELLED', 'COMPLETED', 'NO_SHOW']) assert.deepEqual(TRANSITIONS[s], []);
    assert.equal(canTransition('ACCEPTED', 'COMPLETED'), false);
    assert.equal(canTransition('IN_PROGRESS', 'COMPLETED'), true);
  });
});

describe('bookings over HTTP', () => {
  let server;
  let c;

  before(async () => {
    server = await startServer();
    c = client(server.baseUrl);
  });
  after(async () => { await server?.stop(); });

  test('401 without a token', async () => {
    assert.equal((await c.call('GET', '/api/bookings/me?role=requester')).status, 401);
    assert.equal((await c.call('POST', '/api/offerings/00000000-0000-4000-8000-000000000000/bookings', { body: {} })).status, 401);
  });

  test('request: donor BookingResponse + mock payment PAID + slot validation', async () => {
    const { provider, offering } = await c.publishedOffering('req');
    const requester = await c.signUp('req-r');
    const startAt = await c.slotAtLeast(offering.id, 5);
    const b = await c.requestBooking(offering.id, requester, startAt, { requesterNote: 'Hi' });
    // Status, snapshot and computed end.
    assert.equal(b.status, 'REQUESTED');
    assert.equal(b.title, offering.title);
    assert.equal(b.scheduledStartAt, startAt);
    assert.equal(Date.parse(b.scheduledEndAt) - Date.parse(startAt), 30 * 60_000);
    assert.equal(b.preferredSlots.length, 1);
    // PRD §14: mock payment, PAID at once, full price.
    assert.deepEqual({ status: b.payment.status, amount: b.payment.amount, method: b.payment.method }, { status: 'PAID', amount: 999, method: 'MOCK' });
    // Provider sees it in their inbox; requester in theirs.
    const inbox = await c.expect(c.call('GET', '/api/bookings/me?role=provider', { token: provider.token }), 200);
    assert.ok(inbox.content.some((x) => x.id === b.id));
    // A third user cannot read it (403).
    const stranger = await c.signUp('req-x');
    assert.equal((await c.call('GET', `/api/bookings/${b.id}`, { token: stranger.token })).status, 403);
    // Same requester, same slot again -> uq_booking_live_request -> 409.
    assert.equal((await c.call('POST', `/api/offerings/${offering.id}/bookings`, {
      token: requester.token, body: { preferredSlots: [{ startAt, priority: 1 }] },
    })).status, 409);
  });

  test('request validation: own offering 400, unavailable time 409, bad slot sets 400', async () => {
    const { provider, offering } = await c.publishedOffering('val');
    const r = await c.signUp('val-r');
    const post = (who, body) => c.call('POST', `/api/offerings/${offering.id}/bookings`, { token: who.token, body });
    const s = await c.slotAtLeast(offering.id, 5);
    // Booking yourself.
    assert.equal((await post(provider, { preferredSlots: [{ startAt: s, priority: 1 }] })).status, 400);
    // A time not on the half-hour grid is not an offered slot.
    const odd = new Date(Date.parse(s) + 7 * 60_000).toISOString();
    assert.equal((await post(r, { preferredSlots: [{ startAt: odd, priority: 1 }] })).status, 409);
    // No priority 1 / duplicate priority / too many.
    assert.equal((await post(r, { preferredSlots: [{ startAt: s, priority: 2 }] })).status, 400);
    const s2 = await c.slotAtLeast(offering.id, 8);
    assert.equal((await post(r, { preferredSlots: [{ startAt: s, priority: 1 }, { startAt: s2, priority: 1 }] })).status, 400);
    assert.equal((await post(r, { preferredSlots: [] })).status, 400);
  });

  test('happy path: accept a non-first preferred slot -> start -> complete', async () => {
    const { provider, offering } = await c.publishedOffering('happy');
    const r = await c.signUp('happy-r');
    const [s1, s2] = [await c.slotAtLeast(offering.id, 5), await c.slotAtLeast(offering.id, 9)];
    const b = await c.expect(c.call('POST', `/api/offerings/${offering.id}/bookings`, {
      token: r.token, body: { preferredSlots: [{ startAt: s1, priority: 1 }, { startAt: s2, priority: 2 }] },
    }), 201);
    // Provider picks the second choice.
    const second = b.preferredSlots.find((x) => x.priority === 2);
    const accepted = await c.expect(c.act(b.id, 'accept', provider, { chosenSlotId: second.id }), 200);
    assert.equal(accepted.status, 'ACCEPTED');
    assert.equal(accepted.scheduledStartAt, s2);
    assert.ok(accepted.acceptedAt);
    assert.equal(accepted.preferredSlots.find((x) => x.id === second.id).chosen, true);
    // Only the provider starts (side rule is checked before the time gate).
    assert.equal((await c.act(b.id, 'start', r)).status, 403);
    // SECURITY: ~9 h early, start is refused (time gate), and complete is not
    // even legal from ACCEPTED (table) — so nothing unlocks reviews early.
    assert.equal((await c.act(b.id, 'start', provider)).status, 409);
    assert.equal((await c.act(b.id, 'complete', r)).status, 409);
    // The in-window start/complete path is in the clock-driven suite below.
  });

  test('reject: provider only; refunds a paid request in full', async () => {
    const { provider, offering } = await c.publishedOffering('rej');
    const r = await c.signUp('rej-r');
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 5));
    // Requester may not reject.
    assert.equal((await c.act(b.id, 'reject', r)).status, 403);
    const rej = await c.expect(c.act(b.id, 'reject', provider, { reason: 'Busy' }), 200);
    assert.equal(rej.status, 'REJECTED');
    assert.deepEqual({ status: rej.payment.status, refunded: rej.payment.refundedAmount }, { status: 'REFUNDED', refunded: 999 });
  });

  test('reschedule: either proposes, the OTHER confirms (proposer gets 403)', async () => {
    const { provider, offering } = await c.publishedOffering('resch');
    const r = await c.signUp('resch-r');
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 5));
    // REQUESTED cannot be rescheduled (table).
    assert.equal((await c.act(b.id, 'reschedule', r, { newStartAt: await c.slotAtLeast(offering.id, 20) })).status, 409);
    const accepted = await c.expect(c.act(b.id, 'accept', provider), 200);
    const newStart = await c.slotAtLeast(offering.id, 30);
    const moved = await c.expect(c.act(b.id, 'reschedule', r, { newStartAt: newStart }), 200);
    assert.equal(moved.status, 'RESCHEDULED');
    // A PROPOSAL: the agreed time is untouched until the other side confirms.
    assert.equal(moved.scheduledStartAt, accepted.scheduledStartAt);
    assert.deepEqual([moved.proposedStartAt, moved.proposedBy, moved.rescheduleCount], [newStart, r.id, 0]);
    // The proposer cannot confirm their own proposal; the provider cannot
    // `accept` over it either (accept is REQUESTED-only).
    assert.equal((await c.act(b.id, 'confirm-reschedule', r)).status, 403);
    assert.equal((await c.act(b.id, 'accept', provider)).status, 409);
    // Confirming moves the agreed time, clears the proposal, counts it.
    const confirmed = await c.expect(c.act(b.id, 'confirm-reschedule', provider), 200);
    assert.deepEqual([confirmed.status, confirmed.scheduledStartAt, confirmed.proposedStartAt, confirmed.rescheduleCount],
      ['ACCEPTED', newStart, null, 1]);
  });

  test('declining a reschedule keeps the agreed time; withdrawing works too', async () => {
    const { provider, offering } = await c.publishedOffering('resch-no');
    const r = await c.signUp('resch-no-r');
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 5));
    const accepted = await c.expect(c.act(b.id, 'accept', provider), 200);
    // Requester proposes, provider declines.
    await c.expect(c.act(b.id, 'reschedule', r, { newStartAt: await c.slotAtLeast(offering.id, 30) }), 200);
    const declined = await c.expect(c.act(b.id, 'reject-reschedule', provider), 200);
    assert.deepEqual([declined.status, declined.scheduledStartAt, declined.proposedStartAt, declined.rescheduleCount],
      ['ACCEPTED', accepted.scheduledStartAt, null, 0]);
    // Provider proposes, then withdraws their own proposal.
    await c.expect(c.act(b.id, 'reschedule', provider, { newStartAt: await c.slotAtLeast(offering.id, 40) }), 200);
    const withdrawn = await c.expect(c.act(b.id, 'reject-reschedule', provider), 200);
    assert.deepEqual([withdrawn.status, withdrawn.scheduledStartAt], ['ACCEPTED', accepted.scheduledStartAt]);
    // Declining with nothing pending is 409 (ACCEPTED is not in its `from`).
    assert.equal((await c.act(b.id, 'reject-reschedule', r)).status, 409);
  });

  test('SECURITY: proposing a far date then cancelling still pays the late-window fee', async () => {
    const { provider, offering } = await c.publishedOffering('resch-fee');
    const r = await c.signUp('resch-fee-r');
    // Agreed session ~1.6 h out: inside the 1-3 h band (20% fee).
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 1.6));
    await c.expect(c.act(b.id, 'accept', provider), 200);
    // The exploit: float a date ~12 days out, then cancel before anyone agrees.
    await c.expect(c.act(b.id, 'reschedule', r, { newStartAt: await c.slotAtLeast(offering.id, 12 * 24) }), 200);
    const out = await c.expect(c.act(b.id, 'cancel', r), 200);
    // Quoted from the AGREED start, so the 20% fee still applies.
    assert.deepEqual([out.cancellation.feeAmount, out.cancellation.refundAmount], [199.8, 799.2]);
  });

  test('SECURITY: an unavailable proposed time is 409; confirm-reschedule cannot self-accept a request', async () => {
    const { provider, offering } = await c.publishedOffering('resch-val');
    const r = await c.signUp('resch-val-r');
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 5));
    // The requester tries to accept their own REQUESTED booking via the
    // reschedule path: confirm-reschedule is RESCHEDULED-only.
    assert.equal((await c.act(b.id, 'confirm-reschedule', r)).status, 409);
    await c.expect(c.act(b.id, 'accept', provider), 200);
    // Off the half-hour grid: not an offered slot.
    const odd = new Date(Date.parse(await c.slotAtLeast(offering.id, 30)) + 7 * 60_000).toISOString();
    assert.equal((await c.act(b.id, 'reschedule', r, { newStartAt: odd })).status, 409);
    // In the past / inside min notice: also not offered.
    assert.equal((await c.act(b.id, 'reschedule', r, { newStartAt: new Date(Date.now() - 3_600_000).toISOString() })).status, 409);
  });

  test('cancel refunds per policy: requester >3h 90%, 1-3h 80%; provider 100%', async () => {
    const { provider, offering } = await c.publishedOffering('cancel');
    // One requester per booking: a requester cannot hold overlapping sessions.
    const cases = [
      { hours: 5, who: 'requester', fee: 99.9, refund: 899.1 },
      { hours: 1.6, who: 'requester', fee: 199.8, refund: 799.2 },
      { hours: 6, who: 'provider', fee: 0, refund: 999 },
    ];
    for (const k of cases) {
      const r = await c.signUp(`cancel-${k.hours}`);
      // Distinct starts so the accepts never overlap each other.
      const startAt = await c.slotAtLeast(offering.id, k.hours + cases.indexOf(k) * 0.01);
      const b = await c.requestBooking(offering.id, r, startAt);
      await c.expect(c.act(b.id, 'accept', provider), 200);
      const out = await c.expect(c.act(b.id, 'cancel', k.who === 'provider' ? provider : r, { reason: 'test' }), 200);
      assert.equal(out.status, 'CANCELLED');
      assert.ok(out.cancelledAt);
      // The PRD §15 numbers, from the stored cancellation row.
      assert.equal(out.cancellation.feeAmount, k.fee, `fee @${k.hours}h by ${k.who}`);
      assert.equal(out.cancellation.refundAmount, k.refund, `refund @${k.hours}h by ${k.who}`);
      assert.equal(out.payment.refundedAmount, k.refund);
      assert.equal(out.payment.status, k.refund === 999 ? 'REFUNDED' : 'PARTIALLY_REFUNDED');
    }
  });

  test('cancel while REQUESTED refunds in full; free bookings move no money', async () => {
    const { offering } = await c.publishedOffering('cxreq');
    const r = await c.signUp('cxreq-r');
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 5));
    const out = await c.expect(c.act(b.id, 'cancel', r), 200);
    assert.equal(out.cancellation.refundAmount, 999);
    // A free offering: PAID 0, cancel refunds 0, no refund row needed.
    const free = await c.publishedOffering('cxfree', { priceAmount: 0 });
    const r2 = await c.signUp('cxfree-r');
    const fb = await c.requestBooking(free.offering.id, r2, await c.slotAtLeast(free.offering.id, 5));
    assert.deepEqual({ s: fb.payment.status, a: fb.payment.amount }, { s: 'PAID', a: 0 });
    const fc = await c.expect(c.act(fb.id, 'cancel', r2), 200);
    assert.deepEqual([fc.cancellation.feeAmount, fc.cancellation.refundAmount, fc.payment.status], [0, 0, 'PAID']);
  });

  test('no-show before start + grace is 409 (the refund-bypass fix)', async () => {
    const { provider, offering } = await c.publishedOffering('ns-early');
    const r = await c.signUp('ns-early-r');
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 5));
    await c.expect(c.act(b.id, 'accept', provider), 200);
    // The exploit: requester claims a provider no-show hours before the start.
    const res = await c.act(b.id, 'no-show', r, { noShowParty: 'PROVIDER' });
    assert.equal(res.status, 409);
    // Nothing moved: still ACCEPTED, payment untouched.
    const after = await c.expect(c.call('GET', `/api/bookings/${b.id}`, { token: r.token }), 200);
    assert.deepEqual([after.status, after.payment.refundedAmount, after.payment.pendingRefundAmount], ['ACCEPTED', 0, 0]);
  });

  test('accept creates (or reuses) the meeting and returns its id', async () => {
    const { provider, offering } = await c.publishedOffering('meet');
    const r = await c.signUp('meet-r');
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 5));
    const accepted = await c.expect(c.act(b.id, 'accept', provider), 200);
    // The meeting id is on the accept response; the booking stores no copy.
    assert.match(accepted.meetingId, /^[0-9a-f-]{36}$/);
    assert.ok(!('meetingRoomCode' in accepted));
  });

  test('THE RACE: two requests for one slot, two parallel accepts -> exactly one wins', async () => {
    const { provider, offering } = await c.publishedOffering('race');
    const [ra, rb] = [await c.signUp('race-a'), await c.signUp('race-b')];
    const startAt = await c.slotAtLeast(offering.id, 5);
    // Both may REQUEST the same slot (REQUESTED is outside the constraint).
    const [a, b] = [await c.requestBooking(offering.id, ra, startAt), await c.requestBooking(offering.id, rb, startAt)];
    // Fire both accepts at once. On pg these run on separate pooled
    // connections; only the exclusion constraint can stop the second.
    const results = await Promise.all([c.act(a.id, 'accept', provider), c.act(b.id, 'accept', provider)]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 409], `got ${statuses}`);
    // The loser is still REQUESTED (its transition rolled back entirely).
    const loser = results[0].status === 409 ? a : b;
    const reread = await c.expect(c.call('GET', `/api/bookings/${loser.id}`, { token: provider.token }), 200);
    assert.equal(reread.status, 'REQUESTED');
    // And the slot is gone from the generator now.
    assert.ok(!(await c.slots(offering.id)).some((s) => s.startAt === startAt));
  });

  test('listing: role is required; status filter works', async () => {
    const { provider, offering } = await c.publishedOffering('lst');
    const r = await c.signUp('lst-r');
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 5));
    assert.equal((await c.call('GET', '/api/bookings/me', { token: r.token })).status, 400);
    const req = await c.expect(c.call('GET', '/api/bookings/me?role=provider&status=REQUESTED', { token: provider.token }), 200);
    assert.deepEqual(req.content.map((x) => x.id), [b.id]);
    const acc = await c.expect(c.call('GET', '/api/bookings/me?role=provider&status=ACCEPTED', { token: provider.token }), 200);
    assert.equal(acc.totalElements, 0);
  });
});

describe('no-show after the grace window (server clock moved forward)', () => {
  // Offset file the preloaded clock stub reads on every Date.now().
  const offsetFile = join(tmpdir(), `clock-${process.pid}-${Date.now()}.txt`);
  let server;
  let c;

  before(async () => {
    // Start at real time; the test advances it after booking.
    writeFileSync(offsetFile, '0');
    server = await startServer({ env: { CLOCK_OFFSET_FILE: offsetFile }, preload: fileURLToPath(new URL('./helpers/clockStub.js', import.meta.url)) });
    c = client(server.baseUrl);
  });
  after(async () => {
    await server?.stop();
    // Leave no temp files behind.
    rmSync(offsetFile, { force: true });
  });

  test('self-report is 400; counterparty report after grace -> NO_SHOW, refund PENDING, history written', async () => {
    const { provider, offering } = await c.publishedOffering('ns-late');
    const [r1, r2] = [await c.signUp('ns-late-1'), await c.signUp('ns-late-2')];
    // Two sessions ~1h and ~2h out, both accepted.
    const b1 = await c.requestBooking(offering.id, r1, await c.slotAtLeast(offering.id, 1));
    const b2 = await c.requestBooking(offering.id, r2, await c.slotAtLeast(offering.id, 2));
    await c.expect(c.act(b1.id, 'accept', provider), 200);
    await c.expect(c.act(b2.id, 'accept', provider), 200);
    // Jump the server 4 hours ahead: both sessions are now past start + 15 min.
    writeFileSync(offsetFile, String(4 * 3_600_000));
    // Tokens minted before the jump have expired in server time.
    for (const u of [provider, r1, r2]) await c.relogin(u);

    // Naming yourself is a 400 — you can only report the other party.
    assert.equal((await c.act(b2.id, 'no-show', r2, { noShowParty: 'REQUESTER' })).status, 400);
    // Requester reports the provider (party derived from role; body optional).
    const n2 = await c.expect(c.act(b2.id, 'no-show', r2), 200);
    assert.equal(n2.status, 'NO_SHOW');
    // A claim, not a payout: 100% recorded as PENDING, nothing refunded yet.
    assert.deepEqual([n2.payment.status, n2.payment.refundedAmount, n2.payment.pendingRefundAmount], ['PAID', 0, 999]);
    // Provider reports the requester: STANDARD policy is 0% -> no refund row.
    const n1 = await c.expect(c.act(b1.id, 'no-show', provider, { noShowParty: 'REQUESTER' }), 200);
    assert.deepEqual([n1.status, n1.payment.refundedAmount, n1.payment.pendingRefundAmount], ['NO_SHOW', 0, 0]);

    // History row, checked in SQL when the suite runs against Postgres.
    if (process.env.USER_REPOSITORY === 'pg' && process.env.TEST_DATABASE_URL) {
      const db = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL, ssl: false });
      await db.connect();
      try {
        const { rows } = await db.query(
          `SELECT from_status, to_status, actor_role, reason FROM booking_status_history
            WHERE booking_id = $1 ORDER BY id`, [b2.id]);
        assert.deepEqual(rows.map((x) => x.to_status), ['REQUESTED', 'ACCEPTED', 'NO_SHOW']);
        assert.deepEqual(rows.at(-1), { from_status: 'ACCEPTED', to_status: 'NO_SHOW', actor_role: 'REQUESTER', reason: 'No-show by PROVIDER' });
        // The refund row exists and is PENDING (unverified claim).
        const { rows: refunds } = await db.query(
          `SELECT r.status, r.amount::float AS amount, r.reason FROM refund r JOIN payment p ON p.id = r.payment_id WHERE p.booking_id = $1`, [b2.id]);
        assert.deepEqual(refunds, [{ status: 'PENDING', amount: 999, reason: 'NO_SHOW' }]);
      } finally {
        await db.end();
      }
    }
  });
});

describe('start/complete time gates (server clock moved forward)', () => {
  // Own server + clock file, so jumps cannot skew the shared suite's timings.
  const clock = serverClock();
  let server;
  let c;

  before(async () => {
    server = await startServer(clock.serverOptions);
    c = client(server.baseUrl, { offsetFile: clock.offsetFile });
  });
  after(async () => { await server?.stop(); clock.cleanup(); });

  test('start opens 10 min early; complete only after the agreed start; then terminal', async () => {
    const { provider, offering } = await c.publishedOffering('gate');
    const r = await c.signUp('gate-r');
    const b = await c.requestBooking(offering.id, r, await c.slotAtLeast(offering.id, 3));
    await c.expect(c.act(b.id, 'accept', provider), 200);
    const start = Date.parse(b.scheduledStartAt);
    // 15 min before: still outside the 10-min early-join window.
    await c.jumpTo(start - 15 * 60_000, [provider, r]);
    assert.equal((await c.act(b.id, 'start', provider)).status, 409);
    // 5 min before: inside the window -> IN_PROGRESS.
    await c.jumpTo(start - 5 * 60_000, [provider, r]);
    assert.equal((await c.expect(c.act(b.id, 'start', provider), 200)).status, 'IN_PROGRESS');
    // Still before the agreed start: complete is refused.
    assert.equal((await c.act(b.id, 'complete', r)).status, 409);
    // After the start: either party completes.
    await c.jumpTo(start + 60_000, [provider, r]);
    const done = await c.expect(c.act(b.id, 'complete', r), 200);
    assert.deepEqual([done.status, typeof done.endedAt], ['COMPLETED', 'string']);
    // Terminal: everything else is 409.
    for (const a of ['accept', 'cancel', 'start', 'complete']) assert.equal((await c.act(b.id, a, provider)).status, 409);
  });
});

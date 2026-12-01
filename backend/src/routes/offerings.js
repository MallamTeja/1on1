/**
 * backend/src/routes/offerings.js — session offerings, a provider's offering
 * list, bookable slots, and the provider's weekly availability.
 *
 * Mounted (server.js, peer1:wave4 block):
 *   /api/offerings                       offeringsRouter
 *   /api/users/:providerId/offerings     providerOfferingsRouter
 *   /api/availability                    availabilityRouter
 *
 * SPEC: 1on1_sb SessionOfferingController (8 endpoints) — same paths, bodies,
 * status codes and OfferingResponse field names, so the ported UI is unchanged.
 * NEW (the donor had none): availability rules/exceptions and GET /:id/slots,
 * which generates bookable times server-side (PRD §12).
 */
// Express 5 Router; rejected async handlers reach the error handler natively.
import { Router } from 'express';
// Bearer-token auth; sets req.user.id.
import { requireAuth } from '../middleware/requireAuth.js';
// HttpError for intentional, user-safe failures.
import { HttpError, badRequest } from '../lib/httpError.js';
// Offering/availability storage (pg or memory, chosen at import).
import * as offeringsRepo from '../repositories/offeringRepository.js';
// Live bookings feed slot generation and bookingCount.
import * as bookingsRepo from '../repositories/bookingRepository.js';
// Profiles give the UserSummary cards and the isProvider flag (peer 2's facade, used read-only + one documented write).
import * as profiles from '../repositories/profileRepository.js';
// Pure slot generator shared by both stores.
import { generateSlots } from '../lib/slots.js';

export const offeringsRouter = Router();
// mergeParams so :providerId from the mount path reaches this router.
export const providerOfferingsRouter = Router({ mergeParams: true });
export const availabilityRouter = Router();

/* ---------------------------------------------------------------- helpers */

// RFC 4122 shape; anything else is a 400 before it reaches SQL's ::uuid cast.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validate a path/body id; lower-cased so string comparisons match pg output. */
export function parseId(raw, name = 'id') {
  // Same message shape as posts.js so the UI sees one style of 400.
  if (typeof raw !== 'string' || !UUID_RE.test(raw)) throw badRequest(`Parameter '${name}' has the wrong format.`);
  return raw.toLowerCase();
}

/** Like requireAuth, but an absent/invalid token just means "anonymous". */
export function optionalAuth(req, res, next) {
  // requireAuth reports failure as next(err); a no-arg continuation drops the
  // error, so a missing/stale token means anonymous, not 401 (posts.js pattern).
  requireAuth(req, res, () => next());
}

/** Integer in [min, max] or undefined when absent; 400 otherwise. */
export function intField(body, key, min, max) {
  // Absent -> undefined (keep default / leave unchanged).
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  // Reject 1.5, "10", NaN: the API speaks real integers.
  if (!Number.isInteger(v) || v < min || v > max) throw badRequest(`${key} must be a whole number between ${min} and ${max}.`);
  return v;
}

/** Trimmed string up to `max`, null for "", undefined when absent. */
export function textField(body, key, max, { required = false } = {}) {
  // Absent -> undefined (or 400 when required).
  const v = body[key];
  if (v === undefined || v === null) {
    if (required) throw badRequest(`${key} is required.`);
    return v === null ? null : undefined;
  }
  // Non-strings are a client bug worth naming.
  if (typeof v !== 'string') throw badRequest(`${key} must be text.`);
  // Trim so "  " is treated as blank.
  const t = v.trim();
  if (required && !t) throw badRequest(`${key} is required.`);
  if (t.length > max) throw badRequest(`${key} must be at most ${max} characters.`);
  // Blank optional text clears the field.
  return t || null;
}

/** ISO-8601 instant -> normalised ISO string (UTC, ms). 400 on garbage. */
export function isoField(raw, name) {
  // Date.parse accepts many formats; require a string first.
  const ms = typeof raw === 'string' ? Date.parse(raw) : NaN;
  if (Number.isNaN(ms)) throw badRequest(`${name} must be an ISO-8601 date-time.`);
  // One canonical form, so string comparisons in the memory store are valid.
  return new Date(ms).toISOString();
}

/** page/size query params with the donor's defaults (0, 20) and a 100 cap. */
export function paging(q) {
  // Missing or junk -> defaults rather than 400; paging is forgiving.
  const page = Math.max(0, Number.parseInt(q.page, 10) || 0);
  const size = Math.min(100, Math.max(1, Number.parseInt(q.size, 10) || 20));
  return { page, size };
}

/** The donor PageResponse envelope. */
export function pageOf(content, total, { page, size }) {
  // totalPages 0 for an empty result, as Spring's Page does.
  const totalPages = Math.ceil(total / size);
  return { content, page, size, totalElements: total, totalPages, hasNext: page + 1 < totalPages };
}

/**
 * Per-request UserSummary loader: one profile read per distinct user, cached
 * for the rest of the request. ponytail: N+1 over distinct users in a page
 * (<= 2 per booking, 20 per page); switch to a batched SELECT if pages grow.
 */
export function summaryLoader() {
  // id -> Promise<UserSummary>, so concurrent asks for one id share a read.
  const cache = new Map();
  return (id) => {
    if (!cache.has(id)) {
      cache.set(id, profiles.findProfile(id).then((p) => (p ? {
        // Exactly the donor UserSummary keys; followedByViewer not computed here.
        id: p.id, username: p.username, fullName: p.fullName, headline: p.headline,
        avatarUrl: p.avatarUrl, location: p.location, isProvider: p.isProvider,
        ratingAvg: p.ratingAvg, ratingCount: p.ratingCount, followedByViewer: null,
      } : {
        // A removed account still renders as a card, never crashes the page.
        id, username: null, fullName: 'Deleted user', headline: null, avatarUrl: null,
        location: null, isProvider: false, ratingAvg: null, ratingCount: 0, followedByViewer: null,
      })));
    }
    return cache.get(id);
  };
}

/** Postgres constraint errors -> user-facing 409s, by constraint name. */
const CONSTRAINT_MESSAGES = {
  uq_offering_title: 'You already have an offering with this title.',
  ex_avail_no_overlap: 'Two of your availability windows overlap on the same day.',
  ex_avail_exc_no_overlap: 'That time overlaps an exception you already added.',
  ex_booking_provider_no_overlap: 'The provider already has a session at that time.',
  ex_booking_requester_no_overlap: 'The requester already has a session at that time.',
  uq_booking_live_request: 'You already requested this time for this session.',
};

/** Rethrow a known constraint violation as 409; anything else unchanged. */
export function mapDbError(err) {
  // 23505 unique / 23P01 exclusion: both are "conflicts with existing data".
  const message = (err?.code === '23505' || err?.code === '23P01') && CONSTRAINT_MESSAGES[err.constraint];
  // Keep the original as cause for logs; the message is the safe one.
  if (message) throw new HttpError(409, message, { cause: err });
  // Unknown: let the central handler turn it into a generic 500.
  throw err;
}

const FORMATS = ['ONE_ON_ONE', 'GROUP'];
const notFound = () => new HttpError(404, 'Offering not found');

/** offering + provider card + bookingCount -> donor OfferingResponse. */
export async function toOfferingResponse(o, summary) {
  return {
    id: o.id, provider: await summary(o.providerId), title: o.title, description: o.description,
    format: o.format, durationMinutes: o.durationMinutes, priceAmount: o.priceAmount,
    currency: o.currency, isFree: o.priceAmount === 0, maxParticipants: o.maxParticipants,
    requirements: o.requirements, cancellationPolicyId: o.cancellationPolicyId,
    minNoticeMinutes: o.minNoticeMinutes, bufferAfterMinutes: o.bufferAfterMinutes,
    status: o.status, bookingCount: await bookingsRepo.countForOffering(o.id),
    createdAt: o.createdAt, updatedAt: o.updatedAt,
  };
}

/** Body -> validated create/patch fields. `partial` = PATCH semantics. */
function parseOfferingBody(body, { partial }) {
  // Express 5: req.body is undefined without a JSON content type.
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Request body must be a JSON object.');
  const out = {
    title: textField(body, 'title', 160, { required: !partial }),
    description: textField(body, 'description', 5000),
    durationMinutes: intField(body, 'durationMinutes', 5, 480),
    maxParticipants: intField(body, 'maxParticipants', 1, 500),
    requirements: textField(body, 'requirements', 5000),
    minNoticeMinutes: intField(body, 'minNoticeMinutes', 0, 60 * 24 * 30),
    bufferAfterMinutes: intField(body, 'bufferAfterMinutes', 0, 240),
  };
  // A PATCH may not blank the title (the donor forgot this check).
  if (partial && out.title === null) throw badRequest('title is required.');
  // Enum, required on create.
  if (body.format !== undefined) {
    if (!FORMATS.includes(body.format)) throw badRequest('format must be ONE_ON_ONE or GROUP.');
    out.format = body.format;
  } else if (!partial) throw badRequest('format is required.');
  // Duration required on create.
  if (!partial && out.durationMinutes === undefined) throw badRequest('durationMinutes is required.');
  // Money: finite, >= 0, at most 2 decimals, below NUMERIC(12,2)'s ceiling.
  if (body.priceAmount !== undefined && body.priceAmount !== null) {
    const p = body.priceAmount;
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p >= 1e10 || Math.round(p * 100) !== p * 100) {
      throw badRequest('priceAmount must be a non-negative amount with at most 2 decimals.');
    }
    out.priceAmount = p;
  }
  // ISO 4217 shape; upper-cased so 'inr' and 'INR' are one currency.
  if (body.currency !== undefined && body.currency !== null) {
    if (typeof body.currency !== 'string' || !/^[A-Za-z]{3}$/.test(body.currency)) throw badRequest('currency must be a 3-letter code.');
    out.currency = body.currency.toUpperCase();
  }
  // Drop undefined keys so the repositories only see real changes.
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/** Load an offering the caller owns, or 404/403 like the donor. */
async function ownedOffering(req) {
  const o = await offeringsRepo.findOffering(parseId(req.params.id));
  if (!o) throw notFound();
  // Donor message, verbatim.
  if (o.providerId !== req.user.id) throw new HttpError(403, 'You can only modify your own offerings');
  return o;
}

/* -------------------------------------------------------------- offerings */

// POST /api/offerings — create a DRAFT offering for the signed-in user.
offeringsRouter.post('/', requireAuth, async (req, res) => {
  const fields = parseOfferingBody(req.body, { partial: false });
  // ck_offering_one_on_one, checked here first for a friendlier message.
  if ((fields.format ?? 'ONE_ON_ONE') === 'ONE_ON_ONE' && (fields.maxParticipants ?? 1) !== 1) {
    throw badRequest('A ONE_ON_ONE offering must have maxParticipants = 1');
  }
  const o = await offeringsRepo.createOffering({ ...fields, providerId: req.user.id }).catch(mapDbError);
  // Donor: 201 + Location.
  res.status(201).location(`/api/offerings/${o.id}`).json(await toOfferingResponse(o, summaryLoader()));
});

// PATCH /api/offerings/:id — owner edits; never changes status.
offeringsRouter.patch('/:id', requireAuth, async (req, res) => {
  const o = await ownedOffering(req);
  const patch = parseOfferingBody(req.body, { partial: true });
  // Check the one-on-one rule against the EFFECTIVE values after the patch.
  const format = patch.format ?? o.format;
  const seats = patch.maxParticipants ?? o.maxParticipants;
  if (format === 'ONE_ON_ONE' && seats !== 1) throw badRequest('A ONE_ON_ONE offering must have maxParticipants = 1');
  const updated = await offeringsRepo.updateOffering(o.id, patch).catch(mapDbError);
  res.json(await toOfferingResponse(updated, summaryLoader()));
});

// Lifecycle: action -> { from: allowed current statuses, to }.
const LIFECYCLE = {
  publish: { from: ['DRAFT', 'PAUSED'], to: 'PUBLISHED' },
  pause: { from: ['PUBLISHED'], to: 'PAUSED' },
  archive: { from: ['DRAFT', 'PUBLISHED', 'PAUSED'], to: 'ARCHIVED' },
};

// POST /api/offerings/:id/{publish|pause|archive}.
for (const [action, rule] of Object.entries(LIFECYCLE)) {
  offeringsRouter.post(`/:id/${action}`, requireAuth, async (req, res) => {
    const o = await ownedOffering(req);
    // Compare-and-set; null means the status was not in `from` (or raced).
    const moved = await offeringsRepo.setOfferingStatus(o.id, rule.from, rule.to);
    if (!moved) throw new HttpError(409, `Cannot move an offering from ${o.status} to ${rule.to}`);
    // Publishing makes the user a provider, which is what Profile's "Book"
    // button keys off. Through the profile facade, never its tables directly.
    if (rule.to === 'PUBLISHED') await profiles.updateProfile(o.providerId, { isProvider: true });
    res.json(await toOfferingResponse(moved, summaryLoader()));
  });
}

// GET /api/offerings — public search over PUBLISHED offerings.
offeringsRouter.get('/', async (req, res) => {
  const q = req.query;
  // Optional numeric filters; junk is a 400, not silently ignored.
  const num = (k) => {
    if (q[k] === undefined || q[k] === '') return undefined;
    const n = Number(q[k]);
    if (!Number.isFinite(n) || n < 0) throw badRequest(`${k} must be a non-negative number.`);
    return n;
  };
  const pg = paging(q);
  const { rows, total } = await offeringsRepo.listOfferings({
    statuses: ['PUBLISHED'],
    providerId: q.providerId ? parseId(q.providerId, 'providerId') : undefined,
    // 100-char cap: a search box, not a document.
    q: typeof q.q === 'string' && q.q.trim() ? q.q.trim().slice(0, 100) : undefined,
    priceMax: num('priceMax'), durationMin: num('durationMin'), durationMax: num('durationMax'),
    free: q.free === 'true' ? true : q.free === 'false' ? false : undefined,
    ...pg,
  });
  // One loader across the page: each provider card read once.
  const summary = summaryLoader();
  res.json(pageOf(await Promise.all(rows.map((o) => toOfferingResponse(o, summary))), total, pg));
});

// GET /api/offerings/:id — public when PUBLISHED, else owner-only (404, not 403,
// so a draft's existence is not revealed — donor behaviour).
offeringsRouter.get('/:id', optionalAuth, async (req, res) => {
  const o = await offeringsRepo.findOffering(parseId(req.params.id));
  if (!o || (o.status !== 'PUBLISHED' && o.providerId !== req.user?.id)) throw notFound();
  res.json(await toOfferingResponse(o, summaryLoader()));
});

/** Bookable slots for an offering in [fromMs, toMs). Shared with bookings.js. */
export async function slotsFor(o, fromMs, toMs, nowMs = Date.now()) {
  // ISO bounds for the store queries.
  const [fromIso, toIso] = [new Date(fromMs).toISOString(), new Date(toMs).toISOString()];
  // Three independent reads.
  const [rules, exceptions, busy] = await Promise.all([
    offeringsRepo.listRules(o.providerId),
    offeringsRepo.listExceptions(o.providerId, fromIso, toIso),
    bookingsRepo.busyWindows(o.providerId, fromIso, toIso),
  ]);
  return generateSlots({
    rules, exceptions, busy, offeringId: o.id, durationMinutes: o.durationMinutes,
    bufferAfterMinutes: o.bufferAfterMinutes, minNoticeMinutes: o.minNoticeMinutes,
    fromMs, toMs, nowMs,
  });
}

// GET /api/offerings/:id/slots?from&to — bookable times (default: next 14 days).
offeringsRouter.get('/:id/slots', optionalAuth, async (req, res) => {
  const o = await offeringsRepo.findOffering(parseId(req.params.id));
  // Same visibility rule as GET /:id.
  if (!o || (o.status !== 'PUBLISHED' && o.providerId !== req.user?.id)) throw notFound();
  const now = Date.now();
  // Defaults: now .. +14 days.
  const fromMs = req.query.from ? Date.parse(isoField(req.query.from, 'from')) : now;
  const toMs = req.query.to ? Date.parse(isoField(req.query.to, 'to')) : now + 14 * 86_400_000;
  // Bounded work per request: at most 31 days of candidates.
  if (toMs <= fromMs || toMs - fromMs > 31 * 86_400_000) throw badRequest('to must be after from, at most 31 days later.');
  res.json({ slots: await slotsFor(o, fromMs, toMs, now) });
});

/* ------------------------------------------------- provider offering list */

// GET /api/users/:providerId/offerings — owner sees every status, others PUBLISHED.
providerOfferingsRouter.get('/', optionalAuth, async (req, res) => {
  const providerId = parseId(req.params.providerId, 'providerId');
  // 404 for an unknown user, as the donor does.
  if (!(await profiles.findProfile(providerId))) throw new HttpError(404, 'User not found');
  const pg = paging(req.query);
  const { rows, total } = await offeringsRepo.listOfferings({
    providerId, statuses: req.user?.id === providerId ? undefined : ['PUBLISHED'], ...pg,
  });
  const summary = summaryLoader();
  res.json(pageOf(await Promise.all(rows.map((o) => toOfferingResponse(o, summary))), total, pg));
});

/* ------------------------------------------------------------ availability */

/** Valid IANA zone? Intl throws RangeError for unknown names. */
function isTimeZone(tz) {
  try {
    // Constructing is the cheapest validity check the platform offers.
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Rule as the API returns it (no providerId/isActive internals). */
const ruleView = (r) => ({
  id: r.id, dayOfWeek: r.dayOfWeek, startTime: r.startTime, endTime: r.endTime,
  timezone: r.timezone, slotIntervalMinutes: r.slotIntervalMinutes, offeringId: r.offeringId,
});
/** Exception as the API returns it. */
const exceptionView = (e) => ({ id: e.id, kind: e.kind, startAt: e.startAt, endAt: e.endAt, reason: e.reason });

// Every availability route is the signed-in user's own.
availabilityRouter.use(requireAuth);

// GET /api/availability/me — weekly rules + exceptions (editor view).
availabilityRouter.get('/me', async (req, res) => {
  const [rules, exceptions] = await Promise.all([
    offeringsRepo.listRules(req.user.id), offeringsRepo.listExceptions(req.user.id),
  ]);
  res.json({ rules: rules.map(ruleView), exceptions: exceptions.map(exceptionView) });
});

// "HH:MM", 00:00-23:59.
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// PUT /api/availability/me/rules — replace the whole weekly set.
availabilityRouter.put('/me/rules', async (req, res) => {
  const list = req.body?.rules;
  // A bounded array: 7 days x a few windows is plenty.
  if (!Array.isArray(list) || list.length > 50) throw badRequest('rules must be an array of at most 50 items.');
  const parsed = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') throw badRequest('Each rule must be an object.');
    const dayOfWeek = intField(r, 'dayOfWeek', 1, 7);
    if (dayOfWeek === undefined) throw badRequest('dayOfWeek is required (1 = Monday ... 7 = Sunday).');
    if (!HHMM.test(r.startTime ?? '') || !HHMM.test(r.endTime ?? '')) throw badRequest('startTime and endTime must be HH:MM.');
    // "HH:MM" compares correctly as text.
    if (r.endTime <= r.startTime) throw badRequest('endTime must be after startTime.');
    if (typeof r.timezone !== 'string' || !isTimeZone(r.timezone)) throw badRequest('timezone must be an IANA zone like Asia/Kolkata.');
    const slotIntervalMinutes = intField(r, 'slotIntervalMinutes', 5, 240) ?? 30;
    // Optional scope to one of the caller's own offerings.
    let offeringId = null;
    if (r.offeringId) {
      offeringId = parseId(r.offeringId, 'offeringId');
      const o = await offeringsRepo.findOffering(offeringId);
      if (!o || o.providerId !== req.user.id) throw badRequest('offeringId must be one of your offerings.');
    }
    parsed.push({ dayOfWeek, startTime: r.startTime, endTime: r.endTime, timezone: r.timezone, slotIntervalMinutes, offeringId });
  }
  const rules = await offeringsRepo.replaceRules(req.user.id, parsed).catch(mapDbError);
  res.json({ rules: rules.map(ruleView) });
});

// POST /api/availability/me/exceptions — BLOCKED (holiday) or EXTRA window.
availabilityRouter.post('/me/exceptions', async (req, res) => {
  const b = req.body ?? {};
  if (!['BLOCKED', 'EXTRA'].includes(b.kind)) throw badRequest('kind must be BLOCKED or EXTRA.');
  const startAt = isoField(b.startAt, 'startAt');
  const endAt = isoField(b.endAt, 'endAt');
  if (endAt <= startAt) throw badRequest('endAt must be after startAt.');
  // A week-long block is a holiday; a year-long one is a mistake.
  if (Date.parse(endAt) - Date.parse(startAt) > 90 * 86_400_000) throw badRequest('An exception may span at most 90 days.');
  const e = await offeringsRepo.addException(req.user.id, {
    kind: b.kind, startAt, endAt, reason: textField(b, 'reason', 200) ?? null,
  }).catch(mapDbError);
  res.status(201).json(exceptionView(e));
});

// DELETE /api/availability/me/exceptions/:id — owner-scoped.
availabilityRouter.delete('/me/exceptions/:id', async (req, res) => {
  const ok = await offeringsRepo.deleteException(req.user.id, parseId(req.params.id));
  if (!ok) throw new HttpError(404, 'Exception not found');
  res.status(204).end();
});

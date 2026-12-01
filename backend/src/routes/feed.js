/**
 * backend/src/routes/feed.js — GET /api/feed, the signed-in timeline.
 *
 * Own posts + posts by people the viewer follows, newest first, KEYSET
 * paginated (see feedPage in postRepository.pg.js for why not OFFSET).
 *
 * CONTRACT DIFFERENCE FROM 1on1_sb: the donor ranked up to 300 candidates in
 * memory by recency+engagement and paged them with page/size, so items shifted
 * between pages as scores changed. This is a plain reverse-chronological
 * keyset feed: ?cursor=<opaque>&size=N -> { content, size, hasNext, nextCursor }.
 */
// Router mounted at /api/feed by server.js.
import { Router } from 'express';
// The one token verifier, reused read-only.
import { requireAuth } from '../middleware/requireAuth.js';
// 400 helper + async error forwarding (harmless on Express 5, required on 4).
import { badRequest, asyncHandler } from '../lib/httpError.js';
// The store seam.
import * as postsRepo from '../repositories/postRepository.js';

// Named export, matching the other routers.
export const feedRouter = Router();

/** Page size bounds: default 20 (the donor's), hard cap 50. */
const DEFAULT_SIZE = 20;
const MAX_SIZE = 50;
/** Same UUID shape check as routes/users.js (kept local: one regex, no shared module yet). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** ISO-8601 UTC with 0-6 fractional digits — pg cursors carry µs, memory ms. */
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/**
 * Cursor = base64url("<publishedAt>|<id>"). Opaque to clients so the key can
 * change later without an API change; validated strictly on the way in so a
 * forged cursor can only ever be a 400, never a malformed SQL parameter.
 */
export function encodeCursor(next) {
  // null -> null: no more pages.
  return next ? Buffer.from(`${next.ts}|${next.id}`, 'utf8').toString('base64url') : null;
}

/** Inverse of encodeCursor, or throw 400. Exported: notifications page the
 *  same (timestamp, id) keyset and must validate cursors identically. */
export function decodeCursor(raw) {
  // Absent: first page.
  if (raw === undefined || raw === '') return null;
  // Repeated params arrive as arrays.
  if (typeof raw !== 'string' || raw.length > 200) throw badRequest('cursor is invalid.');
  // base64url decode never throws; validation happens on the parts.
  const [ts, id, extra] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  // Exactly two well-formed parts, or it was not one of ours.
  if (extra !== undefined || !TS_RE.test(ts ?? '') || !UUID_RE.test(id ?? '')) throw badRequest('cursor is invalid.');
  // Lowercased id so string comparison in the memory double matches pg's.
  return { ts, id: id.toLowerCase() };
}

/** Clamp ?size= into [1, MAX_SIZE]; non-integers are a 400. */
export function parseSize(raw) {
  // Default when absent.
  if (raw === undefined || raw === '') return DEFAULT_SIZE;
  // Digits only — rejects "-1", "1.5", arrays.
  if (typeof raw !== 'string' || !/^\d{1,4}$/.test(raw)) throw badRequest('size must be a positive integer.');
  // Clamped rather than refused: asking for "a lot" still gets an answer.
  return Math.min(MAX_SIZE, Math.max(1, Number(raw)));
}

/** Strip the internal keyset field before a post leaves the server. */
export function publicPost(post) {
  // cursorTs is the repository's business; clients get the opaque cursor.
  const { cursorTs: _cursorTs, ...rest } = post;
  return rest;
}

feedRouter.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Validate both params before touching the store.
    const cursor = decodeCursor(req.query.cursor);
    const size = parseSize(req.query.size);
    // The repository fetches size+1 to learn hasNext without a COUNT.
    const { content, next } = await postsRepo.feedPage({ viewerId: req.user.id, cursor, limit: size });
    // No totalElements: a keyset feed deliberately never counts the whole set.
    res.json({ content: content.map(publicPost), size, hasNext: next !== null, nextCursor: encodeCursor(next) });
  })
);

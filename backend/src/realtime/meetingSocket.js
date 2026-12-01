/**
 * =============================================================================
 * backend/src/realtime/meetingSocket.js — Socket.IO for the meeting room
 * =============================================================================
 *
 * WebRTC needs a signaling channel (offers, answers, ICE candidates), and the
 * room needs a roster and chat. PRD §16-18 picks Socket.IO; 1on1_sb used STOMP,
 * which is NOT ported — only its message shapes are kept.
 *
 * SECURITY MODEL — and the 1on1_sb gaps it closes
 *   1. AUTH ONCE, AT THE DOOR: io.use() verifies the same short-lived access
 *      JWT the REST API uses (handshake.auth.token). No valid token, no socket
 *      — no per-message re-auth to forget. The token is checked at connect
 *      only; a reconnect presents a fresh one (the client re-reads it).
 *   2. CLIENTS NEVER CHOOSE WHAT THEY RECEIVE. In sb any participant could
 *      SUBSCRIBE to /topic/meeting/{id}/peer/{otherUserId} and read someone
 *      else's offers/candidates (and maybe SEND to /topic directly). Socket.IO
 *      has no client-side subscribe: only the server puts a socket in a room.
 *      A socket joins `m:<meetingId>` and its own `m:<meetingId>:u:<userId>`
 *      only after isParticipant() passes, so there is nothing to eavesdrop on.
 *   3. SIGNALS GO TO ONE ROOM THE SERVER PICKS: `m:<mid>:u:<target>`, and only
 *      if the SENDER has joined that meeting and the TARGET is a participant
 *      currently present. A forged or non-member target gets nothing; the
 *      attempt is logged. fromUserId is stamped by the server, never trusted.
 *   4. SIZE CAPS on sdp/candidate/chat (sb had none on signaling), and a
 *      refusal to join ENDED rooms or rooms whose booking was cancelled.
 *
 * SCALE CEILING (ponytail): presence lives in this process's memory, so this
 * runs on ONE Node instance (the Lightsail box). A second instance needs the
 * Socket.IO Redis adapter and a shared presence store. Upgrade when scaling out.
 *
 * PROD STATUS: blocked on TLS. An https page cannot open ws:// to the box and
 * Vercel rewrites cannot proxy WebSockets, so this is exercised locally only.
 * =============================================================================
 */
// The Socket.IO server; attaches to the existing http.Server (same port as the API).
import { Server } from 'socket.io';
// The same JWT verifier the REST middleware uses — one definition of "valid token".
import { verifyAccessToken } from '../lib/tokens.js';
// Membership rule shared with the REST routes.
import { JOINABLE_BOOKING_STATUSES, isParticipant } from '../services/meetings.js';
// Meeting + booking lookup, status flip, chat persistence.
import * as meetingsRepo from '../repositories/meetingRepository.js';
// Display names for roster events.
import { findProfile } from '../repositories/profileRepository.js';
// Per-user rooms for direct messages (wave 6) share this one server.
import { registerUserRooms } from './userEvents.js';

/** UUID shape check for every id a client sends. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Caps: an SDP is a few KB; 64 KB is generous and stops a memory-abuse relay. */
const MAX_SDP = 64 * 1024;
/** One ICE candidate line is ~100-300 bytes. */
const MAX_CANDIDATE = 2048;
/** Chat cap: the donor's 4000, matching ck_meeting_message_body. */
const MAX_CHAT = 4000;

/**
 * PRESENCE: meetingId -> userId -> { displayName, sockets:Set<socketId> }.
 * Multiple sockets per user = several tabs; roster events fire on the first
 * join and the last leave only (the donor's semantics).
 */
const presence = new Map();

/** Room names, built in one place so emit and join can never disagree. */
const meetingRoom = (mid) => `m:${mid}`;
const userRoom = (mid, uid) => `m:${mid}:u:${uid}`;

/** Who is in the room right now, for GET /api/meetings/:id/join. */
export function presentParticipants(meetingId) {
  // Empty room: empty list.
  const room = presence.get(meetingId);
  if (!room) return [];
  // The donor's MeetingParticipant shape.
  return [...room.entries()].map(([userId, o]) => ({ userId, fullName: o.displayName }));
}

/** Is this user currently connected to this meeting (any tab)? */
function isPresent(meetingId, userId) {
  // Signals to someone not in the room would go nowhere; refuse explicitly.
  return Boolean(presence.get(meetingId)?.get(userId));
}

/** Log a refused realtime action with enough context to audit, no payloads. */
function refuse(socket, event, reason, extra = {}) {
  // One line per refusal: who, what, why. Never the SDP or chat text.
  console.warn(`[realtime] refused ${event}: ${reason}`, { userId: socket.data.userId, ...extra });
}

/** Remove one socket from one meeting; broadcast if that was the user's last tab. */
function leaveMeeting(io, socket, meetingId, reason) {
  // Leave the Socket.IO rooms first so this socket receives nothing further.
  socket.leave(meetingRoom(meetingId));
  socket.leave(userRoom(meetingId, socket.data.userId));
  // Forget the membership this socket earned at join.
  socket.data.meetings.delete(meetingId);
  // Presence bookkeeping.
  const room = presence.get(meetingId);
  const occupant = room?.get(socket.data.userId);
  if (!occupant) return;
  occupant.sockets.delete(socket.id);
  // Other tabs still open: the user has not left.
  if (occupant.sockets.size > 0) return;
  room.delete(socket.data.userId);
  // Last one out deletes the room entry, so presence cannot grow forever.
  if (room.size === 0) presence.delete(meetingId);
  // The donor's participant-left event, to everyone still in the room.
  io.to(meetingRoom(meetingId)).emit('meeting:roster', { type: 'participant-left', userId: socket.data.userId, reason });
}

/**
 * Attach Socket.IO to the running http.Server. Called once from server.js.
 * @param {import('http').Server} httpServer
 * @param {{ corsOrigins: string[] }} options same allowlist as the REST CORS
 */
export function attachRealtime(httpServer, { corsOrigins }) {
  // credentials: false — auth rides in handshake.auth, not cookies, so no
  // cookie is ever sent cross-origin to the socket endpoint.
  const io = new Server(httpServer, {
    cors: { origin: corsOrigins, credentials: false },
    // Cap any single message (default 1 MB) to just above the largest legit
    // payload (an SDP), so a client cannot push megabytes per frame.
    maxHttpBufferSize: 128 * 1024,
  });

  // (1) AUTH AT THE DOOR. Runs once per connection attempt.
  io.use(async (socket, next) => {
    // The client sends { auth: { token } }; nothing in the query string, which
    // lands in proxy logs.
    const token = socket.handshake.auth?.token;
    // No token: refuse the connection outright.
    if (typeof token !== 'string' || token === '') return next(new Error('unauthorized'));
    try {
      // Same verifier as requireAuth: signature, issuer, audience, expiry.
      const payload = await verifyAccessToken(token);
      // Identity for every handler below — from the token, never from a message.
      socket.data.userId = payload.sub;
      // Meetings this socket has been authorised into (set at join).
      socket.data.meetings = new Set();
      return next();
    } catch {
      // Expired and forged look the same to the client (no oracle).
      return next(new Error('unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    // JOIN: the only way into a meeting's rooms.
    socket.on('meeting:join', async (msg, ack = () => {}) => {
      // A bad ack argument must not crash the handler.
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const meetingId = msg?.meetingId;
        if (typeof meetingId !== 'string' || !UUID_RE.test(meetingId)) return reply({ ok: false, error: 'bad-request' });
        const mid = meetingId.toLowerCase();
        const meeting = await meetingsRepo.findMeeting(mid);
        // Missing and not-a-participant answer the same (no id probing).
        if (!meeting || !isParticipant(meeting, socket.data.userId)) {
          refuse(socket, 'meeting:join', 'not a participant', { meetingId: mid });
          return reply({ ok: false, error: 'not-found' });
        }
        // Closed rooms stay closed (sb let ENDED meetings be joined).
        if (meeting.status === 'ENDED' || !JOINABLE_BOOKING_STATUSES.has(meeting.bookingStatus)) {
          return reply({ ok: false, error: 'closed' });
        }
        // Authorised: enter the broadcast room and this user's private room.
        socket.join(meetingRoom(mid));
        socket.join(userRoom(mid, socket.data.userId));
        socket.data.meetings.add(mid);
        // SCHEDULED -> ACTIVE on first use.
        await meetingsRepo.markActive(mid);
        // Presence: first tab announces, later tabs are silent.
        if (!presence.has(mid)) presence.set(mid, new Map());
        const room = presence.get(mid);
        let occupant = room.get(socket.data.userId);
        const firstTab = !occupant;
        if (!occupant) {
          // Display name captured at join, as in the donor.
          const profile = await findProfile(socket.data.userId);
          occupant = { displayName: profile?.fullName ?? 'Participant', sockets: new Set() };
          room.set(socket.data.userId, occupant);
        }
        occupant.sockets.add(socket.id);
        // Everyone else learns about the newcomer (the donor's participant-joined).
        if (firstTab) {
          socket.to(meetingRoom(mid)).emit('meeting:roster', {
            type: 'participant-joined', userId: socket.data.userId, displayName: occupant.displayName, at: new Date().toISOString(),
          });
        }
        // The joiner gets the current roster in the ack (minus themselves).
        return reply({ ok: true, existingParticipants: presentParticipants(mid).filter((p) => p.userId !== socket.data.userId) });
      } catch (err) {
        // A store failure must not leave the client hanging without an answer.
        console.error('[realtime] join failed', err?.message ?? err);
        return reply({ ok: false, error: 'server' });
      }
    });

    // LEAVE: explicit; no membership check needed (leaving is always allowed).
    socket.on('meeting:leave', (msg) => {
      const mid = typeof msg?.meetingId === 'string' ? msg.meetingId.toLowerCase() : null;
      // Only meetings this socket actually joined.
      if (mid && socket.data.meetings.has(mid)) leaveMeeting(io, socket, mid, 'explicit');
    });

    // SIGNAL: relay one offer/answer/candidate to exactly one present participant.
    socket.on('meeting:signal', async (msg) => {
      try {
        const mid = typeof msg?.meetingId === 'string' ? msg.meetingId.toLowerCase() : null;
        // The sender must have joined this meeting on THIS socket.
        if (!mid || !socket.data.meetings.has(mid)) return refuse(socket, 'meeting:signal', 'sender not joined', { meetingId: mid });
        const { type, targetUserId, sdp = null, candidate = null } = msg;
        // Shape checks, as in sb's MeetingSignalingService.
        if (!['offer', 'answer', 'ice-candidate'].includes(type)) return refuse(socket, 'meeting:signal', 'bad type');
        if (typeof targetUserId !== 'string' || !UUID_RE.test(targetUserId)) return refuse(socket, 'meeting:signal', 'bad target');
        const target = targetUserId.toLowerCase();
        if (target === socket.data.userId) return refuse(socket, 'meeting:signal', 'self target');
        if (type === 'ice-candidate') {
          if (!candidate || typeof candidate.candidate !== 'string' || candidate.candidate.length > MAX_CANDIDATE) return refuse(socket, 'meeting:signal', 'bad candidate');
        } else if (typeof sdp !== 'string' || sdp.trim() === '' || sdp.length > MAX_SDP) {
          return refuse(socket, 'meeting:signal', 'bad sdp');
        }
        // Target must be a participant of THIS meeting (forged/foreign ids drop here)...
        const meeting = await meetingsRepo.findMeeting(mid);
        if (!isParticipant(meeting, target)) return refuse(socket, 'meeting:signal', 'target not a participant', { meetingId: mid, target });
        // ...and actually present (sb relayed into the void).
        if (!isPresent(mid, target)) return refuse(socket, 'meeting:signal', 'target not present', { meetingId: mid, target });
        // Deliver to the target's private room only; fromUserId is server-stamped.
        io.to(userRoom(mid, target)).emit('meeting:signal', {
          type, fromUserId: socket.data.userId, targetUserId: target,
          sdp: type === 'ice-candidate' ? null : sdp,
          // Only the three standard fields are forwarded; anything else is dropped.
          candidate: type === 'ice-candidate'
            ? { candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? null, sdpMLineIndex: candidate.sdpMLineIndex ?? null }
            : null,
        });
      } catch (err) {
        // Never throw out of a socket handler.
        console.error('[realtime] signal failed', err?.message ?? err);
      }
    });

    // CHAT: persist, then broadcast the stored row (so everyone sees one id/time).
    socket.on('meeting:chat', async (msg, ack = () => {}) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      try {
        const mid = typeof msg?.meetingId === 'string' ? msg.meetingId.toLowerCase() : null;
        if (!mid || !socket.data.meetings.has(mid)) { refuse(socket, 'meeting:chat', 'not joined', { meetingId: mid }); return reply({ ok: false }); }
        // Same rules as ck_meeting_message_body.
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (text.trim() === '' || text.length > MAX_CHAT) return reply({ ok: false, error: 'bad-text' });
        const saved = await meetingsRepo.addMessage({ meetingId: mid, senderId: socket.data.userId, body: text });
        // Internal keyset field stays server-side.
        const { cursorTs: _c, ...wire } = saved;
        // To everyone in the room, sender included (their copy confirms the send).
        io.to(meetingRoom(mid)).emit('meeting:chat', wire);
        return reply({ ok: true, id: wire.id });
      } catch (err) {
        console.error('[realtime] chat failed', err?.message ?? err);
        return reply({ ok: false, error: 'server' });
      }
    });

    // TYPING: ephemeral, never stored; to the others in the room.
    socket.on('meeting:typing', (msg) => {
      const mid = typeof msg?.meetingId === 'string' ? msg.meetingId.toLowerCase() : null;
      if (!mid || !socket.data.meetings.has(mid)) return;
      // Boolean only; anything else coerces to false.
      socket.to(meetingRoom(mid)).emit('meeting:typing', { userId: socket.data.userId, isTyping: msg.isTyping === true });
    });

    // DISCONNECT: leave every meeting this socket was in (the donor's 'disconnect' reason).
    socket.on('disconnect', () => {
      // Copy first: leaveMeeting mutates the set.
      for (const mid of [...socket.data.meetings]) leaveMeeting(io, socket, mid, 'disconnect');
    });
  });

  // Every authenticated socket also gets its own user room (DM pushes).
  registerUserRooms(io);
  // Returned for tests and graceful shutdown.
  return io;
}

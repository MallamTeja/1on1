/**
 * backend/src/realtime/userEvents.js — per-user push over the shared Socket.IO server.
 *
 * Every authenticated socket joins `user:<its own id>` on connect (server-side;
 * a client cannot join anyone else's room — Socket.IO has no client subscribe).
 * REST handlers then push with emitToUser() AFTER persisting: the database is
 * the source of truth, the socket only says "something new, here it is".
 * A lost push is harmless because clients also poll while disconnected.
 *
 * Kept apart from meetingSocket.js so the meeting file stays about meetings;
 * attachRealtime() calls registerUserRooms(io) once.
 */

/** The live server, or null when realtime is not attached (in-process tests). */
let ioRef = null;

/** The one place the room name is built, so join and emit cannot disagree. */
export const userRoom = (userId) => `user:${userId}`;

/** Wire the per-user room into the shared io (called from attachRealtime). */
export function registerUserRooms(io) {
  // Remember the server for emitToUser().
  ioRef = io;
  // io.use() already verified the token, so socket.data.userId is trusted.
  io.on('connection', (socket) => { socket.join(userRoom(socket.data.userId)); });
}

/**
 * Push one event to every open tab of one user. Never throws: a push failure
 * must not fail the REST request that already committed the data.
 */
export function emitToUser(userId, event, payload) {
  try {
    // No server (tests, or boot order): nothing to push to; polling covers it.
    ioRef?.to(userRoom(userId)).emit(event, payload);
  } catch (err) {
    // Logged with the event name only — never the payload (message text).
    console.error('[realtime] emitToUser failed', event, err?.message ?? err);
  }
}

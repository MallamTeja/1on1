/**
 * Meeting room client pieces: the wire types 1on1_sb kept in lib/types.ts,
 * the participants call, and the Socket.IO adapter that replaces sb's STOMP
 * client (lib/stomp.ts is NOT ported — 1on1 uses Socket.IO, PRD §16-18).
 *
 * WHY AN ADAPTER rather than calling socket.io-client from the hook: the
 * ported useMeetingRoom.ts was written against a small lifecycle (connect,
 * onConnected-after-every-reconnect, send-returns-false-when-down,
 * disconnect). Keeping that shape means its WebRTC / perfect-negotiation code
 * stays byte-identical to the donor; only the transport lines change.
 */
// The Socket.IO browser client.
import { io, type Socket } from "socket.io-client";
// apiRequest: one REST call through the shared single-flight 401 refresh (see
// connect_error below); getAccessToken: the in-memory token the socket presents.
import { apiRequest, getAccessToken } from "./api";
// App-wide GET helper over apiRequest.
import { get } from "./usersApi";

/** One person allowed in (or present in) a room. */
export type MeetingParticipant = { userId: string; fullName: string };

/** A chat line as the server broadcasts it (sb's MeetingChatMessage + senderName). */
export type MeetingChatMessage = {
  id: string;
  meetingId: string;
  senderId: string;
  /** 1on1 addition: the sender's current name (null if their account is gone). */
  senderName?: string | null;
  text: string;
  sentAt: string;
};

/** Ephemeral "is typing" flag from another participant. */
export type MeetingTypingEvent = { userId: string; isTyping: boolean };

/** Keyset page of chat history, newest first (same envelope as feed/notifications). */
export type MeetingMessagePage = {
  content: MeetingChatMessage[];
  size: number;
  hasNext: boolean;
  nextCursor: string | null;
};

/** GET /api/meetings/:id/participants — the booking's two parties; 404 if you are not one. */
export function fetchMeetingParticipants(meetingId: string) {
  // encodeURIComponent: the id comes from the URL bar.
  return get(`/api/meetings/${encodeURIComponent(meetingId)}/participants`) as Promise<MeetingParticipant[]>;
}

/** GET /api/meetings/:id/messages — latest chat first; history survives a reload. */
export function fetchMeetingMessages(meetingId: string, size = 50) {
  // 50 = the server's cap; a 1-on-1 call rarely exceeds it.
  return get(`/api/meetings/${encodeURIComponent(meetingId)}/messages`, { size }) as Promise<MeetingMessagePage>;
}

/** GET /api/meetings?bookingId= — the room link for a booking (for the sessions page). */
export function fetchMeetingForBooking(bookingId: string) {
  // { meetingId }; 404 if you are not a party or the booking is not on.
  return get("/api/meetings", { bookingId }) as Promise<{ meetingId: string }>;
}

/**
 * Where the socket connects. VITE_REALTIME_URL when set (e.g. a separate
 * realtime host once TLS exists); otherwise same-origin, which in dev works
 * through a Vite `/socket.io` ws proxy or by setting the variable to the API.
 * PROD NOTE: blocked on TLS — an https page cannot open ws:// to the box, and
 * Vercel rewrites cannot proxy WebSockets.
 */
const REALTIME_URL: string | undefined = import.meta.env.VITE_REALTIME_URL || undefined;

/** The lifecycle useMeetingRoom.ts drives (and, since wave 6, the DM hook). */
export type RealtimeSocketClient = {
  /** Open the socket (call once the room's ICE config is known). */
  connect(): void;
  /** Close it; no reconnects afterwards. */
  disconnect(): void;
  /** Runs after EVERY (re)connect — the join must be re-sent on each. */
  onConnected(handler: () => void): void;
  /** Listen for a server event. Listeners survive reconnects (unlike STOMP subscriptions). */
  on(event: string, handler: (payload: unknown) => void): void;
  /** Emit; false when disconnected, so the caller can mark lost signals. */
  emit(event: string, payload: unknown, ack?: (reply: unknown) => void): boolean;
};

/** Build one socket. Generic since wave 6: the meeting room and direct
 *  messages both use it (the server puts every socket in its own user room). */
export function createRealtimeSocket(): RealtimeSocketClient {
  // autoConnect off: the hook connects only after /join answered.
  // websocket transport only: no long-polling fallback, so no sticky-session
  // requirement and no cookie-bearing polling requests.
  // auth as a FUNCTION: re-read on every (re)connect, so a refreshed token is
  // presented without rebuilding the socket.
  const socket: Socket = io(REALTIME_URL, {
    autoConnect: false,
    transports: ["websocket"],
    auth: (cb) => cb({ token: getAccessToken() ?? "" }),
  });
  // Set by onConnected; a no-op until then.
  let connectedHandler: () => void = () => {};
  // One refresh attempt per expiry, so a revoked session can't loop forever.
  let refreshing = false;
  // Fires on the first connect and after every automatic reconnect.
  socket.on("connect", () => {
    // A successful connect re-arms the one-shot refresh.
    refreshing = false;
    connectedHandler();
  });
  // The server's io.use() rejects expired/invalid tokens with "unauthorized".
  // Socket.IO does NOT retry middleware rejections, so refresh and reconnect once.
  socket.on("connect_error", (err) => {
    // Network errors are retried by Socket.IO itself; only auth needs help.
    if (err.message !== "unauthorized" || refreshing) return;
    refreshing = true;
    // Any authenticated GET: a 401 makes apiRequest run the SHARED single-flight
    // refresh (rotating the cookie exactly once app-wide) and update the token.
    apiRequest("GET", "/api/auth/me")
      // Fresh token in memory: try the socket again (auth fn re-reads it).
      .then(() => socket.connect())
      // Refresh refused: the session is over; stay disconnected.
      .catch(() => {});
  });
  return {
    // Explicit, so nothing connects before the caller is ready.
    connect: () => { socket.connect(); },
    // Also stops Socket.IO's reconnect loop.
    disconnect: () => { socket.disconnect(); },
    // Stored and called from the 'connect' listener above.
    onConnected: (handler) => { connectedHandler = handler; },
    // Thin pass-through; typing is enforced at the call sites.
    on: (event, handler) => { socket.on(event, handler); },
    emit: (event, payload, ack) => {
      // Mirrors STOMP's send(): report a frame that could not go out.
      if (!socket.connected) return false;
      // With an ack callback when the caller wants the server's answer.
      if (ack) socket.emit(event, payload, ack);
      else socket.emit(event, payload);
      return true;
    },
  };
}

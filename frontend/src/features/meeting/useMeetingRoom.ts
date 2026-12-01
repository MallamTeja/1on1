/**
 * Everything realtime in a meeting room: the Socket.IO socket (1on1 port —
 * the donor used STOMP; only the transport lines changed), chat + typing,
 * the join/leave roster, and a WebRTC mesh (one RTCPeerConnection per remote
 * participant) — docs/architecture/06-realtime-implementation-plan.md §3.2–3.5.
 *
 * Why one hook owns all of it: chat, roster and signaling share one socket,
 * and teardown has an order that matters (send `typing:false` and `leave`
 * BEFORE the socket closes, close peers, stop the camera). React 19 runs a
 * component's effect cleanups in declaration order (react-dom
 * `commitHookEffectListUnmount` walks the effect list first→last), so
 * splitting this across several effects would make that order an accident
 * of where each `useEffect` sits in the file. One effect, one explicit
 * teardown sequence.
 *
 * Who offers: per plan §3.5, an occupant already in the room opens a
 * connection when it sees `participant-joined`; the newcomer only answers.
 * Simultaneous joins can still make both sides offer at once ("glare"),
 * which the PERFECT NEGOTIATION pattern below resolves.
 */
// Hooks only — no state library: the room's state is local to one page.
import { useCallback, useEffect, useRef, useState } from "react";
// ApiError's status tells "you're not in this meeting" apart from "server is down".
import { ApiError } from "../../lib/api";
// Socket.IO adapter with the lifecycle this hook expects (connect, onConnected
// after every reconnect, emit-returns-false-when-down), plus chat history.
import { createRealtimeSocket, fetchMeetingMessages, type RealtimeSocketClient } from "../../lib/meetingApi";
// Chat/typing shapes live in lib/meetingApi in 1on1 (lib/types is auth-only).
import type { MeetingChatMessage, MeetingTypingEvent } from "../../lib/meetingApi";
// Pre-subscribe join call: hands us ICE servers before any peer connection exists.
import { fetchMeetingJoin } from "./api";
// Exact mirrors of the Java DTOs this hook sends and receives.
import type {
  ParticipantJoinedEvent,
  ParticipantLeftEvent,
  SignalEnvelope,
  SignalRequest,
} from "./types";

// Used when /join is unreachable or returns no STUN URL — the brief's
// "backend config if any, else public STUN". Same server the backend defaults to.
const FALLBACK_ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

// Plan §3.5: a full mesh costs N-1 uploads per person, so ~6 is the practical
// ceiling. The plan says warn past it, don't block, in V1.
const MESH_SOFT_CAP = 6;

// Tried in order: a missing camera (or mic) makes the combined request throw
// NotFoundError, so fall back to whichever device does exist rather than
// joining with nothing.
const MEDIA_ATTEMPTS: MediaStreamConstraints[] = [
  { audio: true, video: true },
  { audio: true },
  { video: true },
];

// Every room event (meeting:roster / meeting:chat / meeting:typing) goes
// through one handler that tells them apart by shape, as on sb's shared topic.
type RoomEvent = MeetingChatMessage | MeetingTypingEvent | ParticipantJoinedEvent | ParticipantLeftEvent;

/** Per-remote-participant negotiation state — the fields the perfect negotiation pattern needs. */
type Peer = {
  // The actual media connection to this one remote participant.
  pc: RTCPeerConnection;
  // Perfect negotiation: on glare the polite peer yields (rolls back its own
  // offer); the impolite one ignores the incoming offer. Must be opposite on
  // the two ends, hence derived from comparing the two user ids.
  polite: boolean;
  // True while our own offer is being created, so an incoming offer in that
  // window is recognised as a collision.
  makingOffer: boolean;
  // Remembers we dropped an offer, so its trailing ICE candidates fail quietly.
  ignoreOffer: boolean;
  // An answer being applied counts as "stable enough" to accept a new offer.
  isSettingRemoteAnswerPending: boolean;
  // Candidates that beat their offer here. The server relays on a thread
  // pool, so frame order isn't guaranteed, and addIceCandidate throws
  // before a remote description exists.
  pendingCandidates: RTCIceCandidateInit[];
  // Tail of this peer's signal-handling chain. Each incoming signal awaits
  // the previous one, so two quick offers can't both reach
  // setLocalDescription and send two answers.
  queue: Promise<void>;
  // DTLS fingerprint of the last SDP received from them, recorded even when
  // the offer was ignored — so a fresh connection on their side is spotted
  // before any description was ever applied here.
  remoteFingerprint: string | null;
  // A frame for this peer was dropped while the socket was down; after a
  // reconnect this peer is rebuilt instead of trusted.
  signalLost: boolean;
  // One automatic ICE restart per failure; cleared on reaching "connected".
  iceRestarted: boolean;
};

/** One effect run's worth of live resources. A fresh object per run is what lets stale async work detect it's stale. */
type CallSession = {
  // The socket for this run only; never reused across runs (StrictMode remounts).
  client: RealtimeSocketClient;
  // Remote userId → its peer connection.
  peers: Map<string, Peer>;
  // Camera + mic tracks. Exists from the start (even empty) so addTrack always
  // has a stream to tag, which keeps the remote side's ontrack `streams[0]` populated.
  localStream: MediaStream;
  // Non-null only while sharing; swapped into each video sender in place of the camera.
  screenTrack: MediaStreamTrack | null;
  // True while the screen picker is open; a second click must not start a
  // second capture that nothing would ever stop.
  sharePending: boolean;
  // Resolved once from /join before connecting; read by every new RTCPeerConnection.
  iceServers: RTCIceServer[];
  // Last typing state we told the server, so we only send on change.
  isTyping: boolean;
};

/** What the page renders per remote participant. */
export type RemotePeer = {
  // Key for the tile and for looking the name up in the participant roster.
  userId: string;
  // Null until the first remote track arrives.
  stream: MediaStream | null;
  // Drives the tile's "Connecting… / Reconnecting… / Connection failed" text.
  connectionState: RTCPeerConnectionState;
};

/** Why local media is missing or partial — each maps to distinct copy and recovery in the UI. */
export type MediaIssue =
  | "denied"
  | "camera-denied"
  | "no-devices"
  | "no-camera"
  | "no-mic"
  | "busy"
  | "insecure"
  | "failed"
  | null;

/** Maps a getUserMedia rejection to the issue the user can act on. */
function mediaIssueOf(error: unknown): Exclude<MediaIssue, "camera-denied" | "no-camera" | "no-mic" | null> {
  // Read `name` structurally: OverconstrainedError isn't a DOMException in every browser.
  const name =
    typeof error === "object" && error !== null && "name" in error ? String(error.name) : "";
  // SecurityError covers a permissions-policy block, which the user fixes the same way.
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  // Both mean "the device you asked for isn't there".
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no-devices";
  // The device exists but another app (or a driver) holds it.
  if (name === "NotReadableError" || name === "AbortError") return "busy";
  // Anything else gets the generic copy rather than a misleading specific one.
  return "failed";
}

/**
 * The DTLS certificate fingerprint in an SDP. Each RTCPeerConnection makes its
 * own certificate, so a changed fingerprint means the other side started a
 * brand-new connection (reloaded, reconnected, or saw us rejoin) — not a
 * renegotiation of the one we hold.
 */
function fingerprintOf(sdp: string): string | null {
  // First match is enough: every m-section of one connection carries the same value.
  return /^a=fingerprint:(.+)$/m.exec(sdp)?.[1]?.trim() ?? null;
}

/** The transceiver carrying video in either direction, found by its m-line kind (its sender track may be null). */
function videoTransceiverOf(pc: RTCPeerConnection) {
  // receiver.track always exists and carries the m-line's kind, unlike sender.track.
  return pc.getTransceivers().find((t) => t.receiver.track.kind === "video" && t.currentDirection !== "stopped");
}

/** Puts `track` on the peer's video m-line: replaceTrack when one exists, so screen share needs no renegotiation. */
async function sendVideo(pc: RTCPeerConnection, track: MediaStreamTrack, stream: MediaStream) {
  // Look for an existing video slot first; adding a second m-line would show
  // the remote side two video tracks instead of one switching source.
  const transceiver = videoTransceiverOf(pc);
  try {
    // No video m-line yet (we joined with no camera): a new track forces a
    // renegotiation, which onnegotiationneeded handles like any other.
    if (!transceiver) {
      // Tagged with localStream so the remote groups it with our audio.
      pc.addTrack(track, stream);
      // Nothing more to do — the new sender already carries the track.
      return;
    }
    // Swaps the source in place; the remote keeps the same track, just new frames.
    await transceiver.sender.replaceTrack(track);
    // A slot opened receive-only (no camera at join) can't send until its
    // direction flips; the change triggers negotiationneeded on its own.
    if (transceiver.direction === "recvonly" || transceiver.direction === "inactive") {
      // sendrecv, not sendonly: we still want their video on the same m-line.
      transceiver.direction = "sendrecv";
    }
  } catch (error) {
    // A peer closing mid-swap is expected during leave; log, don't crash the room.
    console.warn("[meeting] could not switch video source", error);
  }
}

/**
 * @param meetingId  pass `undefined` until the caller has proved membership
 *                   (the participant fetch succeeded). Starting earlier would
 *                   open a socket whose meeting:join the server refuses.
 * @param myUserId   the signed-in user; needed to ignore our own roster echo
 *                   and to decide politeness.
 */
export function useMeetingRoom(meetingId: string | undefined, myUserId: string | undefined) {
  // Chat history for this visit only — the backend has no history endpoint.
  const [messages, setMessages] = useState<MeetingChatMessage[]>([]);
  // A Set so repeated `isTyping:true` frames from one person stay one entry.
  const [typingUserIds, setTypingUserIds] = useState<Set<string>>(new Set());
  // Keyed by userId so add/update/remove are O(1) immutable patches.
  const [remotes, setRemotes] = useState<Record<string, RemotePeer>>({});
  // A snapshot stream for the self-view; a new object per change so React re-renders.
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  // While sharing, the self-view previews the screen instead of the camera.
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  // Null means "camera and mic both fine".
  const [mediaIssue, setMediaIssue] = useState<MediaIssue>(null);
  // Distinguishes "still asking for permission" from "got nothing".
  const [mediaPending, setMediaPending] = useState(true);
  // /join refused us (membership revoked between the roster fetch and now).
  const [joinDenied, setJoinDenied] = useState(false);
  // Toggle state mirrors track.enabled, kept in React so buttons re-render.
  const [micMuted, setMicMuted] = useState(false);
  // Same, for the camera track.
  const [cameraOff, setCameraOff] = useState(false);
  // The live session, readable by click handlers; null once torn down.
  const sessionRef = useRef<CallSession | null>(null);

  /** Asks for camera+mic and wires whatever we get into every existing peer connection. */
  // No synchronous setState before the first await: this runs from the effect,
  // and the pending/issue resets a retry needs live in retryMedia instead.
  const acquireMedia = useCallback(async (session: CallSession) => {
    // No media API at all (plain-http origin): `mediaApiMissing` below
    // reports it at render time, so there's nothing to set here.
    if (!navigator.mediaDevices?.getUserMedia) return;
    // Filled by whichever attempt succeeds first.
    let stream: MediaStream | null = null;
    // Remembers the last failure in case every attempt fails.
    let issue: MediaIssue = null;
    // Why the combined camera+mic request failed — tells "no camera" apart
    // from "camera blocked" when we end up with audio only.
    let firstIssue: MediaIssue = null;
    // Sequential, not parallel: each attempt may show a permission prompt.
    for (const constraints of MEDIA_ATTEMPTS) {
      // Torn down mid-sequence: don't flash the camera light for a dead room.
      if (sessionRef.current !== session) break;
      try {
        // Await inside the loop is the point — later attempts are fallbacks.
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        // First success wins.
        break;
      } catch (error) {
        // Classify so the UI can say something specific.
        issue = mediaIssueOf(error);
        // Only the first attempt asks for both devices.
        if (constraints === MEDIA_ATTEMPTS[0]) firstIssue = issue;
        // A missing device is worth a narrower retry.
        if (issue === "no-devices") continue;
        // Camera and mic permissions are separate: a blocked camera alone
        // fails the combined request, so try mic-only exactly once. Never
        // past that — each further attempt could be another prompt.
        if (issue === "denied" && constraints === MEDIA_ATTEMPTS[0]) continue;
        // Anything else (busy, mic also denied) won't improve with narrower constraints.
        break;
      }
    }
    // The room unmounted (or StrictMode remounted) while the prompt was open:
    // release the camera instead of leaving its light on for a dead session.
    if (sessionRef.current !== session) {
      // stop() is what actually releases the device.
      stream?.getTracks().forEach((track) => track.stop());
      // Don't touch state that now belongs to another session.
      return;
    }
    // Attempts are over either way.
    setMediaPending(false);
    // Total failure: show why, join receive-only (others can still be seen/heard).
    if (!stream) {
      // The last classified failure is the most specific one we have.
      setMediaIssue(issue);
      // Nothing to add to peers.
      return;
    }
    // Partial success still deserves an explanation of what's missing — and
    // "blocked" needs different advice than "not plugged in".
    setMediaIssue(
      stream.getVideoTracks().length === 0
        ? firstIssue === "denied"
          ? "camera-denied"
          : "no-camera"
        : stream.getAudioTracks().length === 0
          ? "no-mic"
          : null,
    );
    // Each track goes into our stream and into every peer already connected.
    for (const track of stream.getTracks()) {
      // A retry after a partial success re-acquires the device we already
      // hold; a second mic track would mean a second audio sender per peer.
      if (session.localStream.getTracks().some((held) => held.kind === track.kind)) {
        // Release the duplicate device handle.
        track.stop();
        // Keep the original.
        continue;
      }
      // localStream is the single source every peer's senders are tagged with.
      session.localStream.addTrack(track);
      // While sharing, the screen owns the video sender; stopScreenShare swaps the camera in later.
      if (track.kind === "video" && session.screenTrack) continue;
      // Peers created before media arrived (the prompt can take seconds) get
      // the track now; addTrack reuses their receive-only slot and the
      // resulting negotiationneeded renegotiates.
      for (const peer of session.peers.values()) peer.pc.addTrack(track, session.localStream);
    }
    // New object so the self-view's srcObject effect fires.
    setLocalStream(new MediaStream(session.localStream.getTracks()));
    // Fresh tracks start enabled; keep the toggles honest.
    setMicMuted(false);
    // Same for the camera toggle.
    setCameraOff(false);
  }, []);

  // The whole room lifecycle. Re-runs only if the meeting or the user changes.
  useEffect(() => {
    // Gated by the caller until membership is proven — see the JSDoc above.
    if (!meetingId || !myUserId) return;

    // Created per run, not per component: StrictMode's mount→unmount→mount
    // must not reuse a client the first cleanup already deactivated.
    const client = createRealtimeSocket();
    // All of this run's resources in one object, so cleanup and stale-async
    // checks have a single thing to compare against.
    const session: CallSession = {
      // This run's socket.
      client,
      // No peers until the roster or an offer creates them.
      peers: new Map(),
      // Empty until getUserMedia resolves.
      localStream: new MediaStream(),
      // Not sharing at start.
      screenTrack: null,
      // No picker open at start.
      sharePending: false,
      // Replaced by /join's servers once that resolves.
      iceServers: FALLBACK_ICE_SERVERS,
      // Not typing at start.
      isTyping: false,
    };
    // Publishes the session to click handlers and marks older runs stale.
    sessionRef.current = session;
    // Kicks off the permission prompt in parallel with /join — no reason to serialise them.
    void acquireMedia(session);

    /** One place that builds the signal destination, so typos can't split it. */
    function sendSignal(request: SignalRequest) {
      // The server re-checks sender membership and target presence; meetingId
      // names the room because one socket event carries every meeting's signals.
      const sent = client.emit("meeting:signal", { meetingId, ...request });
      // A dropped offer/answer/candidate can't be replayed meaningfully later
      // (the state it described may be gone), so mark the peer for a rebuild
      // when the socket comes back instead.
      if (!sent) {
        // The peer this frame was for, if we still hold it.
        const peer = session.peers.get(request.targetUserId);
        // Picked up by the onConnected snapshot.
        if (peer) peer.signalLost = true;
      }
    }

    /** Relays our local description; only offer/answer are relayable types. */
    function sendDescription(targetUserId: string, description: RTCSessionDescription | null) {
      // pranswer/rollback never leave the browser, and the relay rejects them anyway.
      if (!description || (description.type !== "offer" && description.type !== "answer")) return;
      // `candidate: null` is explicit to match the Java record exactly.
      sendSignal({ type: description.type, targetUserId, sdp: description.sdp, candidate: null });
    }

    /** Immutable patch of one tile; ignores users whose tile is already gone. */
    function patchRemote(userId: string, patch: Partial<RemotePeer>) {
      // Late events (a track or state change after close) must not resurrect a tile.
      setRemotes((prev) => (prev[userId] ? { ...prev, [userId]: { ...prev[userId], ...patch } } : prev));
    }

    /** Closes one peer connection and drops its tile. */
    function closePeer(userId: string) {
      // close() releases the ICE agent and stops remote tracks.
      session.peers.get(userId)?.pc.close();
      // Forget it so a later offer from this user starts a fresh connection.
      session.peers.delete(userId);
      // Remove the tile; return prev untouched when absent to skip a re-render.
      setRemotes((prev) => {
        // Nothing to remove.
        if (!prev[userId]) return prev;
        // Copy, then delete — keeps the update immutable.
        const next = { ...prev };
        // The departed participant's tile goes.
        delete next[userId];
        // New object triggers the re-render.
        return next;
      });
    }

    /**
     * Returns the peer for `userId`, creating it if needed.
     * @param initiator true when WE are expected to send the first offer (we
     *                  saw them join). Ensures audio and video m-lines exist
     *                  even with no local tracks, so a receive-only user still
     *                  produces an offer and the call can start.
     */
    function ensurePeer(userId: string, initiator: boolean): Peer {
      // Idempotent: roster events and offers can both name the same user.
      const existing = session.peers.get(userId);
      // Reuse rather than open a second connection to one person.
      if (existing) return existing;
      // +2 counts us and the newcomer; the plan wants a warning, not a block.
      if (session.peers.size + 2 > MESH_SOFT_CAP) {
        // Visible to whoever debugs a choppy call.
        console.warn(`[meeting] ${session.peers.size + 2} people in a mesh call; quality degrades past ${MESH_SOFT_CAP}.`);
      }
      // One connection per remote participant — that's what "mesh" means.
      const pc = new RTCPeerConnection({ iceServers: session.iceServers });
      // String compare of two UUIDs: both ends compute opposite answers, which
      // perfect negotiation requires (exactly one polite side per pair).
      const peer: Peer = {
        pc,
        polite: myUserId! < userId,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
        pendingCandidates: [],
        // Resolved, so the first signal starts immediately.
        queue: Promise.resolve(),
        // Nothing received from them yet.
        remoteFingerprint: null,
        // Nothing dropped yet.
        signalLost: false,
        // No restart spent yet.
        iceRestarted: false,
      };
      // Registered before any await so a racing offer finds this same peer.
      session.peers.set(userId, peer);
      // Tile appears immediately as "Connecting…".
      setRemotes((prev) => ({ ...prev, [userId]: { userId, stream: null, connectionState: pc.connectionState } }));

      // PERFECT NEGOTIATION, offer side: any change that needs negotiating
      // (first tracks, a camera arriving late, a direction flip) lands here.
      pc.onnegotiationneeded = async () => {
        try {
          // Marks the collision window for the incoming-offer check below.
          peer.makingOffer = true;
          // Argument-less form picks offer vs answer from the current state,
          // which is what lets both ends run identical code.
          await pc.setLocalDescription();
          // Relay whatever was just set.
          sendDescription(userId, pc.localDescription);
        } catch (error) {
          // A peer closed mid-negotiation lands here; nothing to recover.
          console.error("[meeting] could not create offer", error);
        } finally {
          // Always clear, or every later offer would look like a collision.
          peer.makingOffer = false;
        }
      };

      // Trickle ICE: send each candidate as it's found instead of waiting for all.
      pc.onicecandidate = ({ candidate }) => {
        // Null means "gathering done"; the relay rejects a null candidate.
        if (!candidate) return;
        // Exactly the three fields of MeetingSignalingDtos.IceCandidate — no
        // `usernameFragment`, so Jackson never sees a field the record lacks.
        sendSignal({
          type: "ice-candidate",
          targetUserId: userId,
          sdp: null,
          candidate: {
            candidate: candidate.candidate,
            sdpMid: candidate.sdpMid,
            sdpMLineIndex: candidate.sdpMLineIndex,
          },
        });
      };

      // Remote media: both tracks arrive tagged with the sender's localStream.
      pc.ontrack = ({ track, streams }) => {
        // streams[0] is always set because every sender passes a stream; the
        // fallback only guards a non-conforming remote.
        patchRemote(userId, { stream: streams[0] ?? new MediaStream([track]) });
      };

      // Feeds the tile's status text, including the TURN-less "failed" state.
      pc.onconnectionstatechange = () => {
        // Copy the enum into React state; the tile does the wording.
        patchRemote(userId, { connectionState: pc.connectionState });
        // Recovered: a later failure deserves its own restart.
        if (pc.connectionState === "connected") peer.iceRestarted = false;
        // One ICE restart per failure. It fixes a changed network (Wi-Fi →
        // mobile); it can't fix a NAT that needs TURN, so never loop on it.
        else if (pc.connectionState === "failed" && !peer.iceRestarted) {
          // Spend the one attempt.
          peer.iceRestarted = true;
          // Fires negotiationneeded with fresh ICE credentials; perfect
          // negotiation handles it like any other offer, glare included.
          pc.restartIce();
        }
      };

      // Audio always; for video the screen wins while sharing, so a peer who
      // joins mid-share sees the share, not the camera.
      const outgoing = [
        ...session.localStream.getAudioTracks(),
        ...(session.screenTrack ? [session.screenTrack] : session.localStream.getVideoTracks()),
      ];
      // addTrack (not addTransceiver) so these can be matched to the m-lines of
      // an incoming offer instead of forcing a second round of negotiation.
      for (const track of outgoing) pc.addTrack(track, session.localStream);
      // Only the initiator: a receive-only offer still has to carry audio and
      // video m-lines, or the other side's media would have nowhere to go.
      if (initiator) {
        // Both kinds, checked separately: a mic-only user still needs a video slot to receive into.
        for (const kind of ["audio", "video"] as const) {
          // Skip kinds we're already sending.
          if (!outgoing.some((track) => track.kind === kind)) pc.addTransceiver(kind, { direction: "recvonly" });
        }
      }
      // Caller uses it to apply a signal straight away.
      return peer;
    }

    /**
     * Routes one incoming signal to its peer, synchronously, then queues the
     * async work. Routing stays out of the queue on purpose: deciding that a
     * peer must be replaced can't wait behind work for the connection being replaced.
     */
    function onSignal(payload: unknown) {
      // Graceful deactivate keeps the subscription alive for a moment after
      // teardown; a frame landing then must not build a peer nobody closes.
      if (sessionRef.current !== session) return;
      // The wrapper already JSON-parsed it; shape is the server's SignalEnvelope.
      const signal = payload as SignalEnvelope;
      // Defensive: our topic should only carry frames for us, from someone else.
      if (signal.targetUserId !== myUserId || signal.fromUserId === myUserId) return;
      // Only offers and answers carry SDP, hence a fingerprint.
      const fingerprint = signal.sdp ? fingerprintOf(signal.sdp) : null;
      // The peer we hold for this sender, if any.
      const held = session.peers.get(signal.fromUserId);
      // A different DTLS fingerprint means a different RTCPeerConnection on
      // their side (they reloaded, reconnected, or rebuilt after our drop).
      // Compared against the last SDP *received*, not the last applied, so it
      // also works when we're stuck in have-local-offer and never applied any.
      if (held?.remoteFingerprint && fingerprint && fingerprint !== held.remoteFingerprint) {
        // An answer from the old connection is stale: we already moved on.
        if (signal.type === "answer") return;
        // An offer from the new one: our old connection can't take it, so
        // start over; ensurePeer below creates the fresh one.
        closePeer(signal.fromUserId);
      }
      // Only an offer may create a connection. An answer or candidate for an
      // unknown peer is a straggler from someone who already left, and
      // creating a peer for it would leave a ghost tile stuck on "Connecting…".
      const peer = signal.type === "offer" ? ensurePeer(signal.fromUserId, false) : session.peers.get(signal.fromUserId);
      // Straggler — see above.
      if (!peer) return;
      // Recorded before the perfect-negotiation decision, so even an offer we
      // end up ignoring teaches us which connection they're on.
      if (fingerprint) peer.remoteFingerprint = fingerprint;
      // Serialised per peer: applySignal never throws, so the chain never breaks.
      peer.queue = peer.queue.then(() => applySignal(peer, signal));
    }

    /** PERFECT NEGOTIATION, receive side (the MDN reference algorithm), one signal at a time per peer. */
    async function applySignal(peer: Peer, signal: SignalEnvelope) {
      // Replaced or closed while this waited in the queue: its turn is moot.
      if (session.peers.get(signal.fromUserId) !== peer) return;
      // Local alias; every branch below talks to this connection.
      const { pc } = peer;
      try {
        // Candidates are not descriptions; handle and return early.
        if (signal.type === "ice-candidate") {
          // The relay requires it, but a null here would throw in addIceCandidate.
          if (!signal.candidate) return;
          // Arrived before its offer (thread-pool relay reordering): hold it.
          if (!pc.remoteDescription) {
            // Flushed right after setRemoteDescription below.
            peer.pendingCandidates.push(signal.candidate);
            // Nothing more until the description lands.
            return;
          }
          try {
            // Normal path: candidate for a description we already applied.
            await pc.addIceCandidate(signal.candidate);
          } catch (error) {
            // Candidates for an offer we deliberately ignored are expected to fail.
            if (!peer.ignoreOffer) throw error;
          }
          // Candidate handled.
          return;
        }
        // Offer/answer without SDP would be rejected by the relay; guard anyway.
        if (!signal.sdp) return;
        // We can take an offer only if we aren't mid-way through our own.
        const readyForOffer =
          !peer.makingOffer && (pc.signalingState === "stable" || peer.isSettingRemoteAnswerPending);
        // Glare: both sides offered at once.
        const offerCollision = signal.type === "offer" && !readyForOffer;
        // The impolite side wins a collision by ignoring the other's offer.
        peer.ignoreOffer = !peer.polite && offerCollision;
        // Impolite + collision: keep our offer, drop theirs.
        if (peer.ignoreOffer) return;
        // Lets a new offer arriving mid-answer count as non-colliding.
        peer.isSettingRemoteAnswerPending = signal.type === "answer";
        try {
          // For the polite side in a collision this implicitly rolls back our own offer first.
          await pc.setRemoteDescription({ type: signal.type, sdp: signal.sdp });
        } finally {
          // Cleared even on failure, or a stuck `true` would hide future glare.
          peer.isSettingRemoteAnswerPending = false;
        }
        // Now that a remote description exists, early candidates can be applied.
        for (const candidate of peer.pendingCandidates.splice(0)) {
          // A stale candidate from a rolled-back round is harmless; don't abort the rest.
          await pc.addIceCandidate(candidate).catch(() => undefined);
        }
        // An offer needs our answer; an answer completes the round.
        if (signal.type === "offer") {
          // Argument-less: creates and sets the answer in one step.
          await pc.setLocalDescription();
          // Back to the sender, by their server-verified id.
          sendDescription(signal.fromUserId, pc.localDescription);
        }
      } catch (error) {
        // The server never reports relay errors back, so the console is the only trail.
        console.error("[meeting] signaling failed", error);
      }
    }

    /**
     * Runs on EVERY connect, first included. Re-reads who's present and
     * offers to each of them, because roster events alone can't be relied on:
     * - `participant-joined` fires only for a user's FIRST session
     *   (MeetingService.join), so if we rejoin before the server processed our
     *   old socket's disconnect, nobody is told — and if only occupants
     *   offered, nobody would. Offering from both sides costs one glare,
     *   which perfect negotiation resolves.
     * - After a socket drop we missed every event sent meanwhile: people who
     *   left get their tiles dropped, people who arrived get an offer.
     * @param suspects peers snapshotted at connect time whose last exchange
     *                 may have been lost; rebuilt if still unchanged and present.
     */
    const reconcileRoster = async (suspects: [string, Peer][]) => {
      // Filled from the REST roster.
      let present: Set<string>;
      try {
        // Same endpoint as the pre-connect call; excludes us, and now
        // reflects our own join too.
        present = new Set((await fetchMeetingJoin(meetingId)).existingParticipants.map((p) => p.userId));
      } catch {
        // Best effort: live roster events still flow, so a failed refresh isn't fatal.
        return;
      }
      // The room may have closed during the fetch.
      if (sessionRef.current !== session) return;
      // Snapshot keys first: closePeer deletes from the map being iterated.
      for (const userId of [...session.peers.keys()]) if (!present.has(userId)) closePeer(userId);
      // A suspect that a fresh offer already replaced is fine as it is; only
      // the untouched ones are torn down for the re-offer below.
      for (const [userId, peer] of suspects) {
        // Unchanged and still here: their side may be waiting on a frame we dropped.
        if (present.has(userId) && session.peers.get(userId) === peer) closePeer(userId);
      }
      // ensurePeer is idempotent, so this only creates the ones we lack —
      // including the suspects closed just above.
      for (const userId of present) ensurePeer(userId, true);
    };

    /** Chat, typing and roster frames — all share /topic/meeting/{id}. */
    function handleRoomEvent(payload: unknown) {
      // Same post-teardown guard as onSignal: no ghost tiles, no stale chat.
      if (sessionRef.current !== session) return;
      // A `null` or primitive body has no shape to dispatch on.
      if (typeof payload !== "object" || payload === null) return;
      // Narrowed below by which discriminating field is present.
      const event = payload as RoomEvent;
      // Only roster events carry `type` (chat and typing records have no such field).
      if ("type" in event) {
        // Our own announcement echoes back to us too; never connect to ourselves.
        if (event.userId === myUserId) return;
        // Plan §3.5: the occupant already here makes the offer to the newcomer.
        if (event.type === "participant-joined") ensurePeer(event.userId, true);
        // Both clean leaves and dropped sockets tear down the same way.
        else if (event.type === "participant-left") {
          // Their connection and tile go.
          closePeer(event.userId);
          // Someone who left mid-sentence must not stay "typing…" forever.
          setTypingUserIds((prev) => {
            // Skip the re-render when they weren't typing.
            if (!prev.has(event.userId)) return prev;
            // Copy so React sees a new Set.
            const next = new Set(prev);
            // Their indicator goes.
            next.delete(event.userId);
            // New Set triggers the re-render.
            return next;
          });
        }
        // Roster event handled.
        return;
      }
      // Typing events are the only remaining shape with `isTyping`.
      if ("isTyping" in event) {
        // Copy-and-modify keeps the update immutable.
        setTypingUserIds((prev) => {
          // New Set so React notices.
          const next = new Set(prev);
          // Add on start, remove on stop.
          if (event.isTyping) next.add(event.userId);
          // Stop typing.
          else next.delete(event.userId);
          // Hand the new Set back.
          return next;
        });
        // Typing handled.
        return;
      }
      // Runtime guard: an unknown future shape must not render as a blank chat bubble.
      if ("text" in event) setMessages((prev) => [...prev, event]);
    }

    // Runs after every (re)connect, once subscriptions are resent.
    client.onConnected(() => {
      // Snapshot now, before new frames move anything: a peer that lost a
      // frame, or is stuck mid-exchange, may be waiting on something that
      // will never arrive. Empty on the first connect.
      const suspects = [...session.peers.entries()].filter(
        ([, peer]) => peer.signalLost || peer.pc.signalingState !== "stable",
      );
      // Identity comes from the socket's verified token; only the room is named.
      // Re-sent on reconnect because the server tracks occupancy per socket.
      client.emit("meeting:join", { meetingId });
      // First connect and reconnects alike — see reconcileRoster.
      void reconcileRoster(suspects);
    });
    // Roster, chat and typing for the whole room — three events, one handler.
    client.on("meeting:roster", handleRoomEvent);
    client.on("meeting:chat", handleRoomEvent);
    client.on("meeting:typing", handleRoomEvent);
    // Signals addressed to us only: the server emits them to our private room,
    // so (unlike sb's /peer/{userId} topic) nobody else can listen in.
    client.on("meeting:signal", onSignal);

    // Connect only after /join tells us which ICE servers to use, so no peer
    // connection is ever created with the wrong config.
    void (async () => {
      try {
        // Section 3.2's pre-subscribe call.
        const join = await fetchMeetingJoin(meetingId);
        // A `turn:` URL without username/credential makes `new RTCPeerConnection`
        // throw, and this List<String> contract can't carry credentials — so
        // only STUN entries are usable from it.
        const stunUrls = join.iceServers.filter((url) => /^stuns?:/i.test(url));
        // Say so loudly: someone configured TURN expecting it to work.
        if (stunUrls.length < join.iceServers.length) {
          // A console note, not UI: this is an ops misconfiguration, not a user problem.
          console.warn("[meeting] ignoring non-STUN ICE servers from /join: the response has no slot for TURN credentials.");
        }
        // Keep the public fallback if the server sent nothing usable.
        if (stunUrls.length > 0) session.iceServers = [{ urls: stunUrls }];
      } catch (error) {
        // A 4xx is a definite "not for you": opening the socket would just
        // loop on a rejected SUBSCRIBE. 5xx/network falls through to the
        // public STUN fallback, and chat may still work over the socket.
        if (error instanceof ApiError && error.status < 500) {
          // Only if this run is still the live one.
          if (sessionRef.current === session) setJoinDenied(true);
          // Don't connect.
          return;
        }
      }
      // The room may have unmounted while /join was in flight.
      if (sessionRef.current !== session) return;
      // 1on1: chat is persisted, so load the latest page before going live.
      try {
        // Newest first from the server; the panel renders oldest first.
        const history = (await fetchMeetingMessages(meetingId)).content.reverse();
        // Merge rather than replace: a live line may already have arrived.
        if (sessionRef.current === session) {
          setMessages((prev) => {
            // Ids already shown, so a line in both sources renders once.
            const seen = new Set(history.map((m) => m.id));
            return [...history, ...prev.filter((m) => !seen.has(m.id))];
          });
        }
      } catch {
        // History is a nicety; the live room works without it.
      }
      // Open the socket last, once ICE config and history are in place.
      if (sessionRef.current === session) client.connect();
    })();

    // Teardown, in the order the server and the browser need it.
    return () => {
      // First: every pending async step above now sees itself as stale.
      sessionRef.current = null;
      // Clear our typing indicator for others while the socket is still up.
      if (session.isTyping) client.emit("meeting:typing", { meetingId, isTyping: false });
      // The clean leave (reason "explicit"); the server's disconnect handler
      // covers us anyway if this event is lost.
      client.emit("meeting:leave", { meetingId });
      // Close every peer connection — releases ICE agents and remote tracks.
      for (const peer of session.peers.values()) peer.pc.close();
      // Drop references so nothing late can touch a closed connection.
      session.peers.clear();
      // Ends the browser's "you are sharing your screen" bar.
      session.screenTrack?.stop();
      // Turns the camera light and mic indicator off.
      for (const track of session.localStream.getTracks()) track.stop();
      // After the frames above, so they were written before the socket closes.
      client.disconnect();
      // State reset lives here, not at the next start: when the caller's gate
      // drops to `undefined` (roster reload) there is no next start, and the
      // dead session's tiles/chat would otherwise linger. On a real unmount
      // these are no-ops.
      setMessages([]);
      // Typing indicators belong to the dead session too.
      setTypingUserIds(new Set());
      // Tiles of closed peer connections.
      setRemotes({});
      // The self-view's tracks were just stopped.
      setLocalStream(null);
      // The screen track was just stopped.
      setScreenStream(null);
      // A new session starts by asking for media again.
      setMediaPending(true);
      // Its issue may not apply to the next session.
      setMediaIssue(null);
      // A denial is per-session; the next one re-checks.
      setJoinDenied(false);
      // Fresh tracks start enabled.
      setMicMuted(false);
      // Same for the camera toggle.
      setCameraOff(false);
    };
  }, [meetingId, myUserId, acquireMedia]);

  /** Mute keeps the sender and sends silence, so unmuting needs no renegotiation. */
  function toggleMic() {
    // No session means the room is torn down or not started; nothing to toggle.
    const session = sessionRef.current;
    // Guard.
    if (!session) return;
    // Flip from the rendered state so the button and the track never disagree.
    const muted = !micMuted;
    // enabled=false keeps the track live but silent.
    for (const track of session.localStream.getAudioTracks()) track.enabled = !muted;
    // Re-render the button's pressed state.
    setMicMuted(muted);
  }

  /**
   * Camera off sends black frames via `enabled = false`.
   * ponytail: the camera light stays on while "off"; stop the track and
   * replaceTrack(null) if that privacy cue matters, at the cost of a second
   * permission-free getUserMedia on resume.
   */
  function toggleCamera() {
    // Same guard as toggleMic.
    const session = sessionRef.current;
    // Guard.
    if (!session) return;
    // Flip from rendered state.
    const off = !cameraOff;
    // Black frames instead of renegotiating the video m-line away.
    for (const track of session.localStream.getVideoTracks()) track.enabled = !off;
    // Re-render the button and the self-view label.
    setCameraOff(off);
  }

  /** Ends a share and puts the camera (or nothing) back on every video sender. */
  function stopScreenShare(session: CallSession) {
    // Already stopped (the button and the browser's own bar can both fire).
    const screenTrack = session.screenTrack;
    // Guard against a double stop.
    if (!screenTrack) return;
    // Cleared first so peers created from here on get the camera.
    session.screenTrack = null;
    // Prevents stop() below from re-entering this function via onended.
    screenTrack.onended = null;
    // Releases the capture and hides the browser's sharing bar.
    screenTrack.stop();
    // Null when there is no camera: replaceTrack(null) just stops sending video.
    const camera = session.localStream.getVideoTracks()[0] ?? null;
    // Same m-line, original source — no renegotiation.
    for (const peer of session.peers.values()) {
      // A closed peer's sender may reject; that's fine during teardown.
      void videoTransceiverOf(peer.pc)?.sender.replaceTrack(camera).catch(() => undefined);
    }
    // Self-view goes back to the camera — only if this session is still the live one.
    if (sessionRef.current === session) setScreenStream(null);
  }

  /** getDisplayMedia + RTCRtpSender.replaceTrack: swaps the camera for the screen on every peer. */
  async function toggleScreenShare() {
    // Guard as above.
    const session = sessionRef.current;
    // Guard.
    if (!session) return;
    // Pressed again while sharing = stop.
    if (session.screenTrack) {
      // Restores the camera everywhere.
      stopScreenShare(session);
      // Done.
      return;
    }
    // Picker already open: a second capture would replace the first's
    // reference and leave it running with nothing able to stop it.
    if (session.sharePending) return;
    // Claimed before the await so a double-click's second call bails above.
    session.sharePending = true;
    // Declared outside try so the code after it can use the stream.
    let display: MediaStream;
    try {
      // Video only: tab/system audio would need a second sender and mixing decisions.
      display = await navigator.mediaDevices.getDisplayMedia({ video: true });
    } catch {
      // Cancelling the picker rejects with NotAllowedError — a choice, not an error.
      return;
    } finally {
      // Picker closed either way (finally runs after the catch's return too).
      session.sharePending = false;
    }
    // The room closed while the picker was open: release the capture.
    if (sessionRef.current !== session) {
      // Otherwise the browser keeps showing "sharing" for a dead room.
      display.getTracks().forEach((track) => track.stop());
      // Nothing to wire up.
      return;
    }
    // getDisplayMedia({video:true}) yields exactly one video track.
    const [screenTrack] = display.getVideoTracks();
    // Defensive: some browsers have returned empty streams on odd picker paths.
    if (!screenTrack) {
      // Release whatever else the picker handed back (e.g. a tab-audio track).
      display.getTracks().forEach((track) => track.stop());
      // Nothing to share.
      return;
    }
    // Recorded before the swaps so a peer created mid-swap sends the screen.
    session.screenTrack = screenTrack;
    // The browser's own "Stop sharing" button ends the track without going
    // through our button — restore the camera then too.
    screenTrack.onended = () => stopScreenShare(session);
    // Each peer swaps independently; one failure must not block the others.
    for (const peer of session.peers.values()) void sendVideo(peer.pc, screenTrack, session.localStream);
    // Self-view previews what others now see.
    setScreenStream(display);
  }

  /** Shown after denial/busy: user fixed the cause and wants another go without leaving. */
  function retryMedia() {
    // Guard as above.
    const session = sessionRef.current;
    // Torn down: nothing to retry into.
    if (!session) return;
    // Shows "Starting camera…" instead of the old error while the prompt is up.
    setMediaPending(true);
    // Hides the notice (and its button) so a double-click can't start two attempts.
    setMediaIssue(null);
    // acquireMedia adds new tracks to every existing peer, so no rejoin is needed.
    void acquireMedia(session);
  }

  /** Chat over the shared socket; the server stamps sender and time. */
  function sendChat(text: string) {
    // Silently dropped while disconnected — same as the donor.
    sessionRef.current?.client.emit("meeting:chat", { meetingId, text });
  }

  /** Sends typing state only on change, so keystrokes don't flood the topic. */
  function reportTyping(isTyping: boolean) {
    // Guard as above.
    const session = sessionRef.current;
    // No session, or nothing changed: send nothing.
    if (!session || session.isTyping === isTyping) return;
    // Remembered so teardown knows whether to send a final `false`.
    session.isTyping = isTyping;
    // The room plus the one flag the server forwards.
    session.client.emit("meeting:typing", { meetingId, isTyping });
  }

  // Insecure (plain-http) origins expose no navigator.mediaDevices. A static
  // fact about the page, so derived at render rather than stored as state.
  const mediaApiMissing = !navigator.mediaDevices?.getUserMedia;
  // Derived, not stored: always consistent with the stream we hold.
  const hasAudio = (localStream?.getAudioTracks().length ?? 0) > 0;
  // Same for video.
  const hasVideo = (localStream?.getVideoTracks().length ?? 0) > 0;

  // Everything the page renders or wires to a button.
  return {
    messages,
    typingUserIds,
    // Array for rendering; insertion order keeps tiles from jumping around.
    remotes: Object.values(remotes),
    localStream,
    screenStream,
    // Derived so a button can't claim "sharing" after the track ended.
    sharing: screenStream !== null,
    // Mobile browsers have no getDisplayMedia; the button disables instead of throwing.
    canShareScreen: typeof navigator.mediaDevices?.getDisplayMedia === "function",
    hasAudio,
    hasVideo,
    micMuted,
    cameraOff,
    // "insecure" wins: no other media state can apply without the API.
    mediaIssue: mediaApiMissing ? "insecure" : mediaIssue,
    // Nothing is pending when there's nothing to ask for.
    mediaPending: mediaApiMissing ? false : mediaPending,
    joinDenied,
    toggleMic,
    toggleCamera,
    toggleScreenShare,
    retryMedia,
    sendChat,
    reportTyping,
  };
}

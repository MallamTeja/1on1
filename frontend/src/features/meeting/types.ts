/**
 * Meeting-room wire types that lib/types.ts doesn't carry. Each one mirrors a
 * Java record field-for-field — the source is named on every type so a
 * backend rename has an obvious place to be checked against.
 *
 * Jackson conventions this repo relies on: UUIDs arrive as strings, Instants
 * as ISO-8601 strings, and nullable fields arrive as `null`, never absent
 * (inclusion is `always`) — hence `| null` rather than `?`.
 */
// Reused rather than redeclared: ParticipantSummary {userId, fullName} is the
// same record behind both /participants and /join, and one TS type for it
// keeps the two from drifting apart.
// lib/meetingApi in 1on1 (lib/types is the auth types file).
import type { MeetingParticipant } from "../../lib/meetingApi";

/** GET /api/meetings/{meetingId}/join — MeetingDtos.JoinResponse. */
export type JoinResponse = {
  // Echoed back by the server; kept so the type is a faithful mirror.
  meetingId: string;
  // RTCIceServer `urls` strings only — the Java side is List<String>, so it
  // has no slot for TURN credentials (see useMeetingRoom's ICE filter).
  iceServers: string[];
  // Who is in the room right now, never including the caller.
  existingParticipants: MeetingParticipant[];
};

/** MeetingSignalingDtos.IceCandidate — the three fields RTCIceCandidate.toJSON() shares with it. */
export type IceCandidatePayload = {
  // The SDP `a=candidate` line; the relay forwards it byte-for-byte.
  candidate: string;
  // Nullable on both the browser and Java side, so typed to match.
  sdpMid: string | null;
  // Java `Integer`, so it can arrive as null rather than a number.
  sdpMLineIndex: number | null;
};

/** MeetingSignalingDtos.TYPE_* — the only kinds the relay forwards; anything else is rejected server-side. */
export type SignalType = "offer" | "answer" | "ice-candidate";

/** Client → /app/meeting/{id}/signal — MeetingSignalingDtos.SignalRequest. No sender field: the server fills it from the session. */
export type SignalRequest = {
  // Tells the receiver which branch of perfect negotiation applies.
  type: SignalType;
  // Routes the frame to exactly one peer's topic instead of broadcasting.
  targetUserId: string;
  // Present for offer/answer; the relay rejects those without it.
  sdp: string | null;
  // Present for ice-candidate; the relay rejects those without it.
  candidate: IceCandidatePayload | null;
};

/** Server → /topic/meeting/{id}/peer/{myUserId} — MeetingSignalingDtos.SignalEnvelope. */
export type SignalEnvelope = {
  // Same discriminator the sender used.
  type: SignalType;
  // Server-derived from the authenticated session, so it is the only field
  // that can be trusted to pick which RTCPeerConnection a signal belongs to.
  fromUserId: string;
  // Always the receiving user; checked defensively before acting on a frame.
  targetUserId: string;
  // Forwarded unmodified from the sender.
  sdp: string | null;
  // Forwarded unmodified from the sender.
  candidate: IceCandidatePayload | null;
};

/** Server → /topic/meeting/{id} — MeetingRosterDtos.ParticipantJoined. */
export type ParticipantJoinedEvent = {
  // MeetingRosterDtos.TYPE_PARTICIPANT_JOINED; the only way to tell this
  // apart from chat/typing frames sharing the same topic.
  type: "participant-joined";
  // Who arrived — the peer an existing occupant must now open a connection to.
  userId: string;
  // Snapshotted server-side, so a tile can be labelled before /participants matches.
  displayName: string;
  // Instant as ISO string; unused today but part of the record.
  at: string;
};

/** Server → /topic/meeting/{id} — MeetingRosterDtos.ParticipantLeft. */
export type ParticipantLeftEvent = {
  // MeetingRosterDtos.TYPE_PARTICIPANT_LEFT.
  type: "participant-left";
  // Whose peer connection and tile to tear down.
  userId: string;
  // REASON_EXPLICIT vs REASON_DISCONNECT — diagnostic only; both tear down identically.
  reason: "explicit" | "disconnect";
};

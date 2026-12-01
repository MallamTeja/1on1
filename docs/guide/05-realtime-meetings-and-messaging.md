# 05 — Realtime: meeting room and direct messaging

> **Status.**
> - **Meeting room: built, pending deploy; prod realtime blocked on TLS.**
>   Migration `0050_meetings`, the Socket.IO server, the REST routes and the
>   WebRTC room UI exist in the working tree and pass the test suite. Even once
>   deployed, the socket can't be reached from the https site until the API box
>   has TLS (see [§9](#9-why-prod-realtime-is-blocked-on-tls)). Today it runs
>   locally only.
> - **Direct messaging: IN PROGRESS.** Another session is building it right now.
>   This guide describes only what the code shows on 2026-12-01. Expect changes.
>
> **Repo:** `1on1` only (Node/Express + React/Vite/TS). "Donor" or "sb" in the
> code means `1on1_sb` was the spec for message shapes. `1on1_sb` used STOMP;
> none of its realtime code was ported.

This guide covers the two features that need the server to *push* to the
browser: a 1-on-1 video room (WebRTC, with Socket.IO as the signaling channel)
and direct messages (REST plus a socket push). They share one Socket.IO server
and one auth gate.

---

## Contents

1. [The map](#1-the-map)
2. [Endpoints and socket events](#2-endpoints-and-socket-events)
3. [The schema](#3-the-schema)
4. [One room per booking: createMeetingForBooking](#4-one-room-per-booking-createmeetingforbooking)
5. [WebRTC in one page](#5-webrtc-in-one-page)
6. [Auth once, at the door](#6-auth-once-at-the-door)
7. [Security story: the eavesdropping topic](#7-security-story-the-eavesdropping-topic)
8. [Limits: size caps, no TURN, one process](#8-limits-size-caps-no-turn-one-process)
9. [Why prod realtime is blocked on TLS](#9-why-prod-realtime-is-blocked-on-tls)
10. [Config: VITE_REALTIME_URL and the dev proxy](#10-config-vite_realtime_url-and-the-dev-proxy)
11. [Direct messaging (in progress)](#11-direct-messaging-in-progress)
12. [Tests that pin all of this](#12-tests-that-pin-all-of-this)

---

## 1. The map

| Concern | Backend | Frontend |
|---|---|---|
| Socket.IO server, auth, rooms, signaling relay, chat | [realtime/meetingSocket.js](../../backend/src/realtime/meetingSocket.js) | [lib/meetingApi.ts](../../frontend/src/lib/meetingApi.ts) (socket adapter) |
| Per-user push room (DMs) | [realtime/userEvents.js](../../backend/src/realtime/userEvents.js) | [features/messages/useDmSocket.ts](../../frontend/src/features/messages/useDmSocket.ts) |
| Meeting rules: who may join, idempotent create | [services/meetings.js](../../backend/src/services/meetings.js) | — |
| Meeting REST | [routes/meetings.js](../../backend/src/routes/meetings.js) | [features/meeting/api.ts](../../frontend/src/features/meeting/api.ts), [lib/meetingApi.ts](../../frontend/src/lib/meetingApi.ts) |
| Meeting store | [meetingRepository.pg.js](../../backend/src/repositories/meetingRepository.pg.js), [.memory.js](../../backend/src/repositories/meetingRepository.memory.js) | — |
| WebRTC peer connections | — | [features/meeting/useMeetingRoom.ts](../../frontend/src/features/meeting/useMeetingRoom.ts), [MeetingRoom.tsx](../../frontend/src/features/meeting/MeetingRoom.tsx) |
| DM REST + store | [routes/messages.js](../../backend/src/routes/messages.js), [messageRepository.pg.js](../../backend/src/repositories/messageRepository.pg.js) | [lib/messagesApi.ts](../../frontend/src/lib/messagesApi.ts), [features/messages/MessagesPage.tsx](../../frontend/src/features/messages/MessagesPage.tsx) |

Socket.IO attaches to the **same** `http.Server` and port as the REST API
([server.js#L455](../../backend/src/server.js#L455)). No second process.

```mermaid
flowchart LR
  subgraph A["Browser A - requester"]
    UA["useMeetingRoom.ts"]
  end
  subgraph B["Browser B - provider"]
    UB["useMeetingRoom.ts"]
  end
  subgraph Box["Lightsail box - one Node process"]
    REST["Express REST<br/>/api/meetings, /api/conversations"]
    IO["Socket.IO<br/>meetingSocket.js + userEvents.js"]
    Pres[("in-memory presence Map")]
  end
  PG[("Postgres<br/>meeting, meeting_message,<br/>conversation, conversation_message")]
  STUN["Public STUN server"]
  UA -->|"GET /join: ICE servers, roster"| REST
  UA <-->|"wss: join, signal, chat"| IO
  UB <-->|"wss: join, signal, chat"| IO
  IO --- Pres
  REST --> PG
  IO -->|"chat persisted"| PG
  UA -.->|"what is my public address?"| STUN
  UB -.->|"what is my public address?"| STUN
  UA <==>|"audio and video, peer to peer"| UB
```

Read the arrows carefully: **the server never sees audio or video.** Media
flows browser to browser. The server only relays the small text messages that
let the two browsers find each other (signaling), plus chat.

---

## 2. Endpoints and socket events

### Meeting REST — [routes/meetings.js](../../backend/src/routes/meetings.js)

All need auth. A missing meeting and a meeting you're not in both answer
**404 "Meeting not found"**, so ids can't be probed.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/meetings?bookingId=` | participant | `{ meetingId }` for a booking. Self-healing: creates the room if the accept hook failed, but only for a joinable booking. [#L73](../../backend/src/routes/meetings.js#L73) |
| GET | `/api/meetings/:id/participants` | participant | The booking's two parties. [#L90](../../backend/src/routes/meetings.js#L90) |
| GET | `/api/meetings/:id/join` | participant | `{ iceServers, existingParticipants }`. Not the security gate; the socket re-checks. [#L104](../../backend/src/routes/meetings.js#L104) |
| GET | `/api/meetings/:id/messages?cursor&size` | participant | Chat history, newest first, keyset paged. New vs sb, which stored chat but never served it. [#L117](../../backend/src/routes/meetings.js#L117) |

### Socket events — [meetingSocket.js](../../backend/src/realtime/meetingSocket.js)

| Direction | Event | Payload | Server checks |
|---|---|---|---|
| client to server | `meeting:join` | `{ meetingId }` + ack | UUID, meeting exists, `isParticipant`, not ENDED, booking joinable. [#L149](../../backend/src/realtime/meetingSocket.js#L149) |
| client to server | `meeting:leave` | `{ meetingId }` | Only meetings this socket joined. [#L200](../../backend/src/realtime/meetingSocket.js#L200) |
| client to server | `meeting:signal` | `{ meetingId, type, targetUserId, sdp, candidate }` | Sender joined, type valid, size caps, target is a participant **and** present. [#L207](../../backend/src/realtime/meetingSocket.js#L207) |
| client to server | `meeting:chat` | `{ meetingId, text }` + ack | Sender joined, 1-4000 chars, persisted first. [#L244](../../backend/src/realtime/meetingSocket.js#L244) |
| client to server | `meeting:typing` | `{ meetingId, isTyping }` | Sender joined. Never stored. [#L265](../../backend/src/realtime/meetingSocket.js#L265) |
| server to client | `meeting:roster` | `participant-joined` / `participant-left` | First tab in, last tab out only. |
| server to client | `meeting:signal` | `fromUserId` stamped by the server | Delivered to one user's private room. |
| server to client | `meeting:chat` | the stored row | Whole room, sender included. |
| server to client | `dm:message` | the stored DM row | The `user:<id>` room (§11). |

---

## 3. The schema

Source: [0050_meetings.js](../../backend/migrations/0050_meetings.js) and
[0060_direct_messages.js](../../backend/migrations/0060_direct_messages.js).

```mermaid
erDiagram
  session_booking ||--o| meeting : "gets one room"
  meeting ||--o{ meeting_message : "chat"
  app_user |o--o{ meeting_message : "sends"
  app_user ||--o{ conversation : "low side"
  app_user ||--o{ conversation : "high side"
  conversation ||--o{ conversation_message : "thread"
  app_user ||--o{ conversation_message : "sends"

  meeting {
    uuid id PK
    uuid booking_id FK "UNIQUE uq_meeting_booking"
    varchar status "SCHEDULED ACTIVE ENDED"
    timestamptz started_at
    timestamptz ended_at
  }
  meeting_message {
    uuid id PK
    uuid meeting_id FK
    uuid sender_id FK "SET NULL"
    text body "1 to 4000 chars"
    timestamptz created_at
  }
  conversation {
    uuid id PK
    uuid user_low_id FK "CHECK low < high"
    uuid user_high_id FK "UNIQUE pair"
    timestamptz low_last_read_at
    timestamptz high_last_read_at
    timestamptz last_message_at "NULL hides empty threads"
  }
  conversation_message {
    uuid id PK
    uuid conversation_id FK
    uuid sender_id FK
    text body "1 to 4000 chars"
    timestamptz created_at
  }
```

Choices worth noticing:

- **No participant table for meetings.** Who may join is *derived from the
  booking* (requester + provider), read by a JOIN in
  [findMeeting](../../backend/src/repositories/meetingRepository.pg.js#L27).
  A second copy of "who is in this session" would drift when a booking changes.
  **Pattern: derive, don't duplicate.**
- **Presence is not in the database.** "Who is in the room right now" changes
  every few seconds and is worthless after a restart, so it is a `Map` in memory
  ([meetingSocket.js#L63](../../backend/src/realtime/meetingSocket.js#L63)).
- **Chat is persisted**, so a late joiner or a reload sees the history. The
  `ck_meeting_message_body` CHECK
  ([0050_meetings.js#L70](../../backend/migrations/0050_meetings.js#L70)) caps
  it in SQL too, because socket messages bypass `express.json()`'s body limit.

```mermaid
stateDiagram-v2
  [*] --> SCHEDULED: booking ACCEPTED, createMeetingForBooking
  SCHEDULED --> ACTIVE: first meeting join, markActive
  ACTIVE --> ACTIVE: later joins change nothing
  ACTIVE --> ENDED: not set by any code yet
  ENDED --> [*]
  note right of SCHEDULED
    Joins are also refused while the booking
    is not ACCEPTED, RESCHEDULED or IN_PROGRESS.
  end note
```

`markActive` only flips `SCHEDULED` rows
([meetingRepository.pg.js#L48-L51](../../backend/src/repositories/meetingRepository.pg.js#L48)),
so it's idempotent and can't reopen an `ENDED` room. **Gap:** nothing in the
backend sets `ENDED` yet. A room closes today only because its booking leaves
the joinable set
([JOINABLE_BOOKING_STATUSES, services/meetings.js#L33](../../backend/src/services/meetings.js#L33)).

---

## 4. One room per booking: createMeetingForBooking

When a provider accepts a booking, the bookings route calls
[onBookingAccepted](../../backend/src/routes/bookings.js#L56), which calls
[createMeetingForBooking](../../backend/src/services/meetings.js#L39).

The contract: **idempotent**. Call it once or ten times (a retried accept, an
accept after a reschedule) and you get the same `meetingId`.

How: the database enforces it.

```sql
-- 0050: one room per booking is a database fact
CONSTRAINT uq_meeting_booking UNIQUE (booking_id)

-- meetingRepository.pg.js createForBooking
INSERT INTO meeting (id, booking_id) VALUES ($1, $2) ON CONFLICT (booking_id) DO NOTHING;
SELECT id FROM meeting WHERE booking_id = $2;   -- whichever row won
```

([0050_meetings.js#L47](../../backend/migrations/0050_meetings.js#L47),
[meetingRepository.pg.js#L14-L24](../../backend/src/repositories/meetingRepository.pg.js#L14))

**Why not "SELECT, and INSERT if missing"?** Two concurrent accepts would both
see "missing" and both insert: two rooms, and the two people end up in
different ones. With the UNIQUE constraint, the second INSERT does nothing and
the read-back returns the winner. **Pattern: insert-or-get on a unique key.**
The same trick makes DM conversations race-free (§11).

**Failure isolation again.** If room creation throws, `onBookingAccepted` logs
it and returns `null`
([bookings.js#L61-L66](../../backend/src/routes/bookings.js#L61)). The booking
is already committed as accepted, and a room failure must not turn that into an
error. The `GET /api/meetings?bookingId=` lookup heals it later, because create
is idempotent ([routes/meetings.js#L64-L72](../../backend/src/routes/meetings.js#L64)).

**One membership rule.** [isParticipant](../../backend/src/services/meetings.js#L55)
is used by the REST routes, the socket join and the signaling relay. HTTP and
realtime can't disagree about who is allowed in.

---

## 5. WebRTC in one page

WebRTC lets two browsers send audio and video **directly to each other**. To
start, they must swap two kinds of information, and they need a messenger for
that, because they can't reach each other yet. That messenger is the
**signaling channel**: here, Socket.IO.

| Term | Plain English |
|---|---|
| **SDP offer / answer** | A text blob: "here are the codecs and media tracks I can send and receive". One side offers, the other answers. |
| **ICE candidate** | One possible network address for me: my LAN IP, or my public IP:port as seen by a STUN server. Each side sends several. |
| **STUN** | A public server that tells a browser "this is your address from the outside". Cheap; carries no media. |
| **TURN** | A relay server that carries the media itself when a direct path is impossible. Expensive. **Not used yet** (§8). |
| **Trickle ICE** | Send each candidate as soon as it's found, instead of waiting for all of them. Faster connect. |

### Who offers

An occupant already in the room starts the connection when it sees
`participant-joined`; the newcomer only answers
([useMeetingRoom.ts#L16-L19](../../frontend/src/features/meeting/useMeetingRoom.ts#L16),
[#L686](../../frontend/src/features/meeting/useMeetingRoom.ts#L686)). If both
join at the same instant, both may offer at once ("glare"). The hook resolves
that with the **perfect negotiation pattern**: each pair has exactly one
*polite* peer (the smaller user id,
[#L424](../../frontend/src/features/meeting/useMeetingRoom.ts#L424)). On a
collision the polite side rolls back its own offer and accepts the other's; the
impolite side ignores the incoming offer
([#L604](../../frontend/src/features/meeting/useMeetingRoom.ts#L604)). Both
ends run identical code.

### The full exchange

Alice (provider) is already in the room. Bob (requester) joins.

```mermaid
sequenceDiagram
  autonumber
  participant Bob as Bob browser
  participant API as REST /api/meetings
  participant IO as Socket.IO server
  participant Alice as Alice browser
  Bob->>API: GET /api/meetings/:id/join
  API-->>Bob: iceServers, existingParticipants Alice
  Bob->>IO: connect, handshake.auth.token
  IO->>IO: io.use verifies JWT once
  Bob->>IO: meeting:join meetingId
  IO->>IO: isParticipant, joinable, join rooms m:mid and m:mid:u:bob
  IO-->>Bob: ack ok, existingParticipants
  IO->>Alice: meeting:roster participant-joined Bob
  Note over Alice: Alice is the occupant, so she offers
  Alice->>Alice: new RTCPeerConnection, addTrack, setLocalDescription
  Alice->>IO: meeting:signal offer, target Bob, sdp
  IO->>IO: sender joined? target participant and present? size ok?
  IO->>Bob: meeting:signal offer, fromUserId Alice
  Bob->>Bob: setRemoteDescription, setLocalDescription creates answer
  Bob->>IO: meeting:signal answer, target Alice
  IO->>Alice: meeting:signal answer, fromUserId Bob
  par Trickle ICE, both directions
    Alice->>IO: meeting:signal ice-candidate, target Bob
    IO->>Bob: ice-candidate from Alice
  and
    Bob->>IO: meeting:signal ice-candidate, target Alice
    IO->>Alice: ice-candidate from Bob
  end
  Alice-->>Bob: audio and video flow peer to peer, not through the server
```

Code landmarks in
[useMeetingRoom.ts](../../frontend/src/features/meeting/useMeetingRoom.ts):
`new RTCPeerConnection` at [#L419](../../frontend/src/features/meeting/useMeetingRoom.ts#L419),
`onnegotiationneeded` (offer side) at [#L445](../../frontend/src/features/meeting/useMeetingRoom.ts#L445),
`onicecandidate` (trickle) at [#L464](../../frontend/src/features/meeting/useMeetingRoom.ts#L464),
one ICE restart on `failed` at [#L496](../../frontend/src/features/meeting/useMeetingRoom.ts#L496),
the `meeting:join` emit at [#L736](../../frontend/src/features/meeting/useMeetingRoom.ts#L736).

**Why an adapter.** The hook was ported from `1on1_sb`, which used a STOMP
client. Instead of rewriting the WebRTC code, `createRealtimeSocket()`
([meetingApi.ts#L88](../../frontend/src/lib/meetingApi.ts#L88)) exposes the
same small lifecycle the hook expected (`connect`, `onConnected`, `emit`
returning `false` when down, `disconnect`). Only the transport changed; the
negotiation logic stayed as it was. **Pattern: adapter at the transport
boundary.**

---

## 6. Auth once, at the door

```js
// meetingSocket.js#L127 — runs once per connection attempt
io.use(async (socket, next) => {
  const token = socket.handshake.auth?.token;
  ...
  const payload = await verifyAccessToken(token);   // same verifier as REST
  socket.data.userId = payload.sub;                 // identity for every handler
  ...
});
```

([meetingSocket.js#L127-L145](../../backend/src/realtime/meetingSocket.js#L127))

- **One check, at connect.** No token, no socket. Every handler afterwards reads
  `socket.data.userId`, which came from the verified token. No handler trusts a
  user id sent in a message, and there's no per-message auth to forget.
- **Same verifier as REST** (`verifyAccessToken` from `lib/tokens.js`). One
  definition of "valid token".
- **Token in `handshake.auth`, not the query string.** Query strings land in
  proxy and access logs.
- **Expired and forged look the same** (`unauthorized`), so the error is not an
  oracle.
- **Refresh on reconnect.** The client passes `auth` as a *function*
  ([meetingApi.ts#L97](../../frontend/src/lib/meetingApi.ts#L97)), so every
  reconnect re-reads the current access token. Socket.IO does not retry a
  middleware rejection, so on `unauthorized` the client runs the app's shared
  single-flight token refresh once and reconnects
  ([meetingApi.ts#L111-L122](../../frontend/src/lib/meetingApi.ts#L111)).
- **Trade-off:** a socket that connected with a valid token stays connected
  after that token expires. Access tokens are short-lived, and the next
  reconnect must present a fresh one. Acceptable for a call; revisit if sockets
  ever carry sensitive actions.

---

## 7. Security story: the eavesdropping topic

> **The legacy hole (`1on1_sb`).** The old build used STOMP topics. A
> participant's offers and ICE candidates went to
> `/topic/meeting/{id}/peer/{userId}`. STOMP lets the **client** choose what to
> subscribe to. So any participant could subscribe to *another user's* peer
> topic and read their signaling: SDP (which lists IP addresses and media
> setup) and ICE candidates. The client could possibly send to `/topic`
> directly too.
>
> **The fix: clients never choose what they receive.** Socket.IO has no
> client-side subscribe. Only server code can put a socket in a room
> ([meetingSocket.js#L15-L20](../../backend/src/realtime/meetingSocket.js#L15)):
>
> 1. **Rooms are joined server-side, only after `isParticipant`.** The join
>    handler checks membership, then calls `socket.join("m:<mid>")` and
>    `socket.join("m:<mid>:u:<me>")`
>    ([#L158-L169](../../backend/src/realtime/meetingSocket.js#L158)).
>    There is no way to ask for someone else's private room.
> 2. **Signals go to a room the server picks.** On `meeting:signal`, the server
>    checks that the *sender* joined this meeting on this socket, that the
>    *target* is a participant, and that the target is present. Only then does it
>    emit to `m:<mid>:u:<target>`
>    ([#L207-L236](../../backend/src/realtime/meetingSocket.js#L207)).
> 3. **Forged targets are dropped and logged.** A target outside the meeting
>    fails at [#L225](../../backend/src/realtime/meetingSocket.js#L225); a
>    target not in the room fails at
>    [#L227](../../backend/src/realtime/meetingSocket.js#L227). Each refusal
>    writes one audit line with user, event and reason, never the payload
>    ([refuse, #L85-L88](../../backend/src/realtime/meetingSocket.js#L85)).
> 4. **`fromUserId` is stamped by the server**
>    ([#L229-L230](../../backend/src/realtime/meetingSocket.js#L229)). A client
>    can't pretend a signal came from someone else. Only the three standard
>    candidate fields are forwarded; extra fields are dropped.
>
> **Pinned by a test** that has a stranger and a forged target try it, and
> asserts nothing leaks
> ([realtime.test.js#L104](../../backend/tests/realtime.test.js#L104),
> forged target at [#L132](../../backend/tests/realtime.test.js#L132),
> non-member sender at [#L137](../../backend/tests/realtime.test.js#L137)).

**Pattern: server-side authorisation of the delivery target.** The principle
is the same as the 404 rule in guide 04: never let the client name what it
gets. Here it means the client names a *target user*, and the server decides
whether that target is legal and which room that maps to.

```mermaid
flowchart TD
  In(["meeting:signal arrives"]) --> J{"sender joined this<br/>meeting on this socket?"}
  J -->|no| Drop["drop + log: sender not joined"]
  J -->|yes| T{"type is offer, answer<br/>or ice-candidate?"}
  T -->|no| Drop2["drop + log: bad type"]
  T -->|yes| S{"sdp up to 64 KB,<br/>candidate up to 2 KB?"}
  S -->|no| Drop3["drop + log: bad sdp or candidate"]
  S -->|yes| P{"target is a participant?"}
  P -->|no| Drop4["drop + log: forged target"]
  P -->|yes| Pr{"target present in the room?"}
  Pr -->|no| Drop5["drop + log: target not present"]
  Pr -->|yes| Emit["emit to room m:mid:u:target<br/>with server-stamped fromUserId"]
```

The same "missing equals not yours" rule applies to `meeting:join`: an unknown
meeting and a meeting you're not in both get `not-found`
([#L157-L161](../../backend/src/realtime/meetingSocket.js#L157)).

---

## 8. Limits: size caps, no TURN, one process

### Size caps

| What | Cap | Where | Why |
|---|---|---|---|
| Any single socket message | 128 KB | `maxHttpBufferSize` [#L123](../../backend/src/realtime/meetingSocket.js#L123) | Default is 1 MB. Just above the largest legit payload. |
| SDP | 64 KB | `MAX_SDP` [#L52](../../backend/src/realtime/meetingSocket.js#L52) | A real SDP is a few KB. Stops using the relay to push megabytes. |
| ICE candidate | 2048 chars | `MAX_CANDIDATE` [#L54](../../backend/src/realtime/meetingSocket.js#L54) | One line is about 100-300 bytes. |
| Chat line | 4000 chars | `MAX_CHAT` [#L56](../../backend/src/realtime/meetingSocket.js#L56) + `ck_meeting_message_body` | Socket messages skip `express.json()`'s limit, so cap twice. |

`1on1_sb` had no caps on signaling. Test:
[realtime.test.js#L142](../../backend/tests/realtime.test.js#L142) sends a 70 KB
SDP and checks it is dropped.

### No TURN server yet (NAT limitation)

ICE servers are **STUN only**: `stun:stun.l.google.com:19302` by default,
overridable with the `MEETING_ICE_SERVERS` env var
([routes/meetings.js#L44-L52](../../backend/src/routes/meetings.js#L44)).

STUN works when at least one side can accept an incoming connection on its
public address. It fails behind **symmetric NAT**, common on mobile carriers and
strict corporate networks, because the router picks a different public port for
each destination. Then the only path is a relay, which is TURN.

What the code does about it:

- One automatic `restartIce()` per failure
  ([useMeetingRoom.ts#L494-L502](../../frontend/src/features/meeting/useMeetingRoom.ts#L494)).
  That fixes a changed network (Wi-Fi to mobile). It can't fix NAT, so it never
  loops.
- A room-level notice explains the TURN-less failure once, not per tile
  ([MeetingRoom.tsx#L337-L338](../../frontend/src/features/meeting/MeetingRoom.tsx#L337)).
- The client ignores non-STUN entries from `/join`, with a warning: the response
  has no field for TURN credentials yet
  ([useMeetingRoom.ts#L758-L761](../../frontend/src/features/meeting/useMeetingRoom.ts#L758)).
  **Gotcha:** setting a `turn:` URL in `MEETING_ICE_SERVERS` does nothing today.
  TURN needs credentials in the `/join` response first.

### One process

Presence and rooms live in this Node process's memory
([meetingSocket.js#L28-L30](../../backend/src/realtime/meetingSocket.js#L28)).
That's correct for one box. A second instance would need the Socket.IO Redis
adapter and a shared presence store; otherwise two users on different instances
would never see each other.

---

## 9. Why prod realtime is blocked on TLS

Two facts, both about the production network path, not the code:

1. **Vercel rewrites can't proxy WebSockets.** The site is served by Vercel, and
   `/api/*` reaches the Lightsail box through a Vercel rewrite that only
   forwards ordinary HTTP. A socket must connect to the box directly.
2. **An https page can't open `ws://`.** Connecting directly means the box's own
   address. The box has no TLS, so it can only offer `ws://`. Browsers block
   `ws://` from an https page as mixed content. It needs `wss://`.

**Decided, pending purchase:** a domain plus **Caddy** in front of the API for
automatic TLS certificates. Then set `VITE_REALTIME_URL` to the `wss`-capable
host. Background:
[TLS between Vercel and Lightsail](../decisions/2026-09-09-tls-between-vercel-and-lightsail.md).
The status note in the code says the same
([meetingSocket.js#L32-L33](../../backend/src/realtime/meetingSocket.js#L32),
[meetingApi.ts#L63-L69](../../frontend/src/lib/meetingApi.ts#L63)).

**Consequence:** the meeting room's video can't work in prod until then, because
signaling has no other channel. DMs degrade more gracefully: REST is their
source of truth and they poll (§11).

---

## 10. Config: VITE_REALTIME_URL and the dev proxy

**Client:** [meetingApi.ts#L70](../../frontend/src/lib/meetingApi.ts#L70)

```ts
const REALTIME_URL = import.meta.env.VITE_REALTIME_URL || undefined;
```

- **Set:** the socket connects to that URL, for example a separate TLS host for
  realtime once it exists.
- **Unset:** same origin as the page.

The client uses the **WebSocket transport only**, with no long-polling fallback
([meetingApi.ts#L89-L97](../../frontend/src/lib/meetingApi.ts#L89)). So no
sticky sessions are needed, and no cookie-bearing polling requests are made.

**Dev:** same origin works because Vite proxies `/socket.io` to the backend
([vite.config.js#L162](../../frontend/vite.config.js#L162)):

```js
'/socket.io': { target: 'http://localhost:5000', ws: true }
```

`ws: true` forwards the HTTP `Upgrade` handshake. Without it the upgrade never
reaches Express. The comment in `vite.config.js` says the client would "fall
back to polling", but with `transports: ["websocket"]` there is no fallback, so
the socket would simply fail to connect. Same outcome — broken realtime — but
know which symptom to look for.

**Server:** CORS for the socket uses the same allowlist as REST, with
`credentials: false`, because auth rides in the handshake and not in cookies
([meetingSocket.js#L117-L120](../../backend/src/realtime/meetingSocket.js#L117)).

---

## 11. Direct messaging (in progress)

> **IN PROGRESS.** Another session is building this now. Everything below is
> what the code shows on 2026-12-01. Treat names and line numbers as likely to
> move.

Files: [routes/messages.js](../../backend/src/routes/messages.js),
[messageRepository.js](../../backend/src/repositories/messageRepository.js)
([.pg.js](../../backend/src/repositories/messageRepository.pg.js),
[.memory.js](../../backend/src/repositories/messageRepository.memory.js)),
[0060_direct_messages.js](../../backend/migrations/0060_direct_messages.js),
[realtime/userEvents.js](../../backend/src/realtime/userEvents.js),
[features/messages/](../../frontend/src/features/messages/),
[lib/messagesApi.ts](../../frontend/src/lib/messagesApi.ts).
`1on1_sb` had no DMs (only meeting chat), so this design is new.

### Endpoints — mounted at `/api/conversations` ([server.js#L368](../../backend/src/server.js#L368))

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/conversations/unread-count` | required | `{ unreadCount }` for the nav badge. [#L80](../../backend/src/routes/messages.js#L80) |
| GET | `/api/conversations?cursor&size` | required | Inbox, latest activity first, keyset paged. Empty threads hidden. [#L88](../../backend/src/routes/messages.js#L88) |
| POST | `/api/conversations` | required | `{ userId }` to get-or-create. Idempotent. Messaging yourself is a 400. [#L100](../../backend/src/routes/messages.js#L100) |
| GET | `/api/conversations/:id` | participant | Thread header. [#L117](../../backend/src/routes/messages.js#L117) |
| GET | `/api/conversations/:id/messages?cursor&size` | participant | Thread, newest first, keyset paged. [#L126](../../backend/src/routes/messages.js#L126) |
| POST | `/api/conversations/:id/messages` | participant | `{ text }`, 1-4000 chars. Persist, then push, then notify. 201. [#L137](../../backend/src/routes/messages.js#L137) |
| POST | `/api/conversations/:id/read` | participant | Move my read pointer; clears the bell item. 204. [#L158](../../backend/src/routes/messages.js#L158) |

A missing conversation and someone else's both answer **404 "Conversation not
found"** ([conversationFor, #L68-L75](../../backend/src/routes/messages.js#L68)).

### Design 1: one canonical unordered pair = one conversation

"Alice messages Bob" and "Bob messages Alice" must be the same thread. The pair
is stored in a **canonical order**: the smaller UUID in `user_low_id`, the
larger in `user_high_id`.

- `CHECK (user_low_id < user_high_id)` enforces the order and also forbids a
  conversation with yourself
  ([0060#L55](../../backend/migrations/0060_direct_messages.js#L55)).
- `UNIQUE (user_low_id, user_high_id)` makes one row per pair
  ([0060#L57](../../backend/migrations/0060_direct_messages.js#L57)).
- `getOrCreateConversation` sorts the two ids, then does insert-or-get with
  `ON CONFLICT DO NOTHING` and reads back the winner
  ([messageRepository.pg.js#L17-L30](../../backend/src/repositories/messageRepository.pg.js#L17)).

Same pattern as `createMeetingForBooking`: two people opening the thread at the
same moment still get one conversation. Test:
[messages.test.js#L86](../../backend/tests/messages.test.js#L86).

**Why no participant table:** a 1:1 thread has exactly two members, and they
are already the two columns. Per-person read state is two columns too. Group
chat would bring the participant table back
([0060#L16-L20](../../backend/migrations/0060_direct_messages.js#L16)).

### Design 2: persist, then emit (REST is the source of truth)

```mermaid
sequenceDiagram
  autonumber
  participant A as Alice MessagesPage
  participant R as POST /api/conversations/:id/messages
  participant PG as Postgres
  participant U as userEvents.emitToUser
  participant B as Bob tabs, room user:bob
  participant N as notify()
  A->>R: text
  R->>R: conversationFor, 404 if not a participant
  R->>PG: one statement: INSERT message, bump last_message_at, advance Alice read pointer
  PG-->>R: stored row with id and sentAt
  R->>U: emit dm:message to user:bob
  U-->>B: dm:message, row already readable via REST
  R->>U: emit dm:message to user:alice, her other tabs
  R-)N: void notify NEW_MESSAGE, entity CONVERSATION
  R-->>A: 201 stored message
  Note over B: If the push was lost, Bob's poll<br/>fetches the same row by REST
```

The order in [messages.js#L146-L154](../../backend/src/routes/messages.js#L146)
is deliberate:

1. **Persist.** If the INSERT throws, nothing was pushed or notified.
2. **Push** to the recipient's and the sender's `user:<id>` rooms.
3. **Bell** via `notify()`, not awaited, never throws.

**Why persist first:** if you emitted first and the INSERT then failed, Bob
would see a message that doesn't exist. Reload, and it's gone. Persisting first
means every pushed message is already readable via REST. The socket only says
"something new, here it is". A lost push delays a message; it never loses one
([userEvents.js#L6-L8](../../backend/src/realtime/userEvents.js#L6)).
`emitToUser` never throws
([#L32-L40](../../backend/src/realtime/userEvents.js#L32)), for the same reason
`notify()` never throws: the data is already committed.
**Pattern: the database is the source of truth; the push is a hint.**

`addMessage` uses data-modifying CTEs
([messageRepository.pg.js#L60-L79](../../backend/src/repositories/messageRepository.pg.js#L60))
so the message insert, the inbox order bump and the sender's read pointer move
in **one statement**. They can't disagree.

Test: the recipient is pushed a message that is already readable, and nobody
else gets it
([messages.test.js#L199](../../backend/tests/messages.test.js#L199)).

### Design 3: the `user:{id}` socket room

[registerUserRooms](../../backend/src/realtime/userEvents.js#L21) adds one
listener to the shared Socket.IO server: on connect, every authenticated socket
joins `user:<its own id>`. The id comes from the token verified in `io.use()`
(§6), so a client can't join anyone else's room. All of a user's tabs share the
room, so a message sent in one tab shows up in the others.

Kept in a separate file from `meetingSocket.js` so the meeting file stays about
meetings; `attachRealtime()` calls it once
([meetingSocket.js#L280](../../backend/src/realtime/meetingSocket.js#L280)).

### Design 4: `last_read_at` for unread

Each side has one read pointer: `low_last_read_at` / `high_last_read_at`.
**Unread = messages from the other person newer than my pointer.**

- Opening a thread is one UPDATE that moves my pointer to the newest message's
  own timestamp (not `now()`), with `GREATEST` so a stale call never rewinds it
  ([markRead, messageRepository.pg.js#L155-L165](../../backend/src/repositories/messageRepository.pg.js#L155)).
- Sending a message advances *my* pointer too: replying means you've read it.
- No per-message "seen" flags, so viewing a thread with 500 messages writes one
  row, not 500.
- Reading also clears the thread's `NEW_MESSAGE` bell item via `markEntityRead`
  ([messages.js#L165](../../backend/src/routes/messages.js#L165)), so the next
  message rings again (guide 04, §11).

**Trade-off:** you can't show "seen at" per message. For 1:1 chat a single
"read up to here" mark is enough.

```mermaid
stateDiagram-v2
  [*] --> Polling: page mounts, socket connecting
  Polling --> Live: socket connected, refetch latest once
  Live --> Polling: disconnect or connect_error
  Polling --> Polling: thread every 5 s, inbox every 15 s, only while tab visible
  Live --> Live: dm:message pushed, merged by id
  note right of Polling
    Prod today stays here,
    because realtime is blocked on TLS.
  end note
```

### Design 5: the polling fallback

[useDmSocket](../../frontend/src/features/messages/useDmSocket.ts#L22) returns
`connected`. [MessagesPage.tsx](../../frontend/src/features/messages/MessagesPage.tsx)
polls **exactly when it is false**:

- Thread every 5 s, inbox every 15 s
  ([#L46-L47](../../frontend/src/features/messages/MessagesPage.tsx#L46)),
  skipped while the tab is hidden
  ([#L67](../../frontend/src/features/messages/MessagesPage.tsx#L67)).
- On every (re)connect it refetches once
  ([#L178](../../frontend/src/features/messages/MessagesPage.tsx#L178)), to
  catch anything sent while it was down.
- Pushed and polled messages are merged **by id**
  ([#L55-L58](../../frontend/src/features/messages/MessagesPage.tsx#L55)), so
  the same row arriving twice (push + poll) shows once.
- The nav badge polls every 45 s, like the notification bell
  ([messagesApi.ts#L104-L126](../../frontend/src/lib/messagesApi.ts#L104)).
- The UI says which mode it's in: "Live" or "Checking for new messages every
  few seconds"
  ([#L258](../../frontend/src/features/messages/MessagesPage.tsx#L258)).

`useDmSocket` lives in the feature folder, not `lib/messagesApi.ts`, so the
~45 kB `socket.io-client` stays out of the bundle every signed-in page loads
([useDmSocket.ts#L4-L7](../../frontend/src/features/messages/useDmSocket.ts#L4)).

**Pattern: graceful degradation.** Because REST is the source of truth, the
socket is an optimisation. In prod today, until TLS, DMs work fully at a 5 s
delay.

---

## 12. Tests that pin all of this

| Behaviour | Test |
|---|---|
| Socket refuses missing, garbage and expired tokens at connect | [realtime.test.js#L79](../../backend/tests/realtime.test.js#L79) |
| REST participants/join are participant-only (404 otherwise) | [realtime.test.js#L93](../../backend/tests/realtime.test.js#L93) |
| Join, roster, relay; nothing leaks to non-members or forged targets; oversize SDP dropped | [realtime.test.js#L104](../../backend/tests/realtime.test.js#L104) |
| Chat both ways, persisted, keyset paged | [realtime.test.js#L152](../../backend/tests/realtime.test.js#L152) |
| `createMeetingForBooking` is idempotent | [meetings.service.test.js#L32](../../backend/tests/meetings.service.test.js#L32) |
| Participants are exactly requester and provider | [meetings.service.test.js#L44](../../backend/tests/meetings.service.test.js#L44) |
| DM: canonical pair, one conversation under concurrency | [messages.test.js#L86](../../backend/tests/messages.test.js#L86) |
| DM: non-participant gets 404 everywhere | [messages.test.js#L102](../../backend/tests/messages.test.js#L102) |
| DM: unread counts, read pointer, bell re-arms | [messages.test.js#L145](../../backend/tests/messages.test.js#L145) |
| DM: persist-then-emit, only the recipient is pushed | [messages.test.js#L199](../../backend/tests/messages.test.js#L199) |

Note: `meetings.service.test.js` runs on the memory store only; under
`USER_REPOSITORY=pg` it is skipped and the pg path is covered by
`realtime.test.js` ([meetings.service.test.js#L31](../../backend/tests/meetings.service.test.js#L31)).

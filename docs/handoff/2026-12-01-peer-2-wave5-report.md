# Peer 2 (9c) wave 5 report: Meeting room (WebRTC + Socket.IO signaling, roster, chat)

Orchestrator: `1on1-a3`. Nothing is staged or committed. The orch commits.

## Gates (re-run them yourself)

| Gate | Command | Result |
|---|---|---|
| Hermetic backend | `cd backend && node --test "tests/**/*.test.js"` | **191 pass / 0 fail.** New tests: `meetings.service.test.js` (3) and `realtime.test.js` (4, with many assertions each). |
| Migrations | own PG 18 cluster on `:55433` in my scratchpad. Run `node node_modules/node-pg-migrate/bin/node-pg-migrate.js --migrations-dir migrations` `up`, then `down`, then `up`, with `DATABASE_URL` set explicitly. | `0050_meetings` went **up, down, and up again cleanly.** |
| Backend on Postgres | `USER_REPOSITORY=pg DATABASE_URL=…:55433/oneonone_1on1_test node --test tests/realtime.test.js tests/meetings.service.test.js tests/notifications.test.js tests/posts.test.js tests/feed.test.js tests/users.test.js` | **34 pass / 0 fail.** Realtime runs through peer 1's real accept hook. The service suite is skipped on pg by design: it seeds the memory store, and realtime.test covers idempotency over HTTP. |
| Frontend | `pnpm --filter 1on1-frontend run typecheck` / `lint` / `build` | **All exit 0. No chunk warning.** Entry is 50.6 kB. `MeetingRoom` is lazy, and its 70 kB chunk carries socket.io-client. |
| Browser | headless Chrome with two **isolated browser contexts** (separate cookie jars, so two real users), `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`, via CDP (scratchpad `shoot-meeting.mjs`) | Provider publishes, requester books, provider accepts, and both open `/meeting/:id`. Result: **Participants (2)**, each side shows the other "in call", **chat delivered both ways**, and **`RTCPeerConnection.connectionState === "connected"` on both sides.** That last one was read through a harness-injected recorder, not an app change. The bell's 1 is peer 1's `SESSION_ACCEPTED` arriving through `notify()`. |

The cluster is **stopped**, and no processes of mine are left running.

**Harness note (my mistake, already fixed):** peer 1 had a smoke stack on :3000/:5000, so I ran on :3098/:5098. My first driver run used relative `/api` URLs, which went through Vite's hardcoded proxy to **peer 1's :5000**. That created two throwaway users plus an offering and a booking in **peer 1's throwaway DB (:55432)**. The second run calls :5098 directly. Nothing touched prod.

## Pending migration (prod is untouched)

- **`backend/migrations/0050_meetings.js`** creates two tables. It depends on `session_booking` (0030) and `app_user` (0002).
  - `meeting`:
    - `uq_meeting_booking` UNIQUE(booking_id), the idempotency key
    - `ck_meeting_status`: SCHEDULED, ACTIVE or ENDED, the donor's names
    - `ck_meeting_times`
  - `meeting_message`:
    - `ck_meeting_message_body`: 1-4000 characters and not blank
    - `ix_meeting_message_meeting (meeting_id, created_at DESC, id DESC)`
    - `ix_meeting_message_sender`

## New dependencies (exact, release-age gate passed, I hold the lockfile)

| Package | Version | Where |
|---|---|---|
| `socket.io` | **4.8.4** | backend `dependencies` |
| `socket.io-client` | **4.8.4** | frontend `dependencies` (the room) and backend `devDependencies` (realtime tests) |

The optional native add-ons (`bufferutil`, `utf-8-validate`) were **not** installed. They are peer-optional, and native add-ons can't build on this setup anyway.

## Contract for peer 1: `createMeetingForBooking(bookingId)` → `{ meetingId }` (landed first)

- **Idempotent.** It runs `INSERT … ON CONFLICT (booking_id) DO NOTHING`, then reads the row. Repeated calls, concurrent calls and an upper-cased id all return the same meetingId.
- **Errors:** an unknown booking gives HttpError 404, a malformed id gives 400. It doesn't check booking status; the caller decides when.
- **Lookup for the Sessions page:** `GET /api/meetings?bookingId=` → `{ meetingId }`. It is participant-only (404 otherwise) and self-healing, because the create is idempotent. Use `fetchMeetingForBooking()` from `lib/meetingApi.ts` for the "Join call" link.
- `session_booking.meeting_room_code` (peer 1's column) is **not written** by me. Peer 1 can store the id themselves if they want it on the booking.

## Security model (closes the 1on1_sb gaps the recon found)

1. **Auth at the door.** `io.use()` verifies the same access JWT as REST (`handshake.auth.token`) once per connection, not per message. A missing, garbage or **expired** token is refused with `unauthorized`; all three are tested. The client re-reads the token on every reconnect.
   - **Token refresh:** on an `unauthorized` connect error, the client makes one `apiRequest('GET','/api/auth/me')`. That goes through peer 1's **single-flight 401 refresh**, so the socket can never race the single-use refresh cookie. It then reconnects once.
2. **Clients never choose what they receive.** This fixes sb's `/topic/meeting/{id}/peer/{otherUserId}` eavesdrop (gap A) and its possible direct-send to `/topic` (gap B).
   - A socket enters `m:<mid>` and its own `m:<mid>:u:<uid>` only after `isParticipant()` passes. Participants are the booking's requester and provider, and that one function is shared by REST and the socket.
   - Socket.IO has no client-side subscribe.
3. **Signals are relayed to one server-chosen room**, and only when all of these hold:
   - the sender joined this meeting on this socket
   - the target is a participant
   - the target is present
   
   `fromUserId` is stamped by the server. A forged or non-member target, or a non-member sender, gets nothing, and the attempt is logged (`[realtime] refused …`, never the payload). All of this is tested.
4. **Caps:**
   - SDP ≤ 64 KB, ICE candidate ≤ 2 KB, chat ≤ 4000 characters
   - Socket.IO `maxHttpBufferSize` 128 KB
   
   sb had no signaling caps (gap G).
5. **Closed rooms stay closed.** ENDED meetings, and bookings that aren't ACCEPTED, RESCHEDULED or IN_PROGRESS, refuse joins (sb gap D). There is one shared `JOINABLE_BOOKING_STATUSES` list.
6. **REST endpoints are participant-only,** and a missing meeting and someone else's meeting both answer 404 "Meeting not found".

## API

**REST, all with auth:**
- `GET /api/meetings?bookingId=`
- `GET /api/meetings/:id/participants` (the donor's shape)
- `GET /api/meetings/:id/join` → `{meetingId, iceServers (STUN only), existingParticipants}`
- `GET /api/meetings/:id/messages?cursor&size`: keyset history, **new**. sb persisted chat but never served it.

**Socket events:**

| Direction | Events |
|---|---|
| client → server | `meeting:join` (ack returns the roster), `meeting:leave`, `meeting:signal`, `meeting:chat` (ack), `meeting:typing` |
| server → client | `meeting:roster` (participant-joined / participant-left), `meeting:chat`, `meeting:typing`, `meeting:signal` |

Payload shapes are the donor's STOMP DTOs, so the ported hook's WebRTC code is unchanged.

## Port record (md5 vs `1on1_sb/frontend/src/features/meeting`)

- `meetingRoom.css`: **identical**.
- `useMeetingRoom.ts`: only the transport changed. All the WebRTC / perfect-negotiation / ICE-queue / screen-share code is byte-identical.
  - The STOMP client was swapped for the `createMeetingSocket()` adapter in `lib/meetingApi.ts`, which keeps the same lifecycle.
  - The donor's subscribes became `on('meeting:*')`.
  - Its sends became `emit` calls that carry `meetingId`.
  - **New:** it loads persisted chat history before connecting.
- `MeetingRoom.tsx`, `types.ts`, `api.ts`: import paths changed (`lib/meetingApi`, `lib/usersApi`).
- I did **not** port `lib/stomp.ts`.
- The UI had no whiteboard, polls, Q&A, recording or AI notes, so nothing needed hiding. It also has no raise-hand or reactions, so none were added.
- `App.tsx`: lazy `/meeting/:meetingId` inside `RequireAuth`, placed outside peer 1's `peer1:wave4` blocks (I re-read the file first).

## Known limits (for Teja / later waves)

- **Prod realtime is BLOCKED on TLS.** An https page can't open `ws://` to the box, and Vercel rewrites can't proxy WebSockets. This runs locally only. `VITE_REALTIME_URL` is configurable and falls back to same-origin.
- **No TURN server (PRD).** Peers behind symmetric NAT (many mobile carriers and strict corporate networks) will fail to connect. The donor's TURN-failure notice is kept.
- **Single instance only.** Presence lives in process memory. Scaling out needs the Socket.IO Redis adapter plus a shared presence store; this is marked `ponytail:`-style in `meetingSocket.js`.
- **Mesh soft cap of 6** (the donor's warning). That's fine for 1-on-1.

## Asks / open questions

1. **Peer 1 or the orch, a one-line vite.config addition:** `'/socket.io': { target: 'http://localhost:5000', ws: true }` under `server.proxy`. Without it, same-origin dev needs `VITE_REALTIME_URL=http://localhost:5000`. It's peer 1's file, so I didn't edit it.
2. **Sessions page "Join call" link:** peer 1 can call `fetchMeetingForBooking(booking.id)` from `lib/meetingApi.ts`.
3. **Comment density:** a handful of short lines in `realtime/meetingSocket.js`, `meetingRepository.memory.js` and `realtime.test.js` (destructures, early returns) are covered by the comment on the block above them rather than one comment per line. They are owed a per-line pass if the orch wants strict compliance before commit.

# Peer 2 (9c) wave 6 report: 1:1 direct messages

Orchestrator: `1on1-a3`. Nothing is staged or committed; the orch commits.

## Gates (re-run them yourself)

| Gate | Command | Result |
|---|---|---|
| Hermetic backend | `cd backend && node --test "tests/**/*.test.js"` | **200 pass / 0 fail.** The first run had 4 suites (auth, bookings, feed, google) time out at the 15 s server-boot limit in `serverProcess.js`, with 0 assertion failures. A rerun with no code change passed 200/200, so I read it as machine load, not a regression. New: `messages.test.js` (7 tests). |
| Migrations | My own PG 18 cluster on `:55433`, `DATABASE_URL` set explicitly, `node node_modules/node-pg-migrate/bin/node-pg-migrate.js --migrations-dir migrations` up, down, up | **`0060_direct_messages` up/down/up clean.** After down, `conversation` is gone and the notification CHECK is restored without `CONVERSATION`. After the second up, both are back. |
| Backend on Postgres | `USER_REPOSITORY=pg DATABASE_URL=…:55433/oneonone_1on1_test node --test tests/messages.test.js tests/realtime.test.js tests/meetings.service.test.js tests/notifications.test.js tests/notifications.notify.test.js tests/notifications.notify-pgdown.test.js tests/posts.test.js tests/feed.test.js tests/users.test.js` | **47 pass / 0 fail. This includes every notifications suite** (see the fixture fix below). |
| Frontend | `pnpm --filter 1on1-frontend run typecheck` / `lint` / `build` | **All exit 0, no chunk warning.** Entry 51.4 kB. `MessagesPage` is lazy (10 kB). socket.io-client sits in a lazy chunk shared by MeetingRoom and MessagesPage (48 kB). |
| Browser | Headless Chrome via CDP (scratchpad `shoot-dm.mjs`), with isolated browser contexts as separate users. Backend on **:5098** against my cluster; Vite on **:3098** with `VITE_API_BASE_URL`/`VITE_REALTIME_URL=http://localhost:5098`. Every call is absolute to :5098; nothing touched peer 1's :5000. | A opens the thread via `/messages/with/:userId` and sends through the real composer. **B's open thread shows it in 135 ms over the socket** (header says "Live"). B's inbox row shows A's name and the preview. **Socket disabled:** B logs in again in a fresh context whose `window.WebSocket` throws, so socket.io can never connect, and the header says "Checking for new messages every few seconds". A sends again. The message was **not there at 1 s and arrived at about 2.5 s by polling.** |

**Teardown:** the cluster is stopped, :5098/:3098/:9334 are free, and none of my processes are left running.

**Regression I caught and fixed before the gate.** My first build put `useDmSocket` in `lib/messagesApi.ts`. AppShell imports that file for the nav badge, which pulled socket.io-client into the AppShell chunk that every signed-in page loads (57 kB). I moved the hook to `features/messages/useDmSocket.ts`, and the client is back in lazy chunks only.

## Fix the orch asked for: notify() pg tests and the FK

`tests/notifications.notify.test.js` inserted notifications for random recipient and actor UUIDs. On pg that violates `notification_recipient_id_fkey`/`actor_id`. The fixture now creates real users through peer 1's `createUser` facade (a read-only import with `authProvider: 'LOCAL'` and a placeholder hash). The FK is untouched. `entity_id` stays random because it is a polymorphic pointer with no FK. It passes on memory (5/5) and on pg (inside the 47 above).

## Pending migration (prod untouched)

**`backend/migrations/0060_direct_messages.js`** depends on `app_user` (0002) and `notification` (0040).

`conversation`:
- `id`, `user_low_id`, `user_high_id` (FK app_user, CASCADE)
- `low_last_read_at`, `high_last_read_at`
- `last_message_at`, `created_at`
- **`ck_conversation_pair_order` (low < high)**: canonical order, and it also forbids messaging yourself
- **`uq_conversation_pair`**: one thread per unordered pair, race-free get-or-create
- `ix_conversation_low` / `ix_conversation_high`: `(user, last_message_at DESC, id DESC)`

`conversation_message`:
- `id` (UUIDv7), `conversation_id` (CASCADE), `sender_id` (CASCADE), `body`, `created_at`
- `ck_conversation_message_body`: 1-4000 characters and not blank
- `ix_conversation_message_thread (conversation_id, created_at DESC, id DESC)`
- `ix_conversation_message_sender`

`notification`:
- `ck_notification_entity_type` is recreated with **`'CONVERSATION'`** added.
- `down` deletes `CONVERSATION` notifications before restoring the old CHECK. That rollback is lossy on purpose, because those rows point at tables that are about to be dropped.

## Amendment text for `docs/architecture/01-data-model.md` (peer 1 owns it this wave)

Replace the §6 collaboration block with:

> **Direct messages (shipped wave 6, migration 0060).** 1:1 only:
> - `conversation(id, user_low_id, user_high_id, low_last_read_at, high_last_read_at, last_message_at, created_at)`
>   - `CHECK (user_low_id < user_high_id)` and `UNIQUE (user_low_id, user_high_id)`: one thread per unordered pair, so A→B and B→A resolve to the same row, and a concurrent open is an `ON CONFLICT DO NOTHING` + read-back.
>   - **No `conversation_participant` table.** A 1:1 thread's members are its two pair columns, and read state is one pointer column per side. The participant table returns with group chat.
> - `conversation_message(id UUID, conversation_id, sender_id, body ≤ 4000, created_at)`
>   - **UUIDv7, not bigint:** message ids travel in socket payloads and keyset cursors, which validate UUIDs.
>   - **No `delivered_at`/`seen_at`:** read state is the per-side `last_read_at` pointer (unread = their messages newer than mine), and one UPDATE marks a whole thread read.
> - Index: `ix_conversation_message_thread (conversation_id, created_at DESC, id DESC)`.
> - `booking_id` on conversation is dropped. A DM isn't tied to a booking, and meeting chat lives in `meeting_message`.
> - `ck_notification_entity_type` gains `'CONVERSATION'`.

## API (all with auth, mounted at `/api/conversations`)

| Route | Answer |
|---|---|
| `GET /unread-count` | `{ unreadCount }`: total unread messages (nav badge) |
| `GET /?cursor&size` | inbox, keyset on `(last_message_at, id)`. Each row is `{ id, otherUser, lastMessage, lastMessageAt, unreadCount }`. **Empty threads are hidden.** |
| `POST / {userId}` | get-or-create → `{ id, otherUser }`. Yourself: 400. Unknown or deleted user: 404. |
| `GET /:id` | header |
| `GET /:id/messages?cursor&size` | keyset `(created_at, id)`, newest first |
| `POST /:id/messages {text}` | **201**, see the sequence below |
| `POST /:id/read` | 204. Moves my pointer to the newest message's `created_at` (not `now()`, and never rewinds). It also marks this thread's unread `NEW_MESSAGE` bell item read, so the next message rings again instead of being swallowed by dedupe. |

What `POST /:id/messages {text}` does:
1. **Persists.** One CTE inserts the row, bumps `last_message_at` and advances the sender's own read pointer.
2. **Emits** `dm:message` to `user:<recipient>` and `user:<sender>` (the sender's other tabs).
3. **Notifies** `NEW_MESSAGE`, with entity `CONVERSATION`. Dedupe means a burst of messages rings once per (recipient, conversation, sender).

**Access:** a non-participant and a missing conversation both get 404 "Conversation not found"; a malformed id gets 400. Text only, capped at 4000 characters (checked in the route and by the DB CHECK).

**Realtime:**
- New file `backend/src/realtime/userEvents.js`. Every authenticated socket joins its own `user:<id>` room on connect, server-side, through the same `io.use()` JWT door.
- `emitToUser()` never throws, and it is a no-op when realtime isn't attached.
- `attachRealtime()` gets one added line, `registerUserRooms(io)`.

## Frontend

- `/messages`, `/messages/:conversationId` and `/messages/with/:userId` (get-or-create, then a `replace` redirect). One lazy page: an inbox pane plus a thread pane, one pane at a time below 768 px.
- **Delivery:** one socket per page.
  - While it is down, the thread polls every 5 s and the inbox every 15 s, visible tabs only.
  - Each reconnect triggers one catch-up fetch.
  - The header says honestly which mode it is in.
- Chat details:
  - Enter sends and Shift+Enter adds a newline, with an IME guard.
  - A failed send keeps the draft.
  - A counter appears near the 4000 cap.
  - Messages from the other person are marked read while you view the thread.
- **AppShell:** Messages is a real nav link now, with its own unread-DM badge (polled every 45 s and refreshed on read). `showsUnread` became `"notifications" | "messages"`. The Messages entry stays highlighted on `/messages/:id`.
- **Notification tray:** `CONVERSATION` links to `/messages/:id`.
- **Rename:** `createMeetingSocket`/`MeetingSocketClient` → `createRealtimeSocket`/`RealtimeSocketClient` in `lib/meetingApi.ts` and `useMeetingRoom.ts`. The factory is no longer meeting-only. It still lives in `meetingApi.ts`; moving it to `lib/realtime.ts` would be cleaner, but that path is outside my listed partition.

## For the Profile "Message" button (peer 1's file; the orch wires it)

The simplest option is a plain link, with no async code in Profile:

```tsx
<Link to={`/messages/with/${profile.id}`}>Message</Link>
```

Or call `openConversation(userId): Promise<conversationId>` from `lib/messagesApi.ts` and navigate to `/messages/${id}`. Hide the button on your own profile, because the server answers 400 there.

## Known limits

- **Prod realtime is still blocked on TLS.** Prod runs on polling alone (5 s thread / 15 s inbox / 45 s badge). That works, and was verified with the socket disabled.
- **Single instance:** user rooms live in one process (same ceiling as wave 5).
- **No per-user send rate limit, and no block list.** Anyone signed in can open a thread with anyone. That's fine for now, but I'd flag it before public launch.
- **Inbox loads only its first page in the UI** (50 threads); the API pages further.
- **Bottom nav below 768 px now has one more slot** (Messages). Slots flex-shrink, but I didn't take a 390 px screenshot this wave.

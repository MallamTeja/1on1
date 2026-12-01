# Peer 2 (9c) wave 4 report: Notifications (store, notify(), API, bell, tray)

Orchestrator: `1on1-a3`. Nothing is staged or committed. The orch commits.

## Gates (re-run them yourself)

| Gate | Command | Result |
|---|---|---|
| Hermetic backend | `cd backend && node --test "tests/**/*.test.js"` | **154 pass / 0 fail**. 11 tests are new: 6 notify() unit tests including database-down, and 5 HTTP tests. |
| Migrations | own PG 18 cluster `:55433` (scratchpad); `node node_modules/node-pg-migrate/bin/node-pg-migrate.js --migrations-dir migrations up`, then `down`, then `up`, with `DATABASE_URL` set explicitly | `0040_notifications` went **up, down and up cleanly**. Peer 1's `0030_sessions` also applied on the same DB, so the two numbering blocks coexist. |
| Backend on Postgres | `USER_REPOSITORY=pg DATABASE_URL=…:55433/oneonone_1on1_test node --test tests/notifications.test.js tests/feed.test.js tests/posts.test.js tests/users.test.js tests/search.test.js` | **37 pass / 0 fail**. Dedupe exercises the partial unique index `NULLS NOT DISTINCT`; the keyset uses the µs cursor. |
| Frontend | `pnpm --filter 1on1-frontend run typecheck` / `lint` / `build` | `typecheck` reached **0 errors** once peer 1's offerings files settled, and `lint` exits 0. My files have 0 errors in every run.<br>Last `build` run: failed only on **`pages/Profile.tsx` (peer 1's file this wave, being edited)**: unused `BookingModal`, `formatPrice`, `selectedOffering`.<br>`vite build` alone: **no chunk warning**, entry 49.1 kB, NotificationsPage chunk 7.4 kB. |
| Browser | headless Chrome via CDP (scratchpad `shoot-notif.mjs`), pg backend | A posts. B follows A and likes the post. A signs in: **bell = "Notifications, 2 unread"**, and the rail badge shows 2. Clicking the bell opens /notifications, which lists "Bilal Fan liked your post" (with the post excerpt) and "Bilal Fan started following you". **Mark all read clears the bell.** |

The cluster is **stopped**.

## Pending migrations (prod is untouched)

- `backend/migrations/0040_notifications.js` creates:
  - the `notification` table, with checks `ck_notification_type`, `ck_notification_entity_type` and `ck_notification_not_self`
  - indexes `ix_notification_recipient` and `ix_notification_unread`
  - `uq_notification_unread_dedupe` (partial UNIQUE, `NULLS NOT DISTINCT`, which needs **PG 15+**; the prod box must be ≥15)

  It depends on `app_user` (0002) and has no FK to post or bookings. Order relative to 0030 doesn't matter.

## Doc amendment for you to apply (`docs/architecture/01-data-model.md`, peer 1's file this wave)

> **`notification`** [ADDED 2026-12-01, migration `0040_notifications.js`]
> ```sql
> CREATE TABLE notification (
>     id                UUID PRIMARY KEY,                                         -- UUIDv7 from Node
>     recipient_id      UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
>     actor_id          UUID        REFERENCES app_user(id) ON DELETE SET NULL,   -- history survives actor deletion
>     notification_type VARCHAR(32) NOT NULL,                                     -- 1on1_sb NotificationType names
>     entity_type       VARCHAR(24),                                              -- FK-free polymorphic pointer
>     entity_id         UUID,
>     read_at           TIMESTAMPTZ,                                              -- NULL = unread
>     created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
>     CONSTRAINT ck_notification_type        CHECK (...19 donor types...),
>     CONSTRAINT ck_notification_entity_type CHECK (entity_type IS NULL OR entity_type IN
>         ('USER','POST','COMMENT','BOOKING','PAYMENT','MESSAGE','MEETING','CERTIFICATION','OFFERING','REVIEW','BADGE')),
>     CONSTRAINT ck_notification_not_self    CHECK (actor_id IS NULL OR actor_id <> recipient_id)
> );
> CREATE INDEX ix_notification_recipient ON notification (recipient_id, created_at DESC, id DESC); -- keyset list
> CREATE INDEX ix_notification_unread    ON notification (recipient_id) WHERE read_at IS NULL;      -- the bell
> CREATE UNIQUE INDEX uq_notification_unread_dedupe
>     ON notification (recipient_id, notification_type, entity_type, entity_id, actor_id)
>     NULLS NOT DISTINCT WHERE read_at IS NULL;                                                     -- one unread per event key
> ```
> Changed from `1on1_sb`:
> - **No `payload` JSONB snapshot.** The list JOINs the live actor name and post excerpt instead, so a renamed user shows the current name.
> - **The entity_type CHECK is new.** The donor left the column unchecked.
> - **Dedupe is new.** It is enforced by the index plus `INSERT … ON CONFLICT DO NOTHING`, which is atomic.
> - **Keyset tiebreak on `id`.**

## `notify()` contract (in `backend/src/services/notify.js`; landed first, peer 1 notified)

`notify({ recipientId, type, actorId, entityType, entityId })` returns `Promise<boolean>`, which is true only when a new row was stored.
- **Never throws.** Bad input, the database down (tested against a dead port in its own process) and a throwing realtime publisher all log and resolve false, so `void notify(...)` is safe.
- **Self-notify is a no-op.** There is also a CHECK backstop in the table.
- **Dedupe:** one UNREAD row per (recipient, type, entityType, entityId, actor). A like/unlike/like loop rings once; once the notification is read, a new like rings again.
- **Realtime seam:** `setNotificationPublisher(fn)` is called after each new insert. On the frontend, the seam is inside `useUnreadCount()` in `lib/notificationsApi.ts`.

**Emitted today:**
- `NEW_FOLLOWER` on follow; entity is USER, the follower.
- `NEW_LIKE` on like; entity is the POST.
- `NEW_COMMENT` on comment; entity is the POST. Using the post as the entity means one person's comment burst dedupes into one notification.

**Naming (open for you to decide):** the brief said `POST_LIKED`/`POST_COMMENTED` and also "mirror the sb enum". The sb enum names are `NEW_LIKE`/`NEW_COMMENT`, and the ported page's sentences key on them, so I used those.

## API (`/api/notifications`, all auth, router-level `requireAuth`)

- `GET /?cursor&size` returns `{content, size, hasNext, nextCursor}`.
  - It is keyset on `(created_at, id)` and reuses the feed's cursor validator.
  - Each item has the donor's `NotificationResponse` keys (`id, notificationType, actorId, entityType, entityId, payload{actorName, actorUsername, postExcerpt?}, read, readAt, createdAt`).
- `GET /unread-count` returns `{unreadCount}`.
- `POST /:id/read`:
  - owner only; anyone else's id **404s**, the same answer as a missing id
  - idempotent: the first read time is kept
- `POST /read-all` returns `{marked}`.

## Frontend

- **`lib/notificationsApi.ts`** holds `fetchUnreadCount`, `useUnreadCount(enabled)` and the `NOTIFICATIONS_CHANGED_EVENT` name.
  - `useUnreadCount` polls every **45 s** while the tab is visible and **pauses when it is hidden** (`document.visibilityState`).
  - It refreshes on window focus and on the tray's changed-event, and its failures are silent.
- **`components/AppShell.tsx`:**
  - The bell link is back, with a dot and a spoken count.
  - The nav has live links to **/notifications** (with the badge) and **/sessions**.
  - The rail's "Publish availability" links to **/offerings**.
  - The /sessions and /offerings links are links only; those pages are peer 1's.
- **`App.tsx`:** a lazy `/notifications` route inside `RequireAuth`. I re-read it before editing; no peer 1 block was present at that point.
- **Composer visibility picker** (my wave-3 open item): Public / Followers / Only me, sent as `visibility`. It deliberately does not reset after posting, so a followers-only poster isn't silently switched back to public.

## Port record (md5 vs `1on1_sb/frontend/src/features/notifications`)

- `notifications.css`: **identical**.
- `NotificationsPage.tsx`:
  - The **STOMP push removed** (realtime deferred), along with `NOTIFICATION_QUEUE` and the `pushed` state.
  - "Load more" moved from page numbers to `nextCursor`.
  - The event name now comes from `lib/notificationsApi`, and `shortAge` from `lib/feedApi`.
  - Added an `OFFERING` link that opens `/offerings`.
  - Copy updated to name comments.
- `api.ts`: transport switched to `usersApi`; `fetchNotifications({cursor,size})` returns the keyset envelope.
- `types.ts`: added `OFFERING` to the entity union and the `NotificationPage` type.

## Open questions

1. `POST_LIKED`/`POST_COMMENTED` versus the sb names `NEW_LIKE`/`NEW_COMMENT` (see above). Renaming means one CHECK and one map; I'll do it if you rule that way.
2. **`NULLS NOT DISTINCT` needs PG ≥ 15 in prod.** Please confirm the Lightsail Postgres version before applying 0040. If it is older, I'll switch to a COALESCE expression index.
3. **The tray is not live while open.** New items appear on the next visit. Polling only keeps the bell fresh; the Socket.IO wave closes this through the named seams.

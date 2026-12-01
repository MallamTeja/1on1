# 04 — Feed and notifications

> **Status.**
> - **Feed (posts, likes, comments): live.** Shipped in commit `0d5ea66`
>   (migration `0020_feed`).
> - **Notifications: built, pending deploy.** Migration `0040_notifications`,
>   the `notify()` service, the routes and the bell/tray UI exist in the working
>   tree and pass the test suite. They are due to be committed and deployed
>   later today (2026-12-01). Until then nothing below about notifications is on
>   the live site.
>
> **Repo:** `1on1` only (Node/Express + React/Vite/TS). Where the code says
> "donor" or "sb", it means `1on1_sb` was the *spec* for an endpoint's shape.
> No `1on1_sb` code crossed over.

This guide explains how the timeline is built, why it pages the way it does,
how likes and comments keep their counts honest, how one shared SQL predicate
closed a real security hole, and how a notification travels from "someone
liked your post" to the number on your bell.

---

## Contents

1. [The map](#1-the-map)
2. [Endpoints](#2-endpoints)
3. [The schema](#3-the-schema)
4. [The timeline query](#4-the-timeline-query)
5. [Keyset pagination, worked](#5-keyset-pagination-worked)
6. [Likes and comments: counts kept by triggers](#6-likes-and-comments-counts-kept-by-triggers)
7. [One visibility rule: VISIBLE_TO_VIEWER](#7-one-visibility-rule-visible_to_viewer)
8. [Security story: the visibility IDOR](#8-security-story-the-visibility-idor)
9. [Feed frontend](#9-feed-frontend)
10. [Notifications: the notify() contract](#10-notifications-the-notify-contract)
11. [Dedupe with a partial unique index](#11-dedupe-with-a-partial-unique-index)
12. [The bell: polling, and why not realtime yet](#12-the-bell-polling-and-why-not-realtime-yet)
13. [Tests that pin all of this](#13-tests-that-pin-all-of-this)
14. [Known gaps](#14-known-gaps)

---

## 1. The map

Every backend feature in this repo has the same four layers. Learn the shape
once and you can read any feature:

| Layer | Job | Feed | Notifications |
|---|---|---|---|
| Route | Validate input, check access, shape JSON | [feed.js](../../backend/src/routes/feed.js), [posts.js](../../backend/src/routes/posts.js) | [notifications.js](../../backend/src/routes/notifications.js) |
| Service | Domain rules shared by many routes | — | [notify.js](../../backend/src/services/notify.js) |
| Repository seam | Picks Postgres or the in-memory double | [postRepository.js](../../backend/src/repositories/postRepository.js) | [notificationRepository.js](../../backend/src/repositories/notificationRepository.js) |
| Store | SQL (or a Map in tests) | [postRepository.pg.js](../../backend/src/repositories/postRepository.pg.js), [.memory.js](../../backend/src/repositories/postRepository.memory.js) | [notificationRepository.pg.js](../../backend/src/repositories/notificationRepository.pg.js), [.memory.js](../../backend/src/repositories/notificationRepository.memory.js) |

**Pattern: repository seam (a dependency seam).** The route imports
`postRepository.js`, which uses a top-level `await import()` to load either the
`pg` or the `memory` file
([postRepository.js#L16](../../backend/src/repositories/postRepository.js#L16)).
The routes never know which one they got. Tests run fast on the memory double,
and the same tests run again against real Postgres.

```mermaid
flowchart LR
  subgraph Browser["Browser - React"]
    FeedPage["pages/Feed.tsx"]
    Bell["AppShell bell<br/>useUnreadCount"]
    Tray["NotificationsPage.tsx"]
  end
  subgraph API["Express API"]
    FeedR["routes/feed.js"]
    PostsR["routes/posts.js"]
    UsersR["routes/users.js<br/>follow"]
    BookR["routes/bookings.js"]
    NotifR["routes/notifications.js"]
    Notify["services/notify.js<br/>notify()"]
  end
  subgraph DB["Postgres"]
    PostT[("post / comment / post_like")]
    NotifT[("notification")]
  end
  FeedPage -->|"GET /api/feed"| FeedR
  FeedPage -->|"like, comment, delete"| PostsR
  FeedR --> PostT
  PostsR --> PostT
  PostsR -->|"NEW_LIKE, NEW_COMMENT"| Notify
  UsersR -->|"NEW_FOLLOWER"| Notify
  BookR -->|"SESSION_*"| Notify
  Notify --> NotifT
  Bell -->|"poll every 45 s"| NotifR
  Tray -->|"list, read, read-all"| NotifR
  NotifR --> NotifT
```

---

## 2. Endpoints

All mounted in [server.js#L359-L364](../../backend/src/server.js#L359).
"Optional auth" means a signed-out caller gets public data only.

### Feed and posts

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/feed?cursor&size` | required | Own + followed authors' posts, newest first. Keyset paged. `size` defaults to 20, capped at 50. [feed.js#L74](../../backend/src/routes/feed.js#L74) |
| POST | `/api/posts` | required | Create `TEXT`, `LINK` or `CODE`. `IMAGE` is a 400 until S3 upload exists. 201 + `Location`. [posts.js#L126](../../backend/src/routes/posts.js#L126) |
| GET | `/api/posts/:id` | optional | 404 if missing **or not visible to you**. [posts.js#L141](../../backend/src/routes/posts.js#L141) |
| DELETE | `/api/posts/:id` | required | Soft delete. 404 if not visible, 403 if visible but not yours, 404 on a second delete. [posts.js#L152](../../backend/src/routes/posts.js#L152) |
| POST | `/api/posts/:id/like` | required | 201 new like, 200 already liked. Notifies the author. [posts.js#L170](../../backend/src/routes/posts.js#L170) |
| DELETE | `/api/posts/:id/like` | required | Always 204: "not liked" is the goal state. [posts.js#L189](../../backend/src/routes/posts.js#L189) |
| GET | `/api/posts/:id/comments?page&size` | optional | Oldest first, OFFSET paged (see [§6](#6-likes-and-comments-counts-kept-by-triggers)). [posts.js#L203](../../backend/src/routes/posts.js#L203) |
| POST | `/api/posts/:id/comments` | required | Body up to 5000 chars. Notifies the author. [posts.js#L225](../../backend/src/routes/posts.js#L225) |
| DELETE | `/api/posts/:id/comments/:commentId` | required | Comment author only. Scoped to the post, so a comment id from another post is a 404. [posts.js#L246](../../backend/src/routes/posts.js#L246) |

### Notifications (built, pending deploy)

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/notifications?cursor&size` | required | Your notifications, newest first. Keyset paged, same cursor format as the feed. [notifications.js#L44](../../backend/src/routes/notifications.js#L44) |
| GET | `/api/notifications/unread-count` | required | `{ unreadCount }`. The hottest endpoint: every signed-in page polls it. [notifications.js#L59](../../backend/src/routes/notifications.js#L59) |
| POST | `/api/notifications/read-all` | required | `{ marked }` = how many flipped to read. [notifications.js#L67](../../backend/src/routes/notifications.js#L67) |
| POST | `/api/notifications/:id/read` | required | Idempotent. Someone else's id is a 404, never 403. [notifications.js#L75](../../backend/src/routes/notifications.js#L75) |

No route **writes** a notification. Only `notify()` does, called from other
features (see [§10](#10-notifications-the-notify-contract)).

---

## 3. The schema

Source: [0020_feed.js](../../backend/migrations/0020_feed.js) and
[0040_notifications.js](../../backend/migrations/0040_notifications.js).

```mermaid
erDiagram
  app_user ||--o{ post : "writes"
  app_user ||--o{ comment : "writes"
  app_user ||--o{ post_like : "gives"
  app_user ||--o{ follow : "follows"
  post ||--o{ comment : "has"
  post ||--o{ post_like : "has"
  app_user ||--o{ notification : "receives"
  app_user |o--o{ notification : "acts in"

  post {
    uuid id PK "UUIDv7, keyset tiebreak"
    uuid author_id FK
    varchar post_type "TEXT IMAGE LINK CODE"
    varchar visibility "PUBLIC FOLLOWERS PRIVATE"
    int like_count "trigger-maintained"
    int comment_count "trigger-maintained, live only"
    timestamptz published_at "feed sort key"
    timestamptz deleted_at "soft delete"
  }
  comment {
    uuid id PK
    uuid post_id FK
    uuid author_id FK
    text body
    timestamptz created_at
    timestamptz deleted_at
  }
  post_like {
    uuid post_id PK "composite PK"
    uuid user_id PK "composite PK"
    timestamptz created_at
  }
  follow {
    uuid follower_id FK
    uuid following_id FK
  }
  notification {
    uuid id PK
    uuid recipient_id FK "CASCADE"
    uuid actor_id FK "SET NULL"
    varchar notification_type "sb enum names"
    varchar entity_type "no FK on purpose"
    uuid entity_id
    timestamptz read_at "NULL means unread"
    timestamptz created_at
  }
```

Design choices worth noticing:

- **Soft delete** (`deleted_at`) on posts and comments
  ([0020_feed.js#L73](../../backend/migrations/0020_feed.js#L73)). Likes and
  comments stay referentially intact, and every read filters
  `deleted_at IS NULL`.
- **`VARCHAR + CHECK`, not a Postgres `ENUM`**
  ([0020_feed.js#L77-L78](../../backend/migrations/0020_feed.js#L77)). Adding a
  value later is one `ALTER` of a constraint. Changing a PG enum is harder.
- **`post_like` has a composite primary key**
  ([0020_feed.js#L138](../../backend/migrations/0020_feed.js#L138)). A user
  cannot like a post twice; the database makes that impossible, not the code.
- **`notification.entity_type/entity_id` has no foreign key**
  ([0040_notifications.js#L40-L44](../../backend/migrations/0040_notifications.js#L40)).
  One column pair points at many tables (post, user, booking). A deleted target
  leaves a notification that still renders, instead of blocking the delete.
- **`actor_id ... ON DELETE SET NULL`**: if the person who liked your post
  deletes their account, you keep "someone liked your post".

---

## 4. The timeline query

The feed is *own posts + posts by people I follow, that I'm allowed to see,
newest first*. The code is
[feedPage in postRepository.pg.js#L142](../../backend/src/repositories/postRepository.pg.js#L142):

```sql
-- the shared rule from §7, then the feed's own narrowing
WHERE <VISIBLE_TO_VIEWER>
  AND (p.author_id = $1 OR p.author_id IN (SELECT following_id FROM follow WHERE follower_id = $1))
  AND (p.published_at, p.id) < ($2, $3)        -- only on page 2+
ORDER BY p.published_at DESC, p.id DESC
LIMIT size + 1
```

Three ideas:

1. **Composition, not copy-paste.** The feed's WHERE clause is
   `VISIBLE_TO_VIEWER AND (author is me or followed)`
   ([#L148-L149](../../backend/src/repositories/postRepository.pg.js#L148)).
   The feed can never show a post that the single-post endpoint would refuse,
   because both use the same string.
2. **`LIMIT size + 1` instead of `COUNT(*)`**
   ([#L156](../../backend/src/repositories/postRepository.pg.js#L156)). Ask for
   one extra row. If it comes back, `hasNext = true`; drop it from the page.
   Counting the whole feed would scan every matching post on every request.
3. **The index matches the sort.** `ix_post_author (author_id, published_at DESC, id DESC) WHERE deleted_at IS NULL`
   ([0020_feed.js#L90](../../backend/migrations/0020_feed.js#L90)) lets
   Postgres seek straight to "this author's posts older than the cursor"
   without sorting.

```mermaid
sequenceDiagram
  autonumber
  participant UI as Feed.tsx
  participant R as routes/feed.js
  participant Repo as postRepository.pg.js
  participant PG as Postgres
  UI->>R: GET /api/feed?size=20
  R->>R: decodeCursor and parseSize, 400 on junk
  R->>Repo: feedPage viewerId, cursor null, limit 20
  Repo->>PG: SELECT ... LIMIT 21
  PG-->>Repo: 21 rows
  Repo-->>R: 20 posts, next = ts and id of row 20
  R->>R: encodeCursor to base64url, strip cursorTs
  R-->>UI: content, hasNext true, nextCursor
  UI->>R: GET /api/feed?size=20&cursor=...
  R->>Repo: feedPage with cursor
  Repo->>PG: same query, rows older than the cursor, LIMIT 21
  PG-->>Repo: 9 rows
  Repo-->>R: 9 posts, next null
  R-->>UI: hasNext false, nextCursor null
```

### The cursor

`encodeCursor` turns `{ ts, id }` into `base64url("<published_at>|<uuid>")`
([feed.js#L37](../../backend/src/routes/feed.js#L37)).
`decodeCursor` ([feed.js#L44](../../backend/src/routes/feed.js#L44)) checks
the timestamp against a strict ISO regex and the id against a UUID regex. A
forged cursor can only ever be a 400. It never reaches SQL as a malformed
parameter.

**Opaque cursor, why:** the client treats it as a meaningless string and hands
it back unchanged. The server can change what is inside later without an API
change. Notifications, meeting chat and DMs reuse the same two functions.

**The microsecond trap.** Postgres stores `timestamptz` to the microsecond. A
JS `Date` keeps only milliseconds. If the cursor were built from a JS `Date`,
`12:00:00.123456` would become `12:00:00.123`, and every post at
`.123001`-`.123456` would sit *after* the cursor and be skipped. So the SELECT
renders the cursor in SQL with `to_char(... 'US')`
([postRepository.pg.js#L23](../../backend/src/repositories/postRepository.pg.js#L23)),
keeping all six digits.

---

## 5. Keyset pagination, worked

**Pattern: keyset (seek) pagination.** Instead of "skip N rows", say "give me
rows strictly after this one" in sort order.

Take seven posts, `P1` (oldest) to `P7` (newest), page size 3.

**With OFFSET:**

| Step | What the reader asks | What the table looks like (newest first) | Rows returned |
|---|---|---|---|
| 1 | page 1: `OFFSET 0 LIMIT 3` | P7 P6 P5 P4 P3 P2 P1 | **P7 P6 P5** |
| 2 | — someone publishes `P8` while the reader scrolls — | P8 P7 P6 P5 P4 P3 P2 P1 | |
| 3 | page 2: `OFFSET 3 LIMIT 3` | P8 P7 P6 **P5 P4 P3** P2 P1 | **P5** P4 P3 — P5 shown twice |

Run it the other way. Instead of an insert, the author of `P6` deletes it
between pages. Now page 2 at `OFFSET 3` reads `P7 P5 P4 | P3 P2 P1` and returns
`P3 P2 P1`. **`P4` is never shown.** Inserts cause duplicates; deletes cause
gaps.

**With keyset:**

| Step | What the reader asks | Rows returned |
|---|---|---|
| 1 | page 1, no cursor | P7 P6 P5, cursor = (P5.published_at, P5.id) |
| 2 | `P8` inserted, or `P6` deleted | — |
| 3 | `WHERE (published_at, id) < (P5.ts, P5.id)` | **P4 P3 P2** — always |

The cursor is anchored to a *row*, not a *position*. Rows added above or
removed above don't move it.

Two more wins:

- **Constant cost at any depth.** `OFFSET 1000` makes Postgres read and throw
  away 1000 rows. A keyset seek on `ix_post_author` costs the same on page 1 and
  page 50.
- **The `id` tiebreak makes the order total.** Two posts with the same
  `published_at` would otherwise have no defined order, and a page boundary
  between them could drop or repeat one. `(published_at, id)` is unique. The
  row-value comparison `(a, b) < (x, y)` means exactly "comes after, in DESC
  order".

The test that proves it inserts a post mid-scroll and asserts the three pages
together are exactly the seven originals, once each:
[feed.test.js#L68](../../backend/tests/feed.test.js#L68).

**Trade-off:** keyset can't jump to "page 7" and gives no total count. For an
infinite-scroll feed neither matters. Comments still use OFFSET
([postRepository.pg.js#L236](../../backend/src/repositories/postRepository.pg.js#L236)):
one post's thread is small, read in order, and the ported drawer already speaks
page numbers. Right tool per list, not one rule everywhere.

---

## 6. Likes and comments: counts kept by triggers

The feed shows `likeCount` and `commentCount` on 20 posts per page. Two options:

| Option | Cost | Failure mode |
|---|---|---|
| `COUNT(*)` on every read | Two correlated aggregates per post per render, growing with popularity | Slow, but always right |
| Stored counter, updated by app code | One column read | Drifts whenever a write path forgets to update it (`1on1_sb` did this) |
| **Stored counter, updated by a trigger** | One column read | Correct for every write path: API, cascade delete, hand-run SQL |

**Pattern: denormalised counter maintained in the same transaction.** The
trigger runs inside the statement that inserts or deletes the row, so the count
and the rows can never disagree. The repository never writes a counter
([postRepository.pg.js#L4-L6](../../backend/src/repositories/postRepository.pg.js#L4)).

- `trg_post_like_count` ([0020_feed.js#L149-L167](../../backend/migrations/0020_feed.js#L149)):
  `+1` per inserted like, `-1` per deleted like, floored at 0 with `GREATEST`.
- `trg_comment_count` ([0020_feed.js#L172-L202](../../backend/migrations/0020_feed.js#L172)):
  counts **live** comments. A soft delete (`deleted_at` NULL to set) is `-1`, an
  undelete is `+1`. It fires only on `UPDATE OF deleted_at`, so unrelated edits
  don't run it.

**Idempotent likes for free.** `likePost` runs
`INSERT ... ON CONFLICT DO NOTHING`
([postRepository.pg.js#L169-L177](../../backend/src/repositories/postRepository.pg.js#L169)).
A second like inserts nothing, so the trigger does not fire and the count stays
put. `rowCount` tells the route whether it was new (201) or repeat (200). Only a
new like calls `notify()`.

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Live: INSERT comment, count +1
  Live --> SoftDeleted: deleted_at set, count -1
  SoftDeleted --> Live: deleted_at cleared, count +1
  Live --> [*]: hard delete or cascade, count -1
  SoftDeleted --> [*]: hard delete, no change
```

---

## 7. One visibility rule: VISIBLE_TO_VIEWER

A post has a `visibility`: `PUBLIC`, `FOLLOWERS` or `PRIVATE`. "Can viewer V
see post P?" is answered by exactly one SQL fragment,
[VISIBLE_TO_VIEWER at postRepository.pg.js#L89](../../backend/src/repositories/postRepository.pg.js#L89):

```sql
    p.deleted_at IS NULL
AND a.account_status <> 'DELETED'
AND (   p.author_id = $1::uuid
     OR p.visibility = 'PUBLIC'
     OR (p.visibility = 'FOLLOWERS'
         AND EXISTS (SELECT 1 FROM follow f
                      WHERE f.follower_id = $1::uuid AND f.following_id = p.author_id)))
```

```mermaid
flowchart TD
  Start(["Viewer V asks for post P"]) --> Del{"P deleted, or author DELETED?"}
  Del -->|yes| No["not visible: 404"]
  Del -->|no| Own{"V is the author?"}
  Own -->|yes| Yes["visible"]
  Own -->|no| Pub{"visibility = PUBLIC?"}
  Pub -->|yes| Yes
  Pub -->|no| Fol{"visibility = FOLLOWERS<br/>and V follows the author?"}
  Fol -->|yes| Yes
  Fol -->|no| No
```

**Anonymous viewers fall out naturally.** When signed out, `$1` is `NULL`.
`author_id = NULL` is never true, and the `EXISTS` finds nothing, so only
`PUBLIC` passes. No special branch for "anonymous".

**The only door.** The repository exports `findVisiblePost(id, viewerId)`
([postRepository.pg.js#L118](../../backend/src/repositories/postRepository.pg.js#L118))
and nothing like a bare `findPost`. Every route that touches one post — read,
like, comment list, comment add, comment delete, post delete — loads it through
that function ([posts.js#L13-L16](../../backend/src/routes/posts.js#L13)). You
cannot skip the visibility check on a new path because there is no other way to
load a post.

**Pattern: single source of truth for an authorisation rule.** Put the rule in
one place, and make the safe path the *only* path.

---

## 8. Security story: the visibility IDOR

> **Found in peer review, fixed before merge.**
>
> **The bug.** The first version had two ways to read posts. The feed query
> checked visibility. The single-post loader, `findPost(id)`, checked only
> `deleted_at IS NULL`. So anyone holding a post's id could read, like and
> comment on a `PRIVATE` or `FOLLOWERS` post. That is an **IDOR** (Insecure
> Direct Object Reference): the server trusted "you know the id" as if it meant
> "you may see it".
>
> **Why ids aren't secret.** Post ids are UUIDv7. The first 48 bits are a
> millisecond timestamp. If you know roughly when someone posted, a big part of
> the id is guessable. Ids also leak through shared links, logs and
> notifications. Never treat an id as a password.
>
> **The fix, in two parts.**
> 1. **One shared predicate.** `VISIBLE_TO_VIEWER` is used by the feed *and* by
>    `findVisiblePost`, which replaced `findPost`. The two paths can't drift
>    again. The history is recorded right above the predicate
>    ([postRepository.pg.js#L72-L78](../../backend/src/repositories/postRepository.pg.js#L72)).
> 2. **404, not 403, for a post you can't see — including on delete.**
>    `DELETE /api/posts/:id` checks visibility *first*
>    ([posts.js#L157-L160](../../backend/src/routes/posts.js#L157)), and only
>    then authorship (403, [posts.js#L162](../../backend/src/routes/posts.js#L162)).
>
> **Why 404 and not 403.** A 403 says "this exists, but it isn't yours". If an
> attacker sends `DELETE` for a guessed id and gets 403, they have just learned
> that a private post with that id exists. Repeat it and you have an
> **existence oracle**. Answering 404 — byte-for-byte the same as a missing post
> — tells them nothing. The 403 is only reachable for a post you can already
> see, so it leaks nothing new.
>
> **Pinned by tests.** A non-follower gets 404 on read, like, comment *and*
> delete of a `FOLLOWERS` post
> ([posts.test.js#L115](../../backend/tests/posts.test.js#L115)). A `PRIVATE`
> post is visible to its author only, even to followers
> ([posts.test.js#L141](../../backend/tests/posts.test.js#L141)).
>
> **Same rule elsewhere.** Someone else's notification id is a 404
> ([notifications.js#L82-L83](../../backend/src/routes/notifications.js#L82)),
> and so is a meeting or conversation you're not in (guide 05).

**Lesson for review:** when a resource has an access rule, grep for *every*
function that loads it. The bug was not in the rule; it was a second door that
skipped the rule.

---

## 9. Feed frontend

- **Page:** [pages/Feed.tsx](../../frontend/src/pages/Feed.tsx). Transport and
  types: [lib/feedApi.ts](../../frontend/src/lib/feedApi.ts). Composer, comments
  drawer, create/delete calls: [features/feed/](../../frontend/src/features/feed/)
  ([Composer.tsx](../../frontend/src/features/feed/Composer.tsx),
  [CommentsDrawer.tsx](../../frontend/src/features/feed/CommentsDrawer.tsx),
  [api.ts](../../frontend/src/features/feed/api.ts),
  [types.ts](../../frontend/src/features/feed/types.ts)).
- **"Show older posts" appends the next keyset page**
  ([Feed.tsx#L320-L341](../../frontend/src/pages/Feed.tsx#L320)). Keyset pages
  are disjoint, so the page just concatenates — no merge or dedupe logic.
- **Optimistic like** ([Feed.tsx#L137-L160](../../frontend/src/pages/Feed.tsx#L137)).
  The heart and count flip at once; on failure they flip back. This is safe
  *because* the server is idempotent: a retried like is a 200, not a second
  like.
- **New and deleted posts in this visit** are tracked locally (`created`,
  `removedIds`, [Feed.tsx#L303-L305](../../frontend/src/pages/Feed.tsx#L303))
  instead of refetching the feed.
- **Empty feed is a real answer**, not an error. It gets its own empty state and
  never placeholder posts ([Feed.tsx#L10-L13](../../frontend/src/pages/Feed.tsx#L10)).

---

## 10. Notifications: the notify() contract

[services/notify.js](../../backend/src/services/notify.js) is the **only** way
any feature raises a notification. Callers today:

| Event | Caller | Type |
|---|---|---|
| Someone follows you | [users.js#L321](../../backend/src/routes/users.js#L321) | `NEW_FOLLOWER` |
| New like on your post | [posts.js#L183](../../backend/src/routes/posts.js#L183) | `NEW_LIKE` |
| New comment on your post | [posts.js#L241](../../backend/src/routes/posts.js#L241) | `NEW_COMMENT` |
| Booking state changes | [bookings.js#L119](../../backend/src/routes/bookings.js#L119) | `SESSION_REQUESTED`, `SESSION_ACCEPTED`, `SESSION_CANCELLED`, ... |
| New direct message (in progress) | [messages.js#L153](../../backend/src/routes/messages.js#L153) | `NEW_MESSAGE` |

**Type names are `1on1_sb`'s `NotificationType` enum names, verbatim**
([notify.js#L33-L39](../../backend/src/services/notify.js#L33),
[0040_notifications.js#L54-L59](../../backend/migrations/0040_notifications.js#L54)).
The ported tray's copy keys on those strings, so keeping them avoided a rename
across the UI. The full list is in the CHECK, including types nothing emits
yet, so later features need no migration.

### Rule 1: notify() never throws into the caller

The whole body sits in one `try`
([notify.js#L74](../../backend/src/services/notify.js#L74)); the `catch` logs
and returns `false` ([#L114-L118](../../backend/src/services/notify.js#L114)).
Bad input is a logged no-op too
([#L76-L100](../../backend/src/services/notify.js#L76)).

**Why:** a notification is a *side effect* of the real action. If the
notification table is down, "Alice followed Bob" must still succeed. If
`notify()` could throw, every caller would need its own try/catch, and the one
that forgot would turn a working follow into a 500. Putting the guarantee
inside the function protects every caller, including ones written next month.

Two consequences:

- Callers may `await notify(...)` or fire-and-forget with `void notify(...)`.
  Because it never rejects, `void` can never become an unhandled promise
  rejection (which crashes Node by default).
- Even the future realtime publisher is inside the `try`
  ([#L112](../../backend/src/services/notify.js#L112)). A buggy publisher can't
  break a like. Tested at
  [notifications.notify.test.js#L77](../../backend/tests/notifications.notify.test.js#L77),
  and "database down" at
  [notifications.notify-pgdown.test.js#L20](../../backend/tests/notifications.notify-pgdown.test.js#L20).

**Pattern: failure isolation for side effects.** The trade-off is silence: a
broken notification store shows up in logs, not in a failed request. That is
the right call for a bell; it would be the wrong call for a payment.

### Rule 2: self-notification is a no-op

`actorId === recipientId` returns `false` before touching the store
([notify.js#L102](../../backend/src/services/notify.js#L102)). Liking your own
post must not ring your own bell. The CHECK `ck_notification_not_self`
([0040_notifications.js#L66](../../backend/migrations/0040_notifications.js#L66))
is the database backstop. **Defence in depth:** the code check saves a round
trip; the constraint catches any future path that forgets.

### Rule 3: dedupe is the store's job

So callers can call freely. See §11.

```mermaid
sequenceDiagram
  autonumber
  participant B as Bob's browser
  participant P as routes/posts.js
  participant Repo as postRepository
  participant N as notify()
  participant S as notificationRepository.pg.js
  participant PG as Postgres
  B->>P: POST /api/posts/:id/like
  P->>Repo: findVisiblePost id, Bob
  Repo-->>P: post, author Alice
  P->>Repo: likePost
  Repo->>PG: INSERT post_like ON CONFLICT DO NOTHING
  PG-->>Repo: rowCount 1, trigger bumps like_count
  Repo-->>P: created = true
  P->>N: notify Alice, NEW_LIKE, actor Bob, POST id
  N->>N: validate input, skip if Bob is Alice
  N->>S: insertNotification
  S->>PG: INSERT notification ON CONFLICT DO NOTHING
  alt identical unread row already exists
    PG-->>S: rowCount 0
    S-->>N: false, deduped
  else new
    PG-->>S: rowCount 1
    S-->>N: true
    N->>N: publishNotification, a no-op today
  end
  N-->>P: boolean, never throws
  P-->>B: 201 Created
```

---

## 11. Dedupe with a partial unique index

The problem: Bob likes, unlikes and likes Alice's post. Or Carol posts five
comments in a row. Without dedupe Alice gets five bells for one thing. The
donor (`1on1_sb`) had exactly this bug.

The fix is one index
([0040_notifications.js#L81-L84](../../backend/migrations/0040_notifications.js#L81)):

```sql
CREATE UNIQUE INDEX uq_notification_unread_dedupe
    ON notification (recipient_id, notification_type, entity_type, entity_id, actor_id)
    NULLS NOT DISTINCT
    WHERE read_at IS NULL;
```

Read it piece by piece:

- **UNIQUE on (recipient, type, entity, actor):** at most one row for "Bob
  liked Alice's post P".
- **`WHERE read_at IS NULL` (partial index):** the rule applies to *unread* rows
  only. Once Alice reads it, the row leaves the index, and Bob's *next* like
  rings again. That's the behaviour you want.
- **`NULLS NOT DISTINCT`:** in standard SQL, `NULL = NULL` is not true, so a
  plain UNIQUE index treats every NULL as different. A notification with no
  actor (a future system notice, or an actor whose account was deleted) would
  never collide, and duplicates would pile up. `NULLS NOT DISTINCT` makes two
  NULLs count as equal for uniqueness. **It needs PostgreSQL 15 or later.**
  Production runs PG 19, so this is safe there. Any local or CI database older
  than 15 fails the migration with a syntax error.
- **Atomic.** The insert is `INSERT ... ON CONFLICT DO NOTHING`
  ([notificationRepository.pg.js#L59-L68](../../backend/src/repositories/notificationRepository.pg.js#L59)).
  There's no "SELECT to check, then INSERT", so two concurrent likes can't both
  slip through the gap between the check and the write. **Pattern: let a
  constraint do the check-then-act**, instead of a read-then-write race.

Comments dedupe per **post**, not per comment: the entity is the post
([posts.js#L239-L241](../../backend/src/routes/posts.js#L239)), so a burst from
one person is one unread item.

```mermaid
stateDiagram-v2
  [*] --> Unread: notify() inserts a row
  Unread --> Unread: same event again, ON CONFLICT absorbs it
  Unread --> Read: POST read, read-all, or thread opened
  Read --> [*]
  note right of Read
    The row leaves the partial index.
    The next identical event inserts
    a NEW unread row and rings again.
  end note
```

**Live joins, no snapshot.** The list query joins the *current* actor name and
a 140-character post excerpt at read time
([notificationRepository.pg.js#L18-L30](../../backend/src/repositories/notificationRepository.pg.js#L18)).
The donor froze `actorName` into a JSON payload at insert time; here a renamed
user shows their current name, and nothing user-written is copied into a second
table.

**Ownership is the WHERE clause.** `listNotifications` filters
`recipient_id = $1`, and `markRead` updates only
`WHERE id = $1 AND recipient_id = $2`
([#L102-L113](../../backend/src/repositories/notificationRepository.pg.js#L102)).
Zero rows changed means "not yours or missing" and the route answers 404.
`COALESCE(read_at, now())` keeps the first read time on repeats, so the call is
idempotent.

---

## 12. The bell: polling, and why not realtime yet

The badge number comes from
[useUnreadCount in lib/notificationsApi.ts#L47](../../frontend/src/lib/notificationsApi.ts#L47),
used by the [AppShell](../../frontend/src/components/AppShell.tsx). The tray
page is
[features/notifications/NotificationsPage.tsx](../../frontend/src/features/notifications/NotificationsPage.tsx)
with its calls in
[features/notifications/api.ts](../../frontend/src/features/notifications/api.ts).

How it stays fresh:

| Trigger | What happens | Code |
|---|---|---|
| Tab visible | Fetch now, then every **45 s** | [#L40](../../frontend/src/lib/notificationsApi.ts#L40), [#L65-L75](../../frontend/src/lib/notificationsApi.ts#L65) |
| Tab hidden | Interval cleared; no requests at all | [#L71-L74](../../frontend/src/lib/notificationsApi.ts#L71) |
| Tab visible again | Immediate fetch, interval restarts | `visibilitychange` [#L79](../../frontend/src/lib/notificationsApi.ts#L79) |
| Window focus (alt-tab back) | Immediate fetch | [#L81](../../frontend/src/lib/notificationsApi.ts#L81) |
| Tray marks something read | `notifications:changed` event, immediate fetch | [#L83](../../frontend/src/lib/notificationsApi.ts#L83) |

Why pause when hidden: a background tab polling all day costs requests on the
server and battery on a laptop, for a number nobody is looking at. Failures are
silent: a badge that can't load shows nothing, rather than an error in every
page's chrome.

```mermaid
stateDiagram-v2
  [*] --> SignedOut
  SignedOut --> Polling: signed in and tab visible
  Polling --> Polling: every 45 s, GET unread-count
  Polling --> Paused: tab hidden, clearInterval
  Paused --> Polling: tab visible, fetch now and restart
  Polling --> Polling: focus or notifications changed, fetch now
  Polling --> SignedOut: sign out, effect cleanup
  Paused --> SignedOut: sign out
```

### Why realtime is deferred

Pushing "your count changed" over a WebSocket is the obvious upgrade. Two
infrastructure facts block it in production today:

1. **Vercel rewrites can't proxy WebSockets.** The frontend is on Vercel, and
   `/api/*` reaches the Lightsail box through a Vercel rewrite. That rewrite
   forwards ordinary HTTP only, so a socket can't ride the same path.
2. **An https page can't open `ws://`.** The site is served over https. The box
   speaks plain http, so the only socket URL it offers is `ws://`. Browsers
   block that as mixed content. It needs `wss://`, which needs TLS on the box.

**Decided, pending purchase:** buy a domain and put **Caddy** in front of the
API for automatic TLS. Background:
[TLS between Vercel and Lightsail](../decisions/2026-09-09-tls-between-vercel-and-lightsail.md).

**The seam is already cut**, so the switch is small:

- Backend: `setNotificationPublisher(fn)`
  ([notify.js#L60-L66](../../backend/src/services/notify.js#L60)). `notify()`
  already calls the publisher after every *new* insert. The socket wave
  registers one function; no caller changes.
- Frontend: replace the interval inside `useUnreadCount()` with a subscription.
  Callers keep calling `useUnreadCount(enabled)`
  ([notificationsApi.ts#L12-L15](../../frontend/src/lib/notificationsApi.ts#L12)).

**Pattern: build the seam before the feature.** Polling ships today; the
realtime upgrade later touches two functions, not every caller.

---

## 13. Tests that pin all of this

| Behaviour | Test |
|---|---|
| Feed needs auth; shows own + followed only | [feed.test.js#L48](../../backend/tests/feed.test.js#L48), [#L52](../../backend/tests/feed.test.js#L52) |
| Keyset: no duplicates or gaps with an insert mid-scroll | [feed.test.js#L68](../../backend/tests/feed.test.js#L68) |
| Forged cursor is 400; size clamps to 50 | [feed.test.js#L98](../../backend/tests/feed.test.js#L98) |
| Like is idempotent, count stays right | [posts.test.js#L74](../../backend/tests/posts.test.js#L74) |
| Delete: 403, then 204, then 404 | [posts.test.js#L98](../../backend/tests/posts.test.js#L98) |
| FOLLOWERS post: non-follower gets 404 everywhere | [posts.test.js#L115](../../backend/tests/posts.test.js#L115) |
| PRIVATE post: author only | [posts.test.js#L141](../../backend/tests/posts.test.js#L141) |
| Comments and `commentCount` | [posts.test.js#L159](../../backend/tests/posts.test.js#L159) |
| `notify()` stores, skips self, dedupes, never throws | [notifications.notify.test.js](../../backend/tests/notifications.notify.test.js) |
| `notify()` with the database down | [notifications.notify-pgdown.test.js](../../backend/tests/notifications.notify-pgdown.test.js) |
| Notification routes | [notifications.test.js](../../backend/tests/notifications.test.js) |

---

## 14. Known gaps

- **Notifications are not on prod yet** (see status box).
- **`IMAGE` posts** are refused until S3 presigned upload lands
  ([posts.js#L98](../../backend/src/routes/posts.js#L98)).
- **The feed is reverse-chronological only.** The donor ranked by engagement;
  this does not ([feed.js#L7-L10](../../backend/src/routes/feed.js#L7)).
- **The feed's follow subquery** fans out over every followed author. Fine at
  current scale; a user following thousands of people would want a fan-out-on-
  write timeline table later.
- **No realtime bell** until TLS (§12).

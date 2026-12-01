# 08 — Database and migrations

How the 1on1 PostgreSQL schema is built, why it looks the way it does, and how
to run migrations without hurting production. Everything here is read from the
files in [`backend/migrations/`](../../backend/migrations/) as of 2026-12-01.
The SQL in those files is the source of truth. The design doc
[`docs/architecture/01-data-model.md`](../architecture/01-data-model.md) explains
the intent, and the [mismatches](#8-doc-vs-schema-mismatches) section lists
where the two disagree today.

Contents:

1. [The whole schema in one picture](#1-the-whole-schema-in-one-picture)
2. [Every migration, and its status](#2-every-migration-and-its-status)
3. [The schema, domain by domain](#3-the-schema-domain-by-domain)
4. [Patterns, each with a worked example](#4-patterns-each-with-a-worked-example)
5. [Migration numbering ranges](#5-migration-numbering-ranges)
6. [Running migrations safely](#6-running-migrations-safely)
7. [Rules to follow when you write the next migration](#7-rules-for-the-next-migration)
8. [Doc vs schema mismatches](#8-doc-vs-schema-mismatches)

---

## 1. The whole schema in one picture

23 tables across 9 migration files. Only keys are shown here, so the picture
stays readable. The per-domain diagrams in [section 3](#3-the-schema-domain-by-domain)
show the full columns.

```mermaid
erDiagram
    app_user ||--o{ refresh_token : "logs in with"
    refresh_token |o--o| refresh_token : "replaced_by_id"
    app_user ||--o{ follow : "follower_id"
    app_user ||--o{ follow : "following_id"
    app_user ||--o{ post : "author_id"
    post |o--o{ post : "reposted_post_id"
    post ||--o{ comment : "post_id"
    app_user ||--o{ comment : "author_id"
    comment |o--o{ comment : "parent_comment_id"
    post ||--o{ post_like : "post_id"
    app_user ||--o{ post_like : "user_id"

    cancellation_policy ||--o{ cancellation_policy_rule : "policy_id"
    cancellation_policy ||--o{ session_offering : "cancellation_policy_id"
    app_user ||--o{ session_offering : "provider_id"
    app_user ||--o{ availability_rule : "provider_id"
    session_offering |o--o{ availability_rule : "offering_id"
    app_user ||--o{ availability_exception : "provider_id"
    session_offering ||--o{ session_booking : "offering_id"
    app_user ||--o{ session_booking : "provider_id"
    app_user ||--o{ session_booking : "requester_id"
    cancellation_policy ||--o{ session_booking : "frozen policy"
    session_booking |o--o{ session_booking : "rescheduled_from"
    session_booking ||--o{ booking_preferred_slot : "booking_id"
    session_booking ||--o{ booking_status_history : "booking_id"
    session_booking ||--o{ payment : "booking_id"
    app_user ||--o{ payment : "payer_id"
    app_user ||--o{ payment : "payee_id"
    payment ||--o{ refund : "payment_id"
    session_booking ||--o| booking_cancellation : "booking_id"
    cancellation_policy_rule |o--o{ booking_cancellation : "rule_id"

    app_user ||--o{ notification : "recipient_id"
    app_user |o--o{ notification : "actor_id"

    session_booking ||--o| meeting : "booking_id"
    meeting ||--o{ meeting_message : "meeting_id"
    app_user |o--o{ meeting_message : "sender_id"

    app_user ||--o{ conversation : "user_low_id"
    app_user ||--o{ conversation : "user_high_id"
    conversation ||--o{ conversation_message : "conversation_id"
    app_user ||--o{ conversation_message : "sender_id"

    session_booking ||--o{ review : "booking_id"
    app_user ||--o{ review : "reviewer_id"
    app_user ||--o{ review : "reviewee_id"
```

Read the crow's feet like this: `||--o{` means "one parent, zero or more
children". `|o--o{` means the FK column is nullable, so the child may have no
parent. `notification.entity_id` has no line on purpose. It is a polymorphic
pointer (`entity_type` + `entity_id`) with no FK, because one column cannot
reference eleven different tables.

---

## 2. Every migration, and its status

Prod is the Lightsail box. "Pending deploy" means the file exists in the working
tree and has passed up/down/up on a throwaway cluster, but has not run on prod.

| # | File | Creates | Key constraints, indexes, triggers | Status |
|---|---|---|---|---|
| 0001 | [`0001_extensions.js`](../../backend/migrations/0001_extensions.js) | Extensions `btree_gist`, `pg_trgm`, `unaccent` | No `pgcrypto`: ids are UUIDv7 made in Node ([L63-68](../../backend/migrations/0001_extensions.js#L63)) | **Applied on prod** |
| 0002 | [`0002_identity.js`](../../backend/migrations/0002_identity.js) | `app_user`, `refresh_token` | `uq_app_user_username`, `uq_app_user_email_lower` (expression index on `LOWER(email)`), `ck_app_user_credential` (password or Google, never neither), `ix_app_user_name_trgm` (GIN), partial `ix_app_user_provider`, `uq_refresh_token_hash`, partial `ix_refresh_token_user` / `_family` / `_replaced_by` | **Applied on prod** |
| 0010 | [`0010_follow.js`](../../backend/migrations/0010_follow.js) | `follow` | Composite `pk_follow`, `ck_follow_not_self`, `ix_follow_reverse`, trigger `trg_follow_counts` keeps `app_user.follower_count` / `following_count` | **Applied on prod** |
| 0020 | [`0020_feed.js`](../../backend/migrations/0020_feed.js) | `post`, `comment`, `post_like` | `ck_post_link`, `ck_post_code`, partial `ix_post_author` / `ix_post_feed` (keyset), `pk_post_like`, triggers `trg_post_like_count` and `trg_comment_count` (soft-delete aware) | **Applied on prod** |
| 0030 | [`0030_sessions.js`](../../backend/migrations/0030_sessions.js) | `cancellation_policy`, `cancellation_policy_rule` (+ seeded `STANDARD` policy), `session_offering`, `availability_rule`, `availability_exception`, `session_booking`, `booking_preferred_slot`, `booking_status_history`, `payment`, `refund`, `booking_cancellation`; type `timerange` | 4 GiST `EXCLUDE` constraints (`ex_avail_no_overlap`, `ex_avail_exc_no_overlap`, `ex_booking_provider_no_overlap`, `ex_booking_requester_no_overlap`), partial uniques `uq_booking_live_request`, `uq_pref_slot_chosen`, `uq_payment_live`, `ck_cancel_money` (fee + refund = original), generated column `is_free` | Pending deploy |
| 0040 | [`0040_notifications.js`](../../backend/migrations/0040_notifications.js) | `notification` | `ck_notification_type` (19 donor names), `ck_notification_entity_type`, `ck_notification_not_self`, keyset `ix_notification_recipient`, partial `ix_notification_unread`, partial unique `uq_notification_unread_dedupe ... NULLS NOT DISTINCT` | Pending deploy |
| 0050 | [`0050_meetings.js`](../../backend/migrations/0050_meetings.js) | `meeting`, `meeting_message` | `uq_meeting_booking` (one room per booking, the idempotency key), `ck_meeting_status`, `ck_meeting_times`, `ck_meeting_message_body` (1-4000 chars, not blank) | Pending deploy. **Needs 0030** (FK to `session_booking`) |
| 0060 | [`0060_direct_messages.js`](../../backend/migrations/0060_direct_messages.js) | `conversation`, `conversation_message`; widens `ck_notification_entity_type` with `'CONVERSATION'` | `ck_conversation_pair_order` (`user_low_id < user_high_id`) + `uq_conversation_pair`, keyset inbox indexes `ix_conversation_low` / `_high`, `ix_conversation_message_thread` | Pending deploy. **Needs 0040** (alters `notification`) |
| 0070 | [`0070_reviews.js`](../../backend/migrations/0070_reviews.js) | `review`; functions `review_rating_recompute`, `review_rating_sync` | `uq_review_once`, `ck_review_rating`, `ck_review_body_len`, partial `ix_review_reviewee`, trigger `trg_review_rating` recomputes `app_user.rating_avg` / `rating_count` | Pending deploy (wave 7, newest). **Needs 0030** |

The deploy order is simply filename order: 0030, 0040, 0050, 0060, 0070. That
order satisfies every dependency in the table, which is not luck. See
[section 5](#5-migration-numbering-ranges).

---

## 3. The schema, domain by domain

### 3.1 Identity — 0002

```mermaid
erDiagram
    app_user ||--o{ refresh_token : "user_id, ON DELETE CASCADE"
    refresh_token |o--o| refresh_token : "replaced_by_id, SET NULL"
    app_user {
        uuid id PK "UUIDv7 from Node"
        varchar username UK "uq_app_user_username"
        varchar email UK "uq_app_user_email_lower on LOWER(email)"
        varchar password_hash "NULL for Google-only"
        varchar auth_provider "LOCAL or GOOGLE"
        varchar google_subject UK "Google sub claim"
        varchar full_name "GIN trigram index"
        varchar timezone "IANA name"
        boolean is_provider "partial index"
        varchar account_status "moderation state"
        varchar verification_status "email-proof state"
        numeric rating_avg "kept by trg_review_rating"
        int rating_count "kept by trg_review_rating"
        int follower_count "kept by trg_follow_counts"
        int following_count "kept by trg_follow_counts"
        timestamptz created_at
        timestamptz updated_at
    }
    refresh_token {
        uuid id PK
        uuid user_id FK
        char token_hash UK "SHA-256 hex, never the raw token"
        uuid family_id "one login session"
        timestamptz expires_at
        timestamptz revoked_at "NULL means live"
        uuid replaced_by_id FK "successor in the chain"
        inet ip_address
    }
```

Why it looks like this: rows are revoked, never deleted, on redemption. A
replayed token must still find its row, so the server can see the theft and
revoke the whole `family_id` ([0002 L227-232](../../backend/migrations/0002_identity.js#L227)).

### 3.2 Social graph and feed — 0010, 0020

```mermaid
erDiagram
    app_user ||--o{ follow : "follower_id"
    app_user ||--o{ follow : "following_id"
    app_user ||--o{ post : "author_id"
    post |o--o{ post : "reposted_post_id"
    post ||--o{ comment : "post_id"
    comment |o--o{ comment : "parent_comment_id"
    app_user ||--o{ comment : "author_id"
    post ||--o{ post_like : "post_id"
    app_user ||--o{ post_like : "user_id"
    follow {
        uuid follower_id PK
        uuid following_id PK
        timestamptz created_at
    }
    post {
        uuid id PK
        uuid author_id FK
        varchar post_type "TEXT IMAGE LINK CODE"
        text body
        text link_url "required when LINK"
        varchar code_language "required when CODE"
        uuid reposted_post_id FK
        varchar visibility "PUBLIC FOLLOWERS PRIVATE"
        int like_count "trigger"
        int comment_count "trigger, live comments only"
        timestamptz published_at "keyset cursor"
        timestamptz deleted_at "soft delete"
    }
    comment {
        uuid id PK
        uuid post_id FK
        uuid author_id FK
        uuid parent_comment_id FK
        text body
        timestamptz deleted_at
    }
    post_like {
        uuid post_id PK
        uuid user_id PK
        timestamptz created_at
    }
```

### 3.3 Sessions, bookings and mock money — 0030

```mermaid
erDiagram
    cancellation_policy ||--o{ cancellation_policy_rule : "policy_id"
    cancellation_policy ||--o{ session_offering : "default STANDARD"
    session_offering ||--o{ session_booking : "offering_id, RESTRICT"
    session_offering |o--o{ availability_rule : "offering_id"
    session_booking ||--o{ booking_preferred_slot : "ranked 1-5"
    session_booking ||--o{ booking_status_history : "audit log"
    session_booking ||--o{ payment : "booking_id"
    payment ||--o{ refund : "payment_id"
    session_booking ||--o| booking_cancellation : "PK = booking_id"
    cancellation_policy_rule |o--o{ booking_cancellation : "rule_id"
    cancellation_policy {
        uuid id PK
        varchar code UK "STANDARD seeded"
        numeric no_show_refund_pct
    }
    cancellation_policy_rule {
        bigint id PK "identity, reference data"
        uuid policy_id FK
        varchar cancelled_by "REQUESTER or PROVIDER"
        numeric min_hours_before
        numeric fee_percent
    }
    session_offering {
        uuid id PK
        uuid provider_id FK
        varchar title "unique per provider"
        varchar format "ONE_ON_ONE or GROUP"
        int duration_minutes "5 to 480"
        numeric price_amount
        boolean is_free "GENERATED from price"
        varchar status "DRAFT PUBLISHED PAUSED ARCHIVED"
        uuid cancellation_policy_id FK
    }
    availability_rule {
        uuid id PK
        uuid provider_id FK
        uuid offering_id FK "NULL means all offerings"
        smallint day_of_week "1 to 7"
        time start_time
        time end_time
        varchar timezone
    }
    availability_exception {
        uuid id PK
        uuid provider_id FK
        varchar exception_kind "BLOCKED or EXTRA"
        timestamptz start_at
        timestamptz end_at
    }
    session_booking {
        uuid id PK
        uuid offering_id FK
        uuid provider_id FK
        uuid requester_id FK
        varchar status "8 states"
        timestamptz scheduled_start_at
        timestamptz scheduled_end_at
        numeric price_amount "frozen at request"
        uuid cancellation_policy_id FK "frozen at request"
        uuid rescheduled_from_booking_id FK
    }
    booking_preferred_slot {
        uuid id PK
        uuid booking_id FK
        smallint priority
        boolean chosen "at most one per booking"
    }
    booking_status_history {
        bigint id PK
        uuid booking_id FK
        varchar from_status
        varchar to_status
        varchar actor_role
    }
    payment {
        uuid id PK
        uuid booking_id FK
        uuid payer_id FK
        uuid payee_id FK
        numeric amount
        varchar status
        varchar method "MOCK only"
        varchar idempotency_key UK
        numeric refunded_amount
    }
    refund {
        uuid id PK
        uuid payment_id FK
        numeric amount
        varchar reason
        varchar status "PENDING means a claim"
    }
    booking_cancellation {
        uuid booking_id PK
        numeric original_amount
        numeric fee_amount
        numeric refund_amount "fee plus refund equals original"
        uuid policy_id FK
        bigint rule_id FK
    }
```

`availability_exception` and `availability_rule` also hang off `app_user` by
`provider_id`. Those lines are in the big diagram; they are left out here to
keep this one legible.

### 3.4 Notifications, meetings, direct messages, reviews — 0040 to 0070

```mermaid
erDiagram
    app_user ||--o{ notification : "recipient_id, CASCADE"
    app_user |o--o{ notification : "actor_id, SET NULL"
    session_booking ||--o| meeting : "booking_id, unique"
    meeting ||--o{ meeting_message : "meeting_id"
    app_user ||--o{ conversation : "user_low_id"
    app_user ||--o{ conversation : "user_high_id"
    conversation ||--o{ conversation_message : "conversation_id"
    session_booking ||--o{ review : "booking_id"
    app_user ||--o{ review : "reviewee_id"
    notification {
        uuid id PK
        uuid recipient_id FK
        uuid actor_id FK
        varchar notification_type "19 donor names"
        varchar entity_type "polymorphic, no FK"
        uuid entity_id
        timestamptz read_at "NULL means unread"
    }
    meeting {
        uuid id PK
        uuid booking_id FK "UK, idempotency key"
        varchar status "SCHEDULED ACTIVE ENDED"
        timestamptz started_at
        timestamptz ended_at
    }
    meeting_message {
        uuid id PK
        uuid meeting_id FK
        uuid sender_id FK
        text body "1 to 4000 chars"
    }
    conversation {
        uuid id PK
        uuid user_low_id FK "always the smaller id"
        uuid user_high_id FK
        timestamptz low_last_read_at
        timestamptz high_last_read_at
        timestamptz last_message_at "inbox order"
    }
    conversation_message {
        uuid id PK
        uuid conversation_id FK
        uuid sender_id FK
        text body
    }
    review {
        uuid id PK
        uuid booking_id FK
        uuid reviewer_id FK
        uuid reviewee_id FK
        smallint rating "1 to 5"
        boolean is_public
    }
```

---

## 4. Patterns, each with a worked example

### 4.1 One `pgm.sql()` literal per migration file

**Pattern: schema-as-reviewable-text.** Every file calls `pgm.sql()` once with
plain SQL, instead of node-pg-migrate's JS builder (`pgm.createTable(...)`).
See [0001 L37-41](../../backend/migrations/0001_extensions.js#L37).

**Why it beats the builder:** the data-model doc is written in SQL. With raw
SQL in the migration, reviewing "does the schema match the doc?" is a
line-by-line diff. With the builder it becomes a translation exercise, and a
mistyped helper option silently changes the DDL.

**The trap it creates:** the SQL lives inside a JS template literal, so one
stray backtick in a SQL comment ends the string and the file stops parsing.
That is why [0002 L256-259](../../backend/migrations/0002_identity.js#L256)
avoids backticks in comments, and why 0001 escapes them as `` \` ``.

### 4.2 Named constraints mapped to HTTP status codes

**Pattern: the constraint name is an API.** Every constraint is named
(`uq_...`, `ck_...`, `ex_...`, `pk_...`), never left to Postgres's auto-name.
Application code then branches on `err.constraint`.

Worked example, signup with an email that already exists:

1. The INSERT hits `uq_app_user_email_lower` ([0002 L172](../../backend/migrations/0002_identity.js#L172)).
2. Postgres raises SQLSTATE `23505` with `err.constraint = 'uq_app_user_email_lower'`.
3. [`translatePgError`](../../backend/src/db/pgErrors.js#L37) maps that exact name to
   **409 "An account already uses this email."**
4. A clash on `uq_app_user_username` instead returns `null` ([L47](../../backend/src/db/pgErrors.js#L47)),
   so the repository retries with a numeric suffix
   ([userRepository.pg.js L338](../../backend/src/repositories/userRepository.pg.js#L338)).

The generic mapping in [`pgErrors.js`](../../backend/src/db/pgErrors.js):

| SQLSTATE | Meaning | HTTP |
|---|---|---|
| `23505` | unique violation | 409 (except the username retry) |
| `23P01` | exclusion violation (overlapping booking) | 409 |
| `23514` | CHECK violation | 400 |
| `22001` | string longer than `VARCHAR(n)` | 400 |
| anything else | unknown | falls through to a generic 500 |

Feature routes add friendlier messages per name. For example,
[`mapDbError` in offerings.js L131-149](../../backend/src/routes/offerings.js#L131)
turns `ex_booking_provider_no_overlap` into "The provider already has a session
at that time." The memory repositories throw pg-shaped errors with the same
names ([bookingRepository.memory.js L50-52](../../backend/src/repositories/bookingRepository.memory.js#L50)),
so the route code is identical in both modes.

**Why:** the database is the only place that sees every concurrent write. A
"check first, then insert" in Node has a race window; the constraint does not.
Naming it lets the API turn the database's "no" into a precise HTTP answer.

### 4.3 Triggers for counters vs COUNT on read

**Pattern: denormalised counter kept by a trigger in the same transaction.**

Worked example, [0010 L68-92](../../backend/migrations/0010_follow.js#L68):
`trg_follow_counts` fires `AFTER INSERT OR DELETE ON follow FOR EACH ROW`. On
insert it bumps `follower_count` on the followed user and `following_count` on
the follower. On delete it decrements with a `GREATEST(..., 0)` floor, so a bug
can never push a count below zero.

**Why a trigger and not an app-level `UPDATE`:** it also fires on cascade
deletes (deleting a user removes their follow rows) and on hand-run SQL. An
`UPDATE ... SET n = n + 1` in a separate transaction drifts.

**Why a counter and not `COUNT(*)` on read:** a 20-post feed page would run two
correlated aggregates per post on every render. Reads are hot, writes are cold.

Three variants in this schema:

| Trigger | Style | Detail |
|---|---|---|
| `trg_post_like_count` ([0020 L149-167](../../backend/migrations/0020_feed.js#L149)) | increment/decrement | plain +1 / -1 |
| `trg_comment_count` ([0020 L172-202](../../backend/migrations/0020_feed.js#L172)) | increment/decrement | also fires on `UPDATE OF deleted_at`, so a soft delete decrements and an undelete increments |
| `trg_review_rating` ([0070 L72-106](../../backend/migrations/0070_reviews.js#L72)) | **recompute** | recalculates `avg` and `count` over the user's public reviews. A running average drifts with rounding and cannot heal; a recompute is exact and costs one indexed scan |

**Trade-off:** triggers are invisible from the Node code. The mitigation is a
header comment in the repository, as in
[postRepository.pg.js L4-5](../../backend/src/repositories/postRepository.pg.js#L4).

Not every count is denormalised. The comment total in a single thread is
counted on read ([postRepository.pg.js L244](../../backend/src/repositories/postRepository.pg.js#L244)),
because it is read rarely and for one post at a time.

### 4.4 Partial unique indexes

**Pattern: "unique among the live rows only".** A plain UNIQUE applies to every
row. A partial unique index adds a `WHERE`, so history rows stop counting.

| Index | Rule it enforces |
|---|---|
| `uq_booking_live_request` ([0030 L286-288](../../backend/migrations/0030_sessions.js#L286)) | One live request per (offering, requester, start time). A cancelled one does not block a new request. |
| `uq_payment_live` ([0030 L399-400](../../backend/migrations/0030_sessions.js#L399)) | Many `FAILED` attempts per booking are fine; only one live payment. |
| `uq_pref_slot_chosen` ([0030 L345](../../backend/migrations/0030_sessions.js#L345)) | At most one chosen slot per booking. |
| `uq_notification_unread_dedupe` ([0040 L81-84](../../backend/migrations/0040_notifications.js#L81)) | One unread notification per event key. `NULLS NOT DISTINCT` (PG 15+) makes two NULL `actor_id`s collide, which a normal unique index would allow. |

Worked example, notification dedupe: someone likes your post twice in a minute.
[notificationRepository.pg.js L60-63](../../backend/src/repositories/notificationRepository.pg.js#L60)
runs `INSERT ... ON CONFLICT DO NOTHING`. The second insert hits the index and
is absorbed. There is no read-then-write, so there is no race. When you read
the notification (`read_at` is set), the row leaves the index, and the next
like creates a fresh one.

The same family includes plain partial (non-unique) indexes like
`ix_app_user_provider ... WHERE is_provider` ([0002 L187](../../backend/migrations/0002_identity.js#L187)):
the index holds only providers, so it is far smaller.

### 4.5 `pg_trgm` GIN for search

`CREATE INDEX ix_app_user_name_trgm ON app_user USING gin (full_name gin_trgm_ops)`
([0002 L177](../../backend/migrations/0002_identity.js#L177)).

**Why:** people search is `full_name ILIKE '%teja%'`. A B-tree index walks a
sorted prefix, and a leading `%` leaves no prefix, so a B-tree cannot help.
A trigram index splits each name into 3-letter pieces (`tej`, `eja`) and
finds rows that contain all pieces of the search term. `GET /api/users/search`
(commit `0d5ea66`) uses this index, escapes `LIKE` metacharacters, and requires
auth so anonymous callers cannot enumerate users.

### 4.6 `btree_gist` + range exclusion constraints

**Pattern: make an invalid state unrepresentable.** A double booking is not
"checked for"; it cannot be written.

[0030 L294-299](../../backend/migrations/0030_sessions.js#L294):

```sql
ALTER TABLE session_booking
    ADD CONSTRAINT ex_booking_provider_no_overlap
    EXCLUDE USING gist (
        provider_id WITH =,
        tstzrange(scheduled_start_at, scheduled_end_at, '[)') WITH &&
    ) WHERE (status IN ('ACCEPTED','RESCHEDULED','IN_PROGRESS'));
```

Read it as: "no two rows may have the same `provider_id` AND overlapping
(`&&`) time ranges, among live bookings". `'[)'` means the end is exclusive, so
a 10:00-11:00 session and an 11:00-12:00 session do not overlap.

Worked example, the double-accept race: two requests for the same 10:00 slot
are accepted at the same instant. The 1on1_sb Java service checked "is the slot
free?" and then inserted; under READ COMMITTED both checks pass. Here the
second commit fails with `23P01`, the whole transaction rolls back, and the API
answers 409. Peer 1's wave-4 gate ran this race in parallel against real
Postgres and it held.

**Why `btree_gist` is needed:** GiST indexes understand ranges, but core GiST
cannot do plain equality on a `uuid`. `btree_gist` adds that, so `provider_id
WITH =` works. Without it every `EXCLUDE` here fails at `CREATE` time.

The same idea appears three more times: `ex_booking_requester_no_overlap`,
`ex_avail_exc_no_overlap` on `tstzrange`, and `ex_avail_no_overlap`
([L186-194](../../backend/migrations/0030_sessions.js#L186)) on weekly
wall-clock windows. Postgres has no built-in time-of-day range, so 0030 creates
one: `CREATE TYPE timerange AS RANGE (subtype = time)` ([L157](../../backend/migrations/0030_sessions.js#L157)).

### 4.7 The three extensions — 0001

| Extension | Used by | Why it is in its own migration |
|---|---|---|
| `btree_gist` | every `EXCLUDE` in 0030 | hard prerequisite, not an optimisation |
| `pg_trgm` | `ix_app_user_name_trgm` | substring search |
| `unaccent` | nothing yet | "Ramírez" matches "Ramirez" later; installed now while a privileged moment exists |

All three are *trusted* extensions (PG 13+), so the database owner can install
them without superuser rights. They live in their own file because an extension
is database-wide: if `btree_gist` were created inside 0030, rolling 0030 back
would drop it from under anything else that uses it.

### 4.8 Up/down reversibility

**Pattern: every `up` has a `down` that undoes exactly what `up` made, in
reverse order.** Every wave gate ran **up, down, up** on a fresh throwaway
database. That cycle proves the `down` works and that `up` is repeatable.

Worked examples:

- **Reverse dependency order.** [0002 L316-317](../../backend/migrations/0002_identity.js#L316)
  drops `refresh_token` before `app_user`, because the FK would block the
  reverse.
- **No `CASCADE`, on purpose.** [0001 L79-86](../../backend/migrations/0001_extensions.js#L79):
  if something still depends on `btree_gist`, the rollback fails loudly. A
  `CASCADE` would silently drop the exclusion constraints and report success.
  A rollback that lies is worse than one that fails.
- **Undo data, not just DDL.** [0060 L102](../../backend/migrations/0060_direct_messages.js#L102)
  deletes `entity_type = 'CONVERSATION'` notifications before restoring the
  narrower CHECK; otherwise the `ADD CONSTRAINT` would fail on existing rows.
  [0070 L119](../../backend/migrations/0070_reviews.js#L119) resets
  `rating_avg` / `rating_count` that its trigger had written.

Also: node-pg-migrate wraps each file in a transaction, and Postgres DDL is
transactional, so a failure halfway rolls the whole file back. The cost is that
`CREATE INDEX CONCURRENTLY` is illegal in these files. The first index on a
populated prod table must go in a file with
`export const config = { transaction: false };` ([0002 L21-29](../../backend/migrations/0002_identity.js#L21)).

---

## 5. Migration numbering ranges

Filenames are zero-padded numbers, not node-pg-migrate's default timestamps.
Each feature wave gets a block of ten, and the block is written into the
ownership table in [`docs/handoff/2026-12-01-peer-rules.md`](../handoff/2026-12-01-peer-rules.md):

| Block | Owner | Feature |
|---|---|---|
| 0001-0009 | peer 1 | extensions, identity |
| 0010-0019 | peer 2 | follow, search |
| 0020-0029 | peer 2 | feed |
| 0030-0039 | peer 1 | sessions, bookings, money |
| 0040-0049 | peer 2 | notifications |
| 0050-0059 | peer 2 | meeting room |
| 0060-0069 | peer 2 | direct messages |
| 0070-0079 | peer 1 | reviews |

**Why blocks:** two peers wrote migrations at the same time. With a plain
sequence, both would pick "the next number" and collide on `0030_...`. With
blocks, a peer can only mint names inside its own range, so a collision is
impossible by construction. This is **write-ownership partitioning** applied to
a namespace instead of to files. Blocks also keep the readable order that
timestamps lose: `0030_sessions` tells you more than `1764612345_sessions`.

**The cost:** files run in number order, not in the order they were written.
So a lower block must never depend on a higher one. Today that holds:

```mermaid
flowchart LR
    m0001["0001 extensions"] --> m0002["0002 identity"]
    m0002 --> m0010["0010 follow"]
    m0002 --> m0020["0020 feed"]
    m0001 -- "btree_gist" --> m0030["0030 sessions"]
    m0002 --> m0030
    m0002 --> m0040["0040 notifications"]
    m0030 -- "FK session_booking" --> m0050["0050 meetings"]
    m0040 -- "ALTER notification CHECK" --> m0060["0060 direct messages"]
    m0030 -- "FK session_booking" --> m0070["0070 reviews"]
```

Every arrow points from a smaller number to a larger one, so filename order
guarantees 0030 runs before 0050 and 0070, and 0040 before 0060. If a future
0045 needed a 0050 table, it would have to be renumbered above 0050.

One more rule: **never edit an applied migration; add a new one.** 0030 was
edited in place after a local apply (to drop `meeting_room_code`). That was
safe only because it had never run anywhere but a throwaway database.

---

## 6. Running migrations safely

### 6.1 The scripts

All in [`backend/package.json` L11-16](../../backend/package.json#L11). Each one
starts Node with `--env-file-if-exists=../.env`, which loads the **repo-root**
`.env`.

| Script | Database | Guarded? |
|---|---|---|
| `migrate:up` / `migrate:down` | `DATABASE_URL` | No. This is the prod path; it runs on the box with the box's env. |
| `migrate:test` / `migrate:test:down` | `TEST_DATABASE_URL` | **Yes**, by `guard-test-db.mjs` |
| `test:pg` | `TEST_DATABASE_URL`, and the spawned server inherits `DATABASE_URL` | **Yes** |

### 6.2 The guard

[`backend/scripts/guard-test-db.mjs`](../../backend/scripts/guard-test-db.mjs)
runs before the test commands, joined by `&&`, so its non-zero exit stops the
chain before any query. This is **a check that can stop the step after it**.

It checks both `TEST_DATABASE_URL` and `DATABASE_URL` ([L28](../../backend/scripts/guard-test-db.mjs#L28)) and refuses when:

- the host is not `localhost`, `127.0.0.1` or `::1` ([L16](../../backend/scripts/guard-test-db.mjs#L16), [L43](../../backend/scripts/guard-test-db.mjs#L43));
- the port is **5432** (the local Postgres service, which holds 1on1_sb's dev
  database) or **15432** (the SSH tunnel to the Lightsail box: it looks like
  localhost, but it is production underneath) ([L20](../../backend/scripts/guard-test-db.mjs#L20), [L44](../../backend/scripts/guard-test-db.mjs#L44));
- a URL with no port counts as 5432, libpq's default ([L41](../../backend/scripts/guard-test-db.mjs#L41)).

The error message prints host and port only, never the password. The escape
hatch is `ALLOW_NONLOCAL_TEST_DB=1`. Use it only when you really mean it.

### 6.3 The root `.env` trap

On 2026-12-01 the repo-root `.env` pointed `TEST_DATABASE_URL` at
`127.0.0.1:5432`. It was meant to be the SSH tunnel to Lightsail. But 5432 is
the local Postgres service port, so the tunnel never bound there, and the suite
hit the wrong server: **40 false failures**. The worse outcome was one step
away: a tunnel that *did* bind would have let the test suite write rows into
the production box.

The fix has three parts: the guard above, tunnel URLs moved to 15432, and this
habit:

**Always pass both URLs explicitly when you test against a throwaway cluster.**
Node's `--env-file` never overrides a variable already set in the process
environment, so explicit values beat whatever the root `.env` says.

```bash
# Git Bash. A throwaway cluster on a non-default port, e.g. one you initdb'd into a scratch folder.
cd backend
DATABASE_URL=postgresql://postgres@localhost:55432/oneonone_1on1_test \
TEST_DATABASE_URL=postgresql://postgres@localhost:55432/oneonone_1on1_test \
pnpm run migrate:test

DATABASE_URL=postgresql://postgres@localhost:55432/oneonone_1on1_test \
TEST_DATABASE_URL=postgresql://postgres@localhost:55432/oneonone_1on1_test \
USER_REPOSITORY=pg pnpm run test:pg
```

```powershell
# PowerShell equivalent: set, run, and the values die with the shell.
$env:DATABASE_URL = 'postgresql://postgres@localhost:55432/oneonone_1on1_test'
$env:TEST_DATABASE_URL = $env:DATABASE_URL
pnpm --filter 1on1-backend run migrate:test
```

Habits that came out of the day:

- **One cluster per developer, on its own port.** Peer 1 used 55432, peer 2
  used 55433. A shared throwaway DB gets stopped or polluted by the other
  person (both happened; see [09 lessons](09-changelog-2026-12-01.md#lessons)).
- **Run the full cycle** on a fresh database before reporting: up, down, up.
- **Before running on prod:** take a Lightsail snapshot, check the
  `pgmigrations` table to see what already ran, then run `migrate:up` on the
  box with its own env.

---

## 7. Rules for the next migration

1. Take the next free number **inside your own block**. Need a new block? Ask
   the orchestrator to add it to the rules file.
2. One `pgm.sql()` literal. No backticks inside SQL comments.
3. Name every constraint and index. If code will branch on it, map it in
   `pgErrors.js` or the route's message table.
4. Index every FK column. Postgres does not do it for you, and an unindexed FK
   makes a parent `DELETE` scan the child table while holding locks.
5. Write the `down` in reverse order, without `CASCADE`, and undo any data the
   `up` wrote.
6. Depend only on lower-numbered files.
7. Amend `docs/architecture/01-data-model.md` in the same parcel.
8. Never edit a migration that has run anywhere shared.

---

## 8. Doc vs schema mismatches

Found by reading every migration against
[`01-data-model.md`](../architecture/01-data-model.md). Listed, not fixed. The
migration files are the source of truth.

| # | Where | Doc says | Schema has |
|---|---|---|---|
| 1 | §6 direct messages | `conversation` (with `booking_id`) + `conversation_participant` + `message` (`BIGINT` id, `delivered_at`, `seen_at`) | 0060: `conversation` keyed on an ordered pair (`user_low_id`, `user_high_id`, per-side `last_read_at`), `conversation_message` with UUIDv7 ids, no participant table. The amendment text exists only in the peer-2 wave-6 report. |
| 2 | Whole doc | No DDL for `meeting` or `meeting_message` | 0050 creates both. The doc only mentions `meeting` in passing in §14.2. |
| 3 | §15 notification | `ck_notification_entity_type` without `'CONVERSATION'` | 0060 adds `'CONVERSATION'`. |
| 4 | §8 refund | `ck_refund_reason` SQL block without `PROVIDER_REJECTED` | 0030 includes it. §14.2 notes the change in prose, but the SQL block was not updated. |
| 5 | §8 review, §9 | No `ck_review_body_len`, no `ix_review_reviewer`, no `trg_review_rating` or its two functions | 0070 has all of them. 0070's header says the doc is "amended in §16", but the doc ends at §15. |
| 6 | §11 migration notes | Lists only 0001 and 0002; says the schema "has a single writer", so collision-proofing is not needed | Nine files from two parallel writers, using per-wave number blocks. The same stale claim is in the [0001 header, L14-20](../../backend/migrations/0001_extensions.js#L14). |
| 7 | Code comment, not the doc | [0070 header](../../backend/migrations/0070_reviews.js) says likes use compute-on-read and "had no counter column" | 0020 has `post.like_count` kept by `trg_post_like_count`, and `postRepository.pg.js` reads it. |

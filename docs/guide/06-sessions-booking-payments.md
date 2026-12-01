# 06 — Sessions, booking and (mock) payments

> **Status: built, pending deploy.** Migrations `0030_sessions` and later
> (`0040`–`0070`) are **not yet on prod**. Everything below runs locally and in
> the test suite (memory store and Postgres), not on the live site.
>
> **Repo:** `1on1` only (Node/Express + React/Vite/TS). Nothing here describes
> `1on1_sb`, except where the code says "donor" — that means 1on1_sb was the
> *spec* the endpoint shapes were copied from, never code that crossed over.

This guide walks the whole session loop with real numbers from the code:
a provider publishes an offering and weekly availability, a requester books a
slot, the provider accepts, a meeting room appears, and money moves (in
simulation) when someone cancels or no-shows.

Product intent lives in [PRD §10–15](../01-product-requirements.md#10-sessions).
The schema reasoning lives in [data model §7–§10](../architecture/01-data-model.md).
This file explains how the code realises both, and why it is shaped that way.

---

## Contents

1. [The map: who decides what](#1-the-map-who-decides-what)
2. [The happy path end to end](#2-the-happy-path-end-to-end)
3. [The booking state machine](#3-the-booking-state-machine)
4. [The schema](#4-the-schema)
5. [Slot generation and time zones](#5-slot-generation-and-time-zones)
6. [The double-accept race](#6-the-double-accept-race)
7. [Money: the mock payment seam](#7-money-the-mock-payment-seam)
8. [Cancellation and refund maths, worked](#8-cancellation-and-refund-maths-worked)
9. [Security story: the no-show refund bypass](#9-security-story-the-no-show-refund-bypass)
10. [Frontend](#10-frontend)
11. [Reviews (in progress)](#11-reviews-in-progress)
12. [Known gaps and things to watch](#12-known-gaps-and-things-to-watch)
13. [Tests that pin all of this](#13-tests-that-pin-all-of-this)

---

## 1. The map: who decides what

The header of [bookings.js](../../backend/src/routes/bookings.js#L13) states the
split, and it is worth memorising because it is the pattern for the whole
feature:

| Layer | File | Owns |
|---|---|---|
| Pure rules | [sessionRules.js](../../backend/src/lib/sessionRules.js) | The transition table and the money maths. No I/O, no clock. |
| Pure slots | [slots.js](../../backend/src/lib/slots.js) | Weekly rules + exceptions + busy time -> bookable slots. No DB, `now` is passed in. |
| Routes | [offerings.js](../../backend/src/routes/offerings.js), [bookings.js](../../backend/src/routes/bookings.js) | Who may act, input validation, building ONE write description. |
| Repositories | [bookingRepository.pg.js](../../backend/src/repositories/bookingRepository.pg.js), [offeringRepository.pg.js](../../backend/src/repositories/offeringRepository.pg.js) (+ `.memory.js` twins) | One atomic transaction per transition. |
| Schema | [0030_sessions.js](../../backend/migrations/0030_sessions.js) | The invariants nobody can bypass: exclusion constraints, CHECKs, money sums. |
| Seams | [payments.js](../../backend/src/services/payments.js), [notify.js](../../backend/src/services/notify.js), [meetings.js](../../backend/src/services/meetings.js) | Things that will change vendor or grow later, each behind one function. |

```mermaid
flowchart LR
  UI["React UI<br/>BookingModal, SessionsPage,<br/>OfferingsPage"] -->|HTTP JSON| R["routes/bookings.js<br/>routes/offerings.js"]
  R -->|"canTransition, cancellationQuote,<br/>noShowQuote"| SR["lib/sessionRules.js<br/>(pure)"]
  R -->|"generateSlots via slotsFor"| SL["lib/slots.js<br/>(pure)"]
  R -->|"charge / refund"| PAY["services/payments.js<br/>(mock seam)"]
  R -->|"one transition(t)"| REPO["bookingRepository<br/>pg or memory"]
  REPO -->|"one transaction"| DB[("Postgres<br/>0030_sessions")]
  R -.->|"after commit"| MEET["services/meetings.js<br/>createMeetingForBooking"]
  R -.->|"after commit"| NOT["services/notify.js<br/>notify"]
```

**Pattern: functional core, imperative shell.** The decisions (`canTransition`,
`cancellationQuote`, `generateSlots`) are pure functions, so the tests can pin
time and assert exact rupee amounts without a database. The shell (routes +
repositories) only gathers inputs and writes the result. Why it beats the
obvious path (maths inline in the route): the same function serves the memory
store, the pg store and the unit tests, and there is one place to read the
rules.

**Pattern: dependency seam.** Payments, notifications and meetings are each one
imported function. The route never knows whether money is mock or Razorpay, or
whether a notification went out over Socket.IO.

---

## 2. The happy path end to end

```mermaid
sequenceDiagram
  autonumber
  actor P as Provider
  actor Q as Requester
  participant API as Express API
  participant DB as Postgres
  participant M as meetings.js
  participant N as notify.js

  P->>API: POST /api/offerings (title, durationMinutes, priceAmount)
  API->>DB: INSERT session_offering (status DRAFT)
  P->>API: PUT /api/availability/me/rules (Mon 18:00-20:00 Asia/Kolkata)
  API->>DB: replace availability_rule rows (ex_avail_no_overlap checks)
  P->>API: POST /api/offerings/:id/publish
  API->>DB: compare-and-set DRAFT to PUBLISHED, profile isProvider = true

  Q->>API: GET /api/offerings/:id/slots
  API->>DB: rules + exceptions + busy windows
  API-->>Q: slots in UTC ISO (browser renders local time)
  Q->>API: POST /api/offerings/:id/bookings (preferredSlots 1..5)
  API->>API: slotsFor() again - every start must still be offered
  API->>API: payments.charge() returns PAID (mock)
  API->>DB: BEGIN booking + slots + payment + history(null to REQUESTED) COMMIT
  API->>N: notify(provider, SESSION_REQUESTED)
  API-->>Q: 201 BookingResponse

  P->>API: POST /api/bookings/:id/accept (optional chosenSlotId)
  API->>API: side check (PROVIDER) + canTransition(REQUESTED, ACCEPTED)
  API->>DB: BEGIN UPDATE ... WHERE status = REQUESTED + history row COMMIT
  Note over DB: ex_booking_provider_no_overlap fires here
  API->>M: createMeetingForBooking(bookingId) - idempotent
  M-->>API: meetingId
  API->>N: notify(requester, SESSION_ACCEPTED)
  API-->>P: 200 BookingResponse + meetingId
```

Things to notice, each with its line:

- **The server re-validates the slot.** The client shows slots from
  `GET /slots`, but between page load and click someone else may have been
  accepted. So the POST runs [`slotsFor`](../../backend/src/routes/bookings.js#L161)
  again and answers `409 One of those times is no longer available` if any
  preferred start is no longer offered. Never trust a client-side list as a
  reservation.
- **The end time is computed, never sent.**
  [bookings.js#L149](../../backend/src/routes/bookings.js#L149) derives
  `endAt = startAt + durationMinutes`. A client cannot book a 60-minute slot
  for the price of a 30-minute one.
- **Snapshots.** The booking copies title, duration, price, currency and the
  cancellation policy id ([#L176](../../backend/src/routes/bookings.js#L176)).
  The provider can edit the offering tomorrow; this booking keeps the terms the
  requester agreed to. **Pattern: snapshot at contract time.**
- **Side effects after commit.** The meeting room and notifications run only
  after the transaction commits ([#L388-L389](../../backend/src/routes/bookings.js#L388)).
  A meeting-service failure is logged and swallowed in
  [`onBookingAccepted`](../../backend/src/routes/bookings.js#L56): the booking
  *is* accepted, so a room hiccup must not turn into a 500. The next accept or
  confirm-reschedule retries, because `createMeetingForBooking` is idempotent
  on `booking_id`.
- **Who gets notified.** [`tellCounterpart`](../../backend/src/routes/bookings.js#L116)
  always notifies the party who did *not* act. `IN_PROGRESS` and `NO_SHOW`
  are silent ([`NOTIFY_ON`, #L228](../../backend/src/routes/bookings.js#L228)).

---

## 3. The booking state machine

PRD §11: *"The server must be the source of truth for state transitions."*
The code makes that literal: one frozen table,
[`TRANSITIONS`](../../backend/src/lib/sessionRules.js#L13), and one route that
is the only way a status changes,
[`POST /api/bookings/:id/:action`](../../backend/src/routes/bookings.js#L234).

The diagram below is drawn from `TRANSITIONS` (legal `from -> to`) and
[`ACTIONS`](../../backend/src/lib/sessionRules.js#L29) (which URL action
targets which status, and which side may call it).

```mermaid
stateDiagram-v2
  [*] --> REQUESTED: POST /offerings/id/bookings (requester)

  REQUESTED --> ACCEPTED: accept (provider)
  REQUESTED --> REJECTED: reject (provider), full refund
  REQUESTED --> CANCELLED: cancel (either), full refund

  ACCEPTED --> IN_PROGRESS: start (provider)
  ACCEPTED --> RESCHEDULED: reschedule (either) - proposal only
  ACCEPTED --> CANCELLED: cancel (either), policy band
  ACCEPTED --> NO_SHOW: no-show (either), after start + 15 min

  RESCHEDULED --> ACCEPTED: confirm-reschedule (non-proposer) - new time agreed
  RESCHEDULED --> ACCEPTED: reject-reschedule (either) - old time stands
  RESCHEDULED --> IN_PROGRESS: start (provider)
  RESCHEDULED --> CANCELLED: cancel (either), policy band
  RESCHEDULED --> NO_SHOW: no-show (either), after start + 15 min

  IN_PROGRESS --> COMPLETED: complete (either)
  IN_PROGRESS --> CANCELLED: cancel (either), last band

  REJECTED --> [*]
  CANCELLED --> [*]
  COMPLETED --> [*]
  NO_SHOW --> [*]
```

**Two tables, not one.** `TRANSITIONS` says which `from -> to` moves exist.
But three actions share the target `ACCEPTED` (`accept`, `confirm-reschedule`,
`reject-reschedule`), so "is `RESCHEDULED -> ACCEPTED` legal?" is not enough —
*which action* got you there matters. Each action therefore carries an
optional `from` list that narrows the table (`accept` only from `REQUESTED`,
`reschedule` only from `ACCEPTED`, the two reschedule answers only from
`RESCHEDULED`). Without it, a requester could call `confirm-reschedule` on a
`REQUESTED` booking and accept it themselves, and a provider could `accept`
over their own pending proposal (see the comment above `ACTIONS`). **Lesson:**
a state machine keyed only by target state is under-specified as soon as two
actions share a target — key legality by `(from, action)`.

How one request is judged, in order
([bookings.js#L237-L250](../../backend/src/routes/bookings.js#L237)):

1. **Unknown action** -> `next()`, so a later router can claim it
   (`reviews.js` owns `POST /bookings/:id/reviews`). Not a 400: the URL
   simply isn't ours.
2. **Not a party** -> `403` ([`partyBooking`](../../backend/src/routes/bookings.js#L208)).
3. **Wrong side** (requester calling `accept`) -> `403 Only the provider can accept this booking.`
4. **Illegal move** (e.g. `complete` on `ACCEPTED`, or `accept` on
   `RESCHEDULED`) -> `409 Cannot move a booking from ACCEPTED to COMPLETED`.
5. Per-action extras (slot re-check on reschedule, proposer rule on confirm,
   grace window on no-show).
6. **One atomic write** via [`transition(t)`](../../backend/src/repositories/bookingRepository.pg.js#L200).

### Reschedule is a proposal, not a move

`reschedule` writes `proposed_start_at / proposed_end_at / proposed_by` and
leaves `scheduled_*` (the last **agreed** time) untouched. Only
`confirm-reschedule` by the *other* party copies the proposal into
`scheduled_*` and bumps `reschedule_count`; `reject-reschedule` (declined by the
counterparty, or withdrawn by the proposer) just clears it. The proposed time
must be one the slot generator would offer right now, same as a fresh request.

Why: the donor wrote the proposal straight into `scheduled_*`. A requester could
propose a date a year out and then cancel at the cheap "more than 3 hours
before" fee before the provider ever agreed (security review, 2026-12-01, see
the comment on `proposed_start_at` in [0030_sessions.js](../../backend/migrations/0030_sessions.js)).
Now the cancel fee and the no-show grace are always computed from an agreed
date. Two CHECKs back it up: `ck_booking_proposal` (proposal is all-or-nothing
and a real window) and `ck_booking_rescheduled` (`RESCHEDULED` cannot exist
without a proposal). **Pattern: keep "proposed" and "agreed" in separate
columns** — never let one party's unilateral input overwrite the contract.

**Why 409 and not "ignore"?** A silent no-op hides bugs on both sides: the UI
thinks it worked, the server did nothing. `409 Conflict` says "your request is
valid, but the resource is in the wrong state" — the client should reload.

### History in the same transaction

Every transition writes a `booking_status_history` row inside the same
`withTransaction` as the `UPDATE`
([bookingRepository.pg.js#L230](../../backend/src/repositories/bookingRepository.pg.js#L230)).
The migration comment says why ([0030#L364](../../backend/migrations/0030_sessions.js#L364)):
*"the current status never exists without its history row"*. If the history
insert fails, the status change rolls back too. **Pattern: audit log in the
write transaction** — the alternative (log after commit) can lose rows on a
crash and then your audit trail lies.

The same transaction also carries the optional `booking_cancellation` row and
the `refund` row, so money and status can never disagree.

### Compare-and-set on status

```sql
UPDATE session_booking SET status = $3, ... WHERE id = $1 AND status = $2
```

([bookingRepository.pg.js#L212-L220](../../backend/src/repositories/bookingRepository.pg.js#L212))

`$2` is the status the route *read*. If someone else moved the booking in
between, zero rows match, the repository returns `null`, and the route answers
`409 This booking was just changed by someone else. Reload and try again.`
([bookings.js#L386](../../backend/src/routes/bookings.js#L386)). **Pattern:
optimistic concurrency** — no lock held while the route does its validation.

---

## 4. The schema

From [0030_sessions.js](../../backend/migrations/0030_sessions.js). Types are
simplified for the diagram (`numeric` = `NUMERIC(12,2)` for money).

```mermaid
erDiagram
  app_user ||--o{ session_offering : "provides"
  app_user ||--o{ availability_rule : "owns"
  app_user ||--o{ availability_exception : "owns"
  cancellation_policy ||--o{ cancellation_policy_rule : "has bands"
  cancellation_policy ||--o{ session_offering : "default STANDARD"
  session_offering ||--o{ availability_rule : "optional scope"
  session_offering ||--o{ session_booking : "booked as"
  cancellation_policy ||--o{ session_booking : "frozen at request"
  session_booking ||--|{ booking_preferred_slot : "ranked 1-5"
  session_booking ||--|{ booking_status_history : "audit"
  session_booking ||--o{ payment : "one live"
  payment ||--o{ refund : "simulated"
  session_booking ||--o| booking_cancellation : "at most once"
  cancellation_policy_rule ||--o{ booking_cancellation : "rule applied"

  cancellation_policy {
    uuid id PK
    varchar code UK "STANDARD"
    varchar name
    numeric no_show_refund_pct "requester no-show percent"
  }
  cancellation_policy_rule {
    bigint id PK
    uuid policy_id FK
    varchar cancelled_by "REQUESTER or PROVIDER"
    numeric min_hours_before "band lower edge"
    numeric fee_percent
    varchar label
  }
  session_offering {
    uuid id PK
    uuid provider_id FK
    varchar title "unique per provider"
    varchar format "ONE_ON_ONE or GROUP"
    int duration_minutes "5 to 480"
    numeric price_amount
    char currency "INR default"
    bool is_free "generated"
    int max_participants
    int min_notice_minutes "default 60"
    int buffer_after_minutes
    varchar status "DRAFT PUBLISHED PAUSED ARCHIVED"
    uuid cancellation_policy_id FK
  }
  availability_rule {
    uuid id PK
    uuid provider_id FK
    uuid offering_id FK "NULL means all offerings"
    smallint day_of_week "1 Mon to 7 Sun"
    time start_time "wall clock"
    time end_time "wall clock"
    varchar timezone "IANA name"
    int slot_interval_minutes
    date effective_from
    date effective_until
    bool is_active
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
    varchar status
    timestamptz scheduled_start_at
    timestamptz scheduled_end_at
    varchar title_snapshot
    numeric price_amount "snapshot"
    uuid cancellation_policy_id FK "snapshot"
    smallint reschedule_count "confirmed only"
    timestamptz proposed_start_at "pending reschedule"
    timestamptz proposed_end_at
    uuid proposed_by FK "cannot confirm own"
  }
  booking_preferred_slot {
    uuid id PK
    uuid booking_id FK
    timestamptz start_at
    timestamptz end_at "server computed"
    smallint priority
    bool chosen
  }
  booking_status_history {
    bigint id PK
    uuid booking_id FK
    varchar from_status "NULL on create"
    varchar to_status
    uuid actor_id FK
    varchar actor_role "REQUESTER PROVIDER SYSTEM"
    text reason
  }
  payment {
    uuid id PK
    uuid booking_id FK
    uuid payer_id FK
    uuid payee_id FK
    numeric amount
    varchar status
    varchar method "MOCK only"
    varchar idempotency_key UK "booking:id"
    numeric refunded_amount
  }
  refund {
    uuid id PK
    uuid payment_id FK
    numeric amount "greater than 0"
    varchar reason
    varchar status "PENDING COMPLETED FAILED"
    bool is_mock
  }
  booking_cancellation {
    uuid booking_id PK
    uuid cancelled_by FK
    varchar actor_role
    numeric hours_before
    numeric original_amount
    numeric fee_amount
    numeric refund_amount
    bigint rule_id FK
    varchar rule_label "copied for audit"
  }
```

Design choices worth stealing:

- **Make invalid states unrepresentable.** `ck_offering_one_on_one`
  ([#L138](../../backend/migrations/0030_sessions.js#L138)) means a
  "1-on-1 with 5 seats" cannot exist, not merely "is validated against".
  `ck_booking_accepted` / `ck_booking_cancelled` ([#L290](../../backend/migrations/0030_sessions.js#L290))
  force the milestone timestamp to exist whenever the status says it should.
- **Money adds up in the DB.** `ck_cancel_money`
  ([#L468](../../backend/migrations/0030_sessions.js#L468)) enforces
  `fee_amount + refund_amount = original_amount`. Even a buggy route cannot
  lose a paisa.
- **Policy is data.** The PRD §15 bands are four `INSERT` rows
  ([#L91-L95](../../backend/migrations/0030_sessions.js#L91)). Changing
  "<1h = 50% fee" is an `UPDATE`, not a deploy.
- **`RESTRICT` on financial records.** A booking, payment or refund cannot
  vanish because a user or offering was deleted; the delete fails instead.
- **`method` allows only `'MOCK'`** ([#L408](../../backend/migrations/0030_sessions.js#L408)).
  *"A CHECK allowing values the system cannot produce lies."* The Razorpay
  migration will widen it in the same parcel that can produce the value.

---

## 5. Slot generation and time zones

### The three time rules

1. **The server stores and speaks UTC.** Every instant is `TIMESTAMPTZ`
   and every API field is an ISO string ending in `Z`
   ([`isoField`](../../backend/src/routes/offerings.js#L83) normalises input).
2. **Availability rules are wall-clock + IANA zone**, not UTC. A provider in
   India says "Mondays 18:00–20:00 Asia/Kolkata". Stored as UTC, that would
   shift by an hour across DST in zones that have it. So the rule keeps
   `18:00` + `Asia/Kolkata`, and [slots.js](../../backend/src/lib/slots.js#L6)
   converts each *date* to UTC on its own.
3. **The browser renders in the viewer's zone.** The UI calls
   `toLocaleString(undefined, …)` with no `timeZone` option
   ([BookingModal.tsx#L20](../../frontend/src/components/BookingModal.tsx#L20)),
   which means "the viewer's locale and zone".

Exceptions (`BLOCKED` holiday, `EXTRA` one-off window) are absolute
`TIMESTAMPTZ` instants, because an exception is a specific date — no zone maths
needed.

### The algorithm

[`generateSlots`](../../backend/src/lib/slots.js#L115), called through
[`slotsFor`](../../backend/src/routes/offerings.js#L296):

```mermaid
flowchart TD
  A["GET /api/offerings/:id/slots<br/>from, to default now to +14 days, max 31"] --> B["Load in parallel:<br/>listRules(provider)<br/>listExceptions(provider, from, to)<br/>busyWindows(provider, from, to)"]
  B --> C{"For each weekly rule"}
  C -->|"rule.offeringId is another offering"| C
  C --> D["Walk local dates in rule.timezone<br/>from - 1 day to to + 1 day"]
  D --> E{"weekday matches and<br/>inside effective_from..until?"}
  E -->|no| D
  E -->|yes| F["zonedTimeToUtc(date, start_time, tz)<br/>zonedTimeToUtc(date, end_time, tz)"]
  F --> G{"either edge in a<br/>DST gap (null)?"}
  G -->|yes, skip window| D
  G -->|no| H["candidate every slot_interval_minutes<br/>while start + duration fits the window"]
  H --> K
  B --> I{"For each EXTRA exception"}
  I --> J["candidate back-to-back:<br/>step = duration + buffer"]
  J --> K{"consider(start)"}
  K -->|"start before now + min_notice<br/>or end past window"| X["drop"]
  K -->|"overlaps a BLOCKED exception"| X
  K -->|"start..end + buffer overlaps<br/>busy session + buffer"| X
  K -->|survives| L["Map keyed by start ms<br/>(de-duplicates)"]
  L --> M["sort ascending, return ISO UTC slots"]
```

The one tricky function is
[`zonedTimeToUtc`](../../backend/src/lib/slots.js#L52): "what UTC instant is
18:00 on 2026-12-07 in Asia/Kolkata?" There is no date library. It guesses
(treat 18:00 as UTC), reads the zone's offset at the guess via
`Intl.DateTimeFormat`, corrects, corrects once more for DST edges, then
round-trips. If the zone never shows that wall time (the hour skipped at a
spring-forward), it returns `null` and the window is skipped rather than
guessed. **Pattern: validate by round-trip** — cheaper and more honest than
encoding DST rules yourself.

Why walk one local day either side of the range
([#L150-L154](../../backend/src/lib/slots.js#L150))? A late-evening window in
UTC+5:30 can start on the previous UTC day. `consider()` trims anything outside
`[from, to)` anyway, so the extra day costs a few loop iterations and removes a
whole class of edge bugs.

### Worked example

Provider rule: Monday 18:00–20:00 `Asia/Kolkata`, interval 30 min; offering
duration 60 min, buffer 0. Date: Monday 2026-12-07.

| Step | Value |
|---|---|
| 18:00 IST (UTC+5:30) | `12:30Z` |
| 20:00 IST | `14:30Z` |
| Candidates, start + 60 min <= 14:30Z | `12:30Z`, `13:00Z`, `13:30Z` (3 slots — same as the unit test "a 2h window with 30-min steps yields 3 one-hour slots") |
| A requester in `America/New_York` (EST, UTC−5) sees | 07:30, 08:00, 08:30 AM |
| A requester in `Asia/Kolkata` sees | 6:00, 6:30, 7:00 PM |

Now accept the `13:00Z` slot. `busyWindows` returns `13:00Z–14:00Z`; both
`12:30Z` (ends 13:30, overlaps) and `13:30Z` (starts inside) disappear on the
next `GET /slots`. With `buffer_after_minutes = 15`, a `14:00Z` slot would also
be blocked because the busy window is widened to 14:15Z.

---

## 6. The double-accept race

Two requesters may both **request** the same Monday 13:00Z slot — that is
allowed on purpose (`REQUESTED` is outside the constraint). The provider then
clicks *Accept* on both, in two tabs, at the same instant. Only one may win.

**Why an app-level check can't do it.** The donor (1on1_sb) did
"`SELECT` overlapping bookings; if none, `UPDATE`". Under `READ COMMITTED`,
both transactions run the `SELECT` before either commits, both see nothing,
both write. A read-then-write check is never atomic
([0030#L20-L22](../../backend/migrations/0030_sessions.js#L20)).

**The fix lives in the schema** ([0030#L310-L315](../../backend/migrations/0030_sessions.js#L310)):

```sql
ALTER TABLE session_booking
    ADD CONSTRAINT ex_booking_provider_no_overlap
    EXCLUDE USING gist (
        provider_id WITH =,
        tstzrange(scheduled_start_at, scheduled_end_at, '[)') WITH &&
    ) WHERE (status IN ('ACCEPTED','RESCHEDULED','IN_PROGRESS'));
```

Read it as: *"no two rows may have equal `provider_id` AND overlapping time
ranges, among live bookings."*

- **`tstzrange(start, end, '[)')`** builds a range of instants, half-open:
  start included, end excluded. So `13:00–14:00` and `14:00–15:00` do *not*
  overlap — back-to-back sessions are fine.
- **`&&`** is the range-overlap operator.
- **`EXCLUDE USING gist`** is a generalised UNIQUE: instead of "no two equal
  values", it's "no two rows where *all* these operators return true". Postgres
  checks it at write time, under concurrency, with the same machinery as a
  unique index.
- **`btree_gist`** ([0001_extensions.js#L48](../../backend/migrations/0001_extensions.js#L48))
  is required because core GiST knows ranges but not plain equality on a
  `uuid`. The extension teaches GiST the `=` operator for scalar types. Without
  it this constraint fails at `CREATE` time — which is why it lands in
  migration `0001`, long before it is needed.
- **The partial `WHERE`** limits the rule to live statuses, so cancelled,
  rejected or still-requested rows never block anyone.

```mermaid
sequenceDiagram
  autonumber
  participant TA as Tab A, accept booking A
  participant TB as Tab B, accept booking B
  participant PG as Postgres

  Note over TA,TB: both bookings REQUESTED for provider P, 13:00Z to 14:00Z
  TA->>PG: BEGIN
  TB->>PG: BEGIN
  TA->>PG: UPDATE booking A SET status ACCEPTED WHERE status REQUESTED
  PG-->>TA: ok (A now live, uncommitted)
  TB->>PG: UPDATE booking B SET status ACCEPTED WHERE status REQUESTED
  Note over PG: GiST check finds A overlapping, same provider_id.<br/>B waits for A's transaction to finish.
  TA->>PG: INSERT history row, COMMIT
  PG-->>TB: ERROR 23P01 exclusion_violation (ex_booking_provider_no_overlap)
  TB->>PG: ROLLBACK (no status change, no history row)
  Note over TB: mapDbError maps 23P01 to 409<br/>"The provider already has a session at that time."
```

The route side is one line:
[`bookingsRepo.transition(t).catch(mapDbError)`](../../backend/src/routes/bookings.js#L384),
and [`mapDbError`](../../backend/src/routes/offerings.js#L142) turns
`23P01`/`23505` into a 409 **by constraint name**
([`CONSTRAINT_MESSAGES`](../../backend/src/routes/offerings.js#L132)). That is
why the migration uses raw SQL: the names are load-bearing.

There are **three layers** of protection, each for a different race:

| Layer | Where | Stops |
|---|---|---|
| `uq_booking_live_request` (partial unique index) | [0030#L301](../../backend/migrations/0030_sessions.js#L301) | Same requester double-clicks "Book": two live requests for one offering + start. `23505` -> 409. |
| `ex_booking_provider_no_overlap` / `ex_booking_requester_no_overlap` | [0030#L310-L323](../../backend/migrations/0030_sessions.js#L310) | Two *different* bookings becoming live at overlapping times (provider side and requester side). `23P01` -> 409. |
| `WHERE id = $1 AND status = $2` | [bookingRepository.pg.js#L216](../../backend/src/repositories/bookingRepository.pg.js#L216) | Two transitions on the *same* booking (accept vs cancel at once). 0 rows -> 409. |

The memory store mimics all three, throwing pg-shaped errors
([bookingRepository.memory.js#L48-L52](../../backend/src/repositories/bookingRepository.memory.js#L48)),
so the route code and tests are identical on both stores. The test
*"THE RACE"* fires two accepts with `Promise.all` and asserts exactly
`[200, 409]` ([bookings.test.js#L292](../../backend/tests/bookings.test.js#L292)).

---

## 7. Money: the mock payment seam

PRD §14: *no real payment gateway*. A paid session is "mock payment ->
`PAID` -> confirmed". The whole of that lives in
[services/payments.js](../../backend/src/services/payments.js) — 43 lines, two
functions:

- [`charge({ amount, nowIso })`](../../backend/src/services/payments.js#L22)
  -> always `{ status: 'PAID', method: 'MOCK', paidAt }`. Free sessions still
  get a `PAID` row of `0`, so every booking has exactly one payment and the UI
  never branches on "missing payment".
- [`refund({ paymentAmount, alreadyRefunded, refundAmount, nowIso, pending })`](../../backend/src/services/payments.js#L32)
  -> caps the total at the amount paid, picks `REFUNDED` vs
  `PARTIALLY_REFUNDED`, and returns `COMPLETED` instantly — or `PENDING` when
  the claim is not verified (no-show, see §9).

These functions decide **what the rows say**; the repository **writes** them
inside the booking's own transaction. A booking cannot exist with a half-written
payment.

```mermaid
flowchart LR
  subgraph today["Today (mock)"]
    B1["bookings.js"] -->|"charge()"| P1["payments.js<br/>returns PAID now"]
    B1 -->|"refund()"| P1
  end
  subgraph later["Later (Razorpay, future task)"]
    B2["bookings.js<br/>unchanged"] -->|"charge()"| P2["payments.js<br/>create order, return PENDING"]
    P2 --> RZ["Razorpay API"]
    RZ -->|"webhook payment.captured"| WH["webhook route<br/>marks PAID"]
  end
```

**Why this beats calling a gateway SDK from the route:** the swap changes one
file (plus a webhook route and a migration widening `ck_payment_method`).
The booking code already treats a payment as "something that returns a status",
so going from instant `PAID` to `PENDING`-then-webhook is a value change, not a
redesign. The research for that swap is in
[docs/research/2026-09-09-payments-razorpay-vs-paymatrix.md](../research/2026-09-09-payments-razorpay-vs-paymatrix.md)
and [docs/research/razorpay/00-index.md](../research/razorpay/00-index.md).

Things the real gateway will force (unasked, but expensive later):

- **Idempotency is already modelled:** `payment.idempotency_key = 'booking:<id>'`
  with a UNIQUE constraint ([0030#L399](../../backend/migrations/0030_sessions.js#L399)).
  A retried "pay" cannot double-charge. Keep that when Razorpay order ids arrive.
- **Charge before commit.** Today `charge()` runs before the booking
  transaction ([bookings.js#L171](../../backend/src/routes/bookings.js#L171)).
  That is fine for a mock. With a real gateway, a DB failure after a
  successful charge would leave money taken with no booking — the real flow
  must be "create booking + PENDING payment, then capture, then webhook marks
  PAID".

---

## 8. Cancellation and refund maths, worked

All in [sessionRules.js](../../backend/src/lib/sessionRules.js#L76). The
route calls [`cancellationQuote`](../../backend/src/lib/sessionRules.js#L98)
with the booking's **frozen** policy
([bookings.js#L370](../../backend/src/routes/bookings.js#L370)) — the terms
agreed at request time, not whatever the provider configured since.

### The decision tree

```mermaid
flowchart TD
  S["POST /bookings/:id/cancel<br/>paid = amount - refunded"] --> A{"paid > 0?"}
  A -->|no, free or nothing captured| Z["fee 0, refund 0<br/>'No payment to refund'"]
  A -->|yes| B{"status REQUESTED?"}
  B -->|yes, never accepted| F["fee 0, refund 100%<br/>'Cancelled before acceptance'"]
  B -->|no| C["hoursBefore = (start - now) / 1h<br/>negative counts as 0"]
  C --> D["pickRule: this side's band with the<br/>LARGEST min_hours_before that is at most hoursBefore"]
  D --> E{"rule found?"}
  E -->|no| G["fee 0, refund 100%<br/>'No matching policy rule'"]
  E -->|yes| H["fee = money(paid x fee_percent / 100)<br/>refund = money(paid - fee)"]
  H --> I["one transaction: CANCELLED + history<br/>+ booking_cancellation + refund COMPLETED"]
```

**Pattern: bands by lower edge only.** Each rule has just
`min_hours_before`. `pickRule` takes the largest edge you have reached
([#L81-L88](../../backend/src/lib/sessionRules.js#L81)). No upper bounds means
no gaps and no overlaps to get wrong.

**Pattern: compute the remainder, not both percentages.** Fee first, then
`refund = paid − fee` ([#L117-L121](../../backend/src/lib/sessionRules.js#L117)).
Computing both from percentages could drift a paisa and break `ck_cancel_money`.

### The STANDARD policy (seeded in 0030)

| Side | `min_hours_before` | Fee | Label |
|---|---|---|---|
| REQUESTER | 3 | 10% | More than 3 hours before: 10% fee, 90% refund |
| REQUESTER | 1 | 20% | 1 to 3 hours before: 20% fee, 80% refund |
| REQUESTER | 0 | 50% | Less than 1 hour before: 50% fee, 50% refund |
| PROVIDER | 0 | 0% | Provider cancelled: 100% refund |
| no-show (requester) | — | `no_show_refund_pct = 0` | requester no-show refunds 0% |

### Worked example: a ₹999 session at 18:00 IST (12:30Z)

| Who / when | `hoursBefore` | Rule picked | Fee | Refund | Refund row |
|---|---|---|---|---|---|
| Requester cancels while still REQUESTED (any time) | any | none (special case) | ₹0.00 | ₹999.00 | COMPLETED, `REQUESTER_CANCELLED` |
| Requester cancels at 13:00 IST (accepted) | 5.00 | REQUESTER ≥3 | ₹99.90 | ₹899.10 | COMPLETED |
| Requester cancels at exactly 15:00 IST | 3.00 | REQUESTER ≥3 (edge is inclusive) | ₹99.90 | ₹899.10 | COMPLETED |
| Requester cancels at 15:01 IST | 2.98 | REQUESTER ≥1 | ₹199.80 | ₹799.20 | COMPLETED |
| Requester cancels at 17:30 IST | 0.50 | REQUESTER ≥0 | ₹499.50 | ₹499.50 | COMPLETED |
| Requester cancels at 18:20 IST, session already IN_PROGRESS | −0.33 -> 0 | REQUESTER ≥0 | ₹499.50 | ₹499.50 | COMPLETED |
| Provider cancels, any time | any | PROVIDER ≥0 | ₹0.00 | ₹999.00 | COMPLETED, `PROVIDER_CANCELLED` |
| Provider rejects a REQUESTED booking | — | not a cancel | — | ₹999.00 | COMPLETED, `PROVIDER_REJECTED` |
| Free session (₹0), any cancel | any | none | ₹0.00 | ₹0.00 | no refund row (`ck_refund_amount > 0`) |
| Requester no-show (reported by provider, after grace) | — | `noShowQuote` | — | ₹0.00 | no refund row |
| Provider no-show (reported by requester, after grace) | — | `noShowQuote` | — | ₹999.00 | **PENDING** (see §9) |

Check the maths on one row: 999 × 20 / 100 = 199.80; 999 − 199.80 = 799.20;
199.80 + 799.20 = 999.00 = `original_amount`, so `ck_cancel_money` passes.

The `booking_cancellation` row stores `hours_before`, `original_amount`,
`fee_amount`, `refund_amount`, `rule_id` **and** `rule_label`
(PRD §15 "store" list). The label is copied so the audit row still explains
itself if the rule is later edited or deleted (`rule_id` is `ON DELETE SET NULL`).

The tests assert these exact bands
([bookings.test.js#L41](../../backend/tests/bookings.test.js#L41) pure,
[#L229](../../backend/tests/bookings.test.js#L229) over HTTP).

---

## 9. Security story: the no-show refund bypass

> **Found in review on 2026-12-01, fixed before deploy.** Recorded in the
> [peer 1 wave-4 report](../handoff/2026-12-01-peer-1-wave4-report.md) and the
> [data model](../architecture/01-data-model.md).
>
> **The exploit.** A provider no-show refunds 100% (`noShowQuote`,
> [#L131](../../backend/src/lib/sessionRules.js#L131)). The transition table
> allows `ACCEPTED -> NO_SHOW`. So a requester with an accepted ₹999 booking
> could, **hours before the session**, send
> `POST /api/bookings/:id/no-show {"noShowParty":"PROVIDER"}` and get an
> instant, completed ₹999 refund — and the provider would lose the slot and
> the fee.
>
> **Root cause.** Three trusts that should not have existed: trusting the
> *clock* (no check that the session had started), trusting the *body* (the
> caller named who no-showed), and trusting the *claim* (refund settled
> immediately with no evidence).

### Before and after

The "before" is reconstructed from the review report; the file was never
committed in that state.

```js
// BEFORE (reconstructed) — every input trusted
case 'no-show': {
  // The caller says who failed to show; any value accepted, including "PROVIDER" from the requester.
  const party = body.noShowParty;
  // No time check: valid the moment the booking is ACCEPTED.
  const { refundAmount } = noShowQuote({ party, paidAmount: paid, noShowRefundPct });
  // Settled at once: refund COMPLETED, payment REFUNDED.
  withRefund(refundAmount, 'NO_SHOW');
  break;
}
```

```js
// AFTER — backend/src/routes/bookings.js#L345-L363 (abridged, comments are the source's)
case 'no-show': {
  // (1) Only after the start + grace: before that nobody has failed to show.
  if (now < Date.parse(b.scheduledStartAt) + NO_SHOW_GRACE_MINUTES * 60_000) {
    throw new HttpError(409, `A no-show can be reported ${NO_SHOW_GRACE_MINUTES} minutes after the session starts.`);
  }
  // (2) You can only report the OTHER party, so the party comes from the
  // caller's role, never from the body. ... naming yourself is a 400.
  const party = role === 'PROVIDER' ? 'REQUESTER' : 'PROVIDER';
  if (body.noShowParty !== undefined && body.noShowParty !== party) {
    throw badRequest('You can only report the other party as a no-show.');
  }
  // ...policy lookup and noShowQuote as before...
  // (3) A claim, not a fact: settle only when the evidence seam confirms it.
  const evidence = await noShowEvidence(b, party);
  withRefund(refundAmount, 'NO_SHOW', { pending: evidence !== 'CONFIRMED' });
  break;
}
```

```mermaid
flowchart TD
  R["POST /bookings/:id/no-show"] --> T{"now >= scheduledStartAt + 15 min?"}
  T -->|no| E409["409 - nothing written"]
  T -->|yes| P["party = the OTHER side<br/>derived from caller's role"]
  P --> Q{"body.noShowParty present<br/>and different?"}
  Q -->|yes, e.g. self-report| E400["400 You can only report the other party"]
  Q -->|no| N["noShowQuote: provider no-show 100%,<br/>requester no-show policy pct"]
  N --> V{"noShowEvidence() == CONFIRMED?"}
  V -->|"no (always today: UNVERIFIED)"| PEND["refund row PENDING<br/>payment untouched<br/>pendingRefundAmount shown"]
  V -->|"yes (after attendance is wired)"| DONE["refund COMPLETED<br/>payment REFUNDED"]
```

The three fixes, and the principle each one teaches:

1. **Grace window** — [`NO_SHOW_GRACE_MINUTES = 15`](../../backend/src/lib/sessionRules.js#L64),
   checked at [bookings.js#L347](../../backend/src/routes/bookings.js#L347).
   *A state change must be true in the world before the server accepts it.*
   Before 18:15 IST for an 18:00 session, "they didn't show" is not yet a fact.
2. **Party derived from role** — [#L353](../../backend/src/routes/bookings.js#L353).
   *Never take authority-bearing data from the request body when the server
   already knows it.* The same pattern appears in reviews: the reviewee is
   derived, never sent.
3. **Refund recorded `PENDING` behind a seam** —
   [`noShowEvidence`](../../backend/src/routes/bookings.js#L76) always returns
   `'UNVERIFIED'` today, so `payments.refund({ pending: true })` writes a
   `PENDING` refund row and the repository **skips** the payment update
   ([bookingRepository.pg.js#L256-L263](../../backend/src/repositories/bookingRepository.pg.js#L256)).
   The response shows `payment.pendingRefundAmount`. When the meeting room
   records attendance, `noShowEvidence` checks "did the provider ever join
   meeting X?" and only then does the refund settle. *A claim is not a
   payout.* **Pattern: seam for future evidence** — the hook exists with the
   right signature, so wiring attendance changes one function body.

Pinned by two tests: the exploit is a 409 with nothing moved
([bookings.test.js#L269](../../backend/tests/bookings.test.js#L269)); and,
with the server clock pushed 4 hours forward by a preloaded stub, self-report
is 400, counterparty report gives `NO_SHOW` with `pendingRefundAmount: 999`
and `refundedAmount: 0`, and the history row is checked in SQL under pg
([#L341](../../backend/tests/bookings.test.js#L341)).

---

## 10. Frontend

| File | Role |
|---|---|
| [lib/sessionsApi.ts](../../frontend/src/lib/sessionsApi.ts) | Types mirroring the server (`BookingStatus`, `BookingResponse`, `BookingPayment`, `BookingCancellation`) and calls: [`fetchOfferingSlots`](../../frontend/src/lib/sessionsApi.ts#L82), [`requestBooking`](../../frontend/src/lib/sessionsApi.ts#L152), availability CRUD ([#L197-L215](../../frontend/src/lib/sessionsApi.ts#L197)). |
| [components/BookingModal.tsx](../../frontend/src/components/BookingModal.tsx) | Requester picks up to 5 slots from server-generated times (no free typing), sees the price via `Intl.NumberFormat` and the mock-payment line. |
| [features/offerings/OfferingsPage.tsx](../../frontend/src/features/offerings/OfferingsPage.tsx) | Provider creates/edits/publishes offerings; embeds the availability editor. |
| [features/offerings/AvailabilitySection.tsx](../../frontend/src/features/offerings/AvailabilitySection.tsx) | Weekly rules + exceptions. Defaults new rules to the browser's zone ([`BROWSER_TZ`, #L30](../../frontend/src/features/offerings/AvailabilitySection.tsx#L30)). |
| [features/sessions/SessionsPage.tsx](../../frontend/src/features/sessions/SessionsPage.tsx) | "My sessions" as requester / provider. |
| [features/sessions/bookingView.ts](../../frontend/src/features/sessions/bookingView.ts) | Pure view logic: [`actionsFor`](../../frontend/src/features/sessions/bookingView.ts#L38) decides which buttons to show; [`formatTime`](../../frontend/src/features/sessions/bookingView.ts#L149) renders in the viewer's zone. Has a tiny check file, `bookingView.check.ts`. |
| [features/sessions/BookingActions.tsx](../../frontend/src/features/sessions/BookingActions.tsx) | Buttons + confirm prompts; calls [`transitionBooking`](../../frontend/src/features/sessions/api.ts#L55). |

**The UI mirrors the state machine, it doesn't own it.** `actionsFor` only
hides buttons that would 409 anyway. If the UI is wrong, the server still
refuses — that is the point of "server owns transitions". The UI copy can be
stale without being a security hole.

---

## 11. Reviews (in progress)

> **IN PROGRESS** — another session is building this right now. Described from
> the code as of 2026-12-01; expect changes.

[routes/reviews.js](../../backend/src/routes/reviews.js) with migration
`0070_reviews.js`:

- `POST /api/bookings/:id/reviews` ([#L52](../../backend/src/routes/reviews.js#L52))
  — either party, **only when the booking is `COMPLETED`** (otherwise 409),
  rating integer 1–5, optional body up to 2000 chars.
- The reviewee is **derived** as the other party ([#L62](../../backend/src/routes/reviews.js#L62)),
  never sent by the client — the same lesson as the no-show fix.
- **One review per (booking, reviewer)**, enforced by `uq_review_once`
  `UNIQUE (booking_id, reviewer_id)`; a duplicate (including a double-click
  race) maps to `409 You have already reviewed this session.`
- No editing, by decision ([#L14-L16](../../backend/src/routes/reviews.js#L14)).
- `GET /api/bookings/:id/reviews` (parties only) and public
  `GET /api/users/:userId/reviews` with `ratingAvg` / `ratingCount`.
- It plugs into the booking router cleanly because the booking action route
  calls `next()` for unknown actions ([bookings.js#L236](../../backend/src/routes/bookings.js#L238)).
- No notification yet: `NEW_REVIEW` is not in the notification CHECK list.
- No UI yet: `SessionsPage.tsx` has no "Leave a review" button at the time of
  writing.

---

## 12. Known gaps and things to watch

Exactly as the code marks them:

| Gap | Where | Behaviour today |
|---|---|---|
| **GROUP offerings cannot be booked** | [bookings.js#L133-L136](../../backend/src/routes/bookings.js#L133) | `409 Group sessions cannot be booked yet.` Group sessions need seat accounting on ONE shared booking ("capacity, not overlap"); until then the provider-overlap constraint would block the second participant, so the route refuses up front. You *can* create and publish a GROUP offering. |
| **No-show refunds stay PENDING** | [bookings.js#L70-L80](../../backend/src/routes/bookings.js#L70) | `noShowEvidence()` returns `'UNVERIFIED'` until meeting attendance is wired; there is no settle step yet, so a pending refund never completes. |
| **Charge is a mock** | [payments.js](../../backend/src/services/payments.js) | Always `PAID` instantly; Razorpay is a future task. |
| **Not deployed** | — | Migrations 0030+ are not on prod. |

Found while writing this guide (not marked in code — worth a ticket each):

- **Fixed during writing: `accept` over a pending proposal.** Before wave 7, `TRANSITIONS` allowed `RESCHEDULED -> ACCEPTED` and `accept` targeted `ACCEPTED`, so a provider could `accept` over their own proposal and skip the proposer rule. The per-action `from` lists (section 3) now refuse it with 409.
- **Stale UI comments after the no-show fix (current).**
  [bookingView.ts#L52](../../frontend/src/features/sessions/bookingView.ts#L52)
  still says *"the server allows NO_SHOW any time"*, and the button appears at
  `scheduledStartAt`, not start + 15 min, so for 15 minutes the button exists
  but returns 409. [#L61](../../frontend/src/features/sessions/bookingView.ts#L61)
  still says CANCELLED "needs the unbuilt endpoint" — `/cancel` is built.
- **A pending proposal is not protected by the exclusion constraint.** While
  `RESCHEDULED`, the constraint guards the *agreed* `scheduled_*` window, not
  `proposed_*`. If the provider gets booked into the proposed time meanwhile,
  `confirm-reschedule` fails with `23P01` -> 409 on its `UPDATE`. That is the
  correct outcome, but the UI should explain it ("that time was taken").
- **Code is moving.** Wave 7 (reschedule-as-proposal, the `from` narrowing,
  `reject-reschedule`) landed in the working tree while this guide was written.
  Re-check line links against the code if they look off.
- **Charge-before-commit** ordering (§7) must flip when a real gateway lands.

---

## 13. Tests that pin all of this

[backend/tests/bookings.test.js](../../backend/tests/bookings.test.js):

- Pure `sessionRules`: PRD §15 bands, provider 100%, REQUESTED 100%, free = no
  money, terminal statuses go nowhere ([#L27-L66](../../backend/tests/bookings.test.js#L27)).
- HTTP: request shape + mock `PAID`; unavailable time 409; accept a non-first
  slot -> start -> complete; reject refunds in full; reschedule proposer gets
  403 on confirm (the reschedule test may change with wave 7); cancel bands over HTTP; the no-show exploit is 409; accept
  returns a `meetingId`; **the race** returns exactly `[200, 409]`.
- Clock-shifted suite for no-show after grace ([#L323](../../backend/tests/bookings.test.js#L323)).

[backend/tests/offerings.test.js](../../backend/tests/offerings.test.js):

- Pure `slots.js`: IST conversion, New York DST (09:00 = 14:00Z winter /
  13:00Z summer), spring-forward gap returns `null`, BLOCKED/EXTRA, buffer +
  min notice, offering-scoped rules ([#L16-L79](../../backend/tests/offerings.test.js#L16)).
- HTTP: DRAFT create, one-on-one capacity, duplicate title 409, owner-only
  edits, lifecycle `publish -> pause -> publish -> archive`
  ([`LIFECYCLE`](../../backend/src/routes/offerings.js#L242)), availability
  overlap 409, slots honour BLOCKED and hide drafts.

Both suites run against the memory store by default and against Postgres when
`USER_REPOSITORY=pg` and `TEST_DATABASE_URL` are set — the pg run is the one
that proves the exclusion constraint, because only real concurrent connections
can race.

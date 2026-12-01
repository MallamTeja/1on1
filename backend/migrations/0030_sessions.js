/**
 * =============================================================================
 * 0030_sessions.js — offerings, availability, bookings, mock money, cancellation
 * =============================================================================
 *
 * SCOPE
 *   The session half of the PRD loop (§10-15): session_offering,
 *   availability_rule + availability_exception, session_booking +
 *   booking_status_history, payment + refund, and the cancellation engine
 *   (cancellation_policy, cancellation_policy_rule, booking_cancellation).
 *   `review` from data-model §8 is NOT here: no review UI exists yet.
 *
 * SOURCE OF TRUTH
 *   docs/architecture/01-data-model.md §7 and §8, verbatim where it specifies a
 *   table. The cancellation tables were cut in §10 ("add the table and the FK
 *   together when the engine is built"); this migration is that moment, and §10
 *   is amended in the same parcel.
 *
 * SPEC (not code) — 1on1_sb V1__init.sql + SessionBookingService.java.
 *   The donor checked slot conflicts in Java before inserting. A read-then-write
 *   check cannot be atomic under READ COMMITTED; here the GiST exclusion
 *   constraints make a double-accept unrepresentable (§7.1).
 *
 * NUMBERING
 *   0030-0039 are peer 1's this wave; 0040-0049 are peer 2's notifications.
 * =============================================================================
 */

// node-pg-migrate's up hook. One pgm.sql() literal: house convention, so this
// file diffs line-for-line against the SQL in the data-model doc.
export const up = (pgm) => {
  // Raw SQL rather than the builder: constraint names are load-bearing (the
  // repository maps ex_booking_*_no_overlap to HTTP 409 by name).
  pgm.sql(`
    -- =====================================================================
    -- cancellation_policy — named policy; rules hang off it (PRD §15: policy
    -- is DATA, not UI code). Un-cut from data-model §10 in this parcel.
    -- =====================================================================
    CREATE TABLE cancellation_policy (
        -- Fixed UUID for the seeded default below; app rows use UUIDv7 (§3).
        id          UUID PRIMARY KEY,
        -- Stable machine name, so code and seeds can refer to a policy without
        -- hard-coding its UUID twice.
        code        VARCHAR(32)  NOT NULL,
        -- Human label shown next to the price at booking time.
        name        VARCHAR(80)  NOT NULL,
        -- No-show is not a cancellation band: the session time has passed, so
        -- one flat % per policy (donor's no_show_refund_pct) for a REQUESTER
        -- no-show. A PROVIDER no-show always refunds in full.
        no_show_refund_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),

        CONSTRAINT uq_cancellation_policy_code UNIQUE (code),
        CONSTRAINT ck_policy_no_show CHECK (no_show_refund_pct BETWEEN 0 AND 100)
    );

    -- One row per (who cancels, how early) band. The engine picks, for the
    -- cancelling side, the rule with the LARGEST min_hours_before that is still
    -- <= the hours left before the session — so bands never need an upper bound.
    CREATE TABLE cancellation_policy_rule (
        -- bigint identity: reference data, never exposed in a URL (§3).
        id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        -- CASCADE: rules mean nothing without their policy.
        policy_id        UUID          NOT NULL REFERENCES cancellation_policy(id) ON DELETE CASCADE,
        -- PRD §15 treats provider cancellation differently (100% refund), so
        -- the side is part of the rule rather than a special case in code.
        cancelled_by     VARCHAR(10)   NOT NULL,
        -- Lower edge of the band in hours before scheduled start. 0 = "any
        -- time up to the start", the catch-all band.
        min_hours_before NUMERIC(6,2)  NOT NULL,
        -- Fee as a percentage of the paid amount; refund is the remainder.
        fee_percent      NUMERIC(5,2)  NOT NULL,
        -- Copied onto booking_cancellation so the audit row explains itself
        -- even if the rule is later edited.
        label            VARCHAR(120)  NOT NULL,

        CONSTRAINT ck_policy_rule_side CHECK (cancelled_by IN ('REQUESTER','PROVIDER')),
        CONSTRAINT ck_policy_rule_min  CHECK (min_hours_before >= 0),
        CONSTRAINT ck_policy_rule_fee  CHECK (fee_percent BETWEEN 0 AND 100),
        -- Two rules with the same band edge would make the pick ambiguous.
        CONSTRAINT uq_policy_rule_band UNIQUE (policy_id, cancelled_by, min_hours_before)
    );

    -- The PRD §15 prototype policy, seeded so every offering has one from day
    -- one. The literal UUID is also session_offering's column DEFAULT below.
    INSERT INTO cancellation_policy (id, code, name)
    VALUES ('00000000-0000-7000-8000-00000000c0de', 'STANDARD', 'Standard cancellation policy');

    -- Bands straight from PRD §15. "<1h: higher penalty per configured policy"
    -- is configured here as 50%; changing it is an UPDATE, not a deploy.
    INSERT INTO cancellation_policy_rule (policy_id, cancelled_by, min_hours_before, fee_percent, label) VALUES
        ('00000000-0000-7000-8000-00000000c0de', 'REQUESTER', 3, 10, 'More than 3 hours before: 10% fee, 90% refund'),
        ('00000000-0000-7000-8000-00000000c0de', 'REQUESTER', 1, 20, '1 to 3 hours before: 20% fee, 80% refund'),
        ('00000000-0000-7000-8000-00000000c0de', 'REQUESTER', 0, 50, 'Less than 1 hour before: 50% fee, 50% refund'),
        ('00000000-0000-7000-8000-00000000c0de', 'PROVIDER',  0,  0, 'Provider cancelled: 100% refund');

    -- FK index: ON DELETE CASCADE from the policy must find its rules.
    CREATE INDEX ix_policy_rule_policy ON cancellation_policy_rule (policy_id, cancelled_by);

    -- =====================================================================
    -- session_offering — what a provider publishes (data-model §7, verbatim
    -- plus cancellation_policy_id)
    -- =====================================================================
    CREATE TABLE session_offering (
        id                     UUID PRIMARY KEY,
        -- CASCADE: an offering is meaningless once its provider is gone;
        -- bookings below RESTRICT, so a provider with history cannot vanish.
        provider_id            UUID          NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        title                  VARCHAR(160)  NOT NULL,
        description            TEXT,
        format                 VARCHAR(12)   NOT NULL,
        duration_minutes       INTEGER       NOT NULL,
        -- NUMERIC, never float: money must add up exactly.
        price_amount           NUMERIC(12,2) NOT NULL DEFAULT 0,
        currency               CHAR(3)       NOT NULL DEFAULT 'INR',
        -- Generated, so "free" can never disagree with the price.
        is_free                BOOLEAN       GENERATED ALWAYS AS (price_amount = 0) STORED,
        max_participants       INTEGER       NOT NULL DEFAULT 1,
        -- PRD §13 "requirements/instructions": shown to the requester.
        requirements           TEXT,
        -- Slots closer than this to now are not offered (no 5-minute surprises).
        min_notice_minutes     INTEGER       NOT NULL DEFAULT 60,
        -- Gap kept free after each session when generating slots.
        buffer_after_minutes   INTEGER       NOT NULL DEFAULT 0,
        status                 VARCHAR(12)   NOT NULL DEFAULT 'DRAFT',
        -- Every offering has a policy; the default is the seeded STANDARD one.
        cancellation_policy_id UUID          NOT NULL DEFAULT '00000000-0000-7000-8000-00000000c0de'
                                             REFERENCES cancellation_policy(id) ON DELETE RESTRICT,
        created_at             TIMESTAMPTZ   NOT NULL DEFAULT now(),
        updated_at             TIMESTAMPTZ   NOT NULL DEFAULT now(),

        CONSTRAINT ck_offering_format     CHECK (format IN ('ONE_ON_ONE','GROUP')),
        CONSTRAINT ck_offering_status     CHECK (status IN ('DRAFT','PUBLISHED','PAUSED','ARCHIVED')),
        CONSTRAINT ck_offering_duration   CHECK (duration_minutes BETWEEN 5 AND 480),
        CONSTRAINT ck_offering_price      CHECK (price_amount >= 0),
        CONSTRAINT ck_offering_capacity   CHECK (max_participants >= 1),
        -- Makes "a 1-on-1 with 5 seats" unrepresentable, not merely validated.
        CONSTRAINT ck_offering_one_on_one CHECK (format = 'GROUP' OR max_participants = 1),
        CONSTRAINT ck_offering_notice     CHECK (min_notice_minutes >= 0),
        CONSTRAINT ck_offering_buffer     CHECK (buffer_after_minutes >= 0),
        -- A provider cannot publish two offerings a requester can't tell apart.
        CONSTRAINT uq_offering_title      UNIQUE (provider_id, title)
    );

    -- FK index + the provider's own offerings page.
    CREATE INDEX ix_offering_provider  ON session_offering (provider_id, status);
    -- Discover filters published offerings by price/duration only.
    CREATE INDEX ix_offering_published ON session_offering (price_amount, duration_minutes)
        WHERE status = 'PUBLISHED';
    -- FK index for the RESTRICT on policy delete.
    CREATE INDEX ix_offering_policy    ON session_offering (cancellation_policy_id);

    -- =====================================================================
    -- availability_rule / availability_exception (data-model §7, verbatim)
    -- =====================================================================
    -- Postgres has no built-in TIME range; the overlap constraint needs one.
    CREATE TYPE timerange AS RANGE (subtype = time);

    CREATE TABLE availability_rule (
        id                    UUID PRIMARY KEY,
        provider_id           UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- NULL = applies to all of this provider's offerings.
        offering_id           UUID        REFERENCES session_offering(id) ON DELETE CASCADE,
        -- ISO weekday: 1 = Monday ... 7 = Sunday (matches Postgres ISODOW).
        day_of_week           SMALLINT    NOT NULL,
        -- Wall-clock times IN the rule's timezone, so "Mon 18:00 Asia/Kolkata"
        -- stays 18:00 across DST changes in other zones.
        start_time            TIME        NOT NULL,
        end_time              TIME        NOT NULL,
        -- IANA name; slot generation converts to UTC per date.
        timezone              VARCHAR(64) NOT NULL,
        slot_interval_minutes INTEGER     NOT NULL DEFAULT 30,
        effective_from        DATE        NOT NULL DEFAULT CURRENT_DATE,
        effective_until       DATE,
        is_active             BOOLEAN     NOT NULL DEFAULT TRUE,

        CONSTRAINT ck_avail_day      CHECK (day_of_week BETWEEN 1 AND 7),
        CONSTRAINT ck_avail_window   CHECK (end_time > start_time),
        CONSTRAINT ck_avail_interval CHECK (slot_interval_minutes BETWEEN 5 AND 240),
        CONSTRAINT ck_avail_effective CHECK (effective_until IS NULL OR effective_until >= effective_from)
    );

    -- Two active rules for the same provider/day/scope/timezone may not
    -- overlap. COALESCE to a sentinel because NULL <> NULL inside an exclusion
    -- constraint: two provider-wide rules would otherwise never conflict.
    ALTER TABLE availability_rule
        ADD CONSTRAINT ex_avail_no_overlap
        EXCLUDE USING gist (
            provider_id WITH =,
            day_of_week WITH =,
            (COALESCE(offering_id, '00000000-0000-0000-0000-000000000000'::uuid)) WITH =,
            timezone    WITH =,
            timerange(start_time, end_time, '[)') WITH &&
        ) WHERE (is_active);

    -- FK index + slot generation (the hottest read in booking).
    CREATE INDEX ix_avail_provider_day ON availability_rule (provider_id, day_of_week) WHERE is_active;
    -- FK index for the offering CASCADE.
    CREATE INDEX ix_avail_offering ON availability_rule (offering_id) WHERE offering_id IS NOT NULL;

    CREATE TABLE availability_exception (
        id             UUID PRIMARY KEY,
        provider_id    UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- BLOCKED removes time from the weekly rules (holiday); EXTRA adds a
        -- one-off window outside them.
        exception_kind VARCHAR(8)  NOT NULL,
        -- Absolute instants: an exception is a specific date, so no TZ maths.
        start_at       TIMESTAMPTZ NOT NULL,
        end_at         TIMESTAMPTZ NOT NULL,
        reason         VARCHAR(200),

        CONSTRAINT ck_avail_exc_kind   CHECK (exception_kind IN ('BLOCKED','EXTRA')),
        CONSTRAINT ck_avail_exc_window CHECK (end_at > start_at)
    );

    -- Same-kind exceptions may not overlap; a BLOCKED inside an EXTRA is fine.
    ALTER TABLE availability_exception
        ADD CONSTRAINT ex_avail_exc_no_overlap
        EXCLUDE USING gist (
            provider_id    WITH =,
            exception_kind WITH =,
            tstzrange(start_at, end_at, '[)') WITH &&
        );

    -- =====================================================================
    -- session_booking (data-model §7, verbatim plus cancellation_policy_id)
    -- =====================================================================
    CREATE TABLE session_booking (
        id                          UUID PRIMARY KEY,
        -- RESTRICT throughout: a booking is a financial record.
        offering_id                 UUID          NOT NULL REFERENCES session_offering(id) ON DELETE RESTRICT,
        provider_id                 UUID          NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
        requester_id                UUID          NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
        status                      VARCHAR(16)   NOT NULL DEFAULT 'REQUESTED',
        scheduled_start_at          TIMESTAMPTZ   NOT NULL,
        scheduled_end_at            TIMESTAMPTZ   NOT NULL,

        -- Snapshots frozen at request time; editing the offering afterwards
        -- must not change what an existing booking costs or is called.
        title_snapshot              VARCHAR(160)  NOT NULL,
        duration_minutes            INTEGER       NOT NULL,
        price_amount                NUMERIC(12,2) NOT NULL,
        currency                    CHAR(3)       NOT NULL,
        max_participants            INTEGER       NOT NULL DEFAULT 1,
        -- Policy frozen too: the terms agreed at booking are the terms applied.
        cancellation_policy_id      UUID          NOT NULL REFERENCES cancellation_policy(id) ON DELETE RESTRICT,

        seats_taken                 INTEGER       NOT NULL DEFAULT 0,
        requester_note              TEXT,
        provider_note               TEXT,
        -- No meeting_room_code column (data model §7 had one): the meeting
        -- table (0050) keys on booking_id, so a copy here could only drift.
        rescheduled_from_booking_id UUID          REFERENCES session_booking(id) ON DELETE SET NULL,
        -- Confirmed reschedules on THIS row; rescheduled_from_booking_id stays
        -- for a future split model.
        reschedule_count            SMALLINT      NOT NULL DEFAULT 0,
        -- A reschedule is a PROPOSAL until the other party confirms it. It
        -- lives here, apart from scheduled_*, which always hold the last AGREED
        -- time. The donor wrote the proposal straight into scheduled_*, so a
        -- requester could propose a date a year out and then cancel at the
        -- "far-ahead" fee before the provider ever agreed (security review,
        -- 2026-12-01). Copied into scheduled_* only on confirm-reschedule.
        proposed_start_at           TIMESTAMPTZ,
        proposed_end_at             TIMESTAMPTZ,
        -- Who proposed: they cannot confirm their own proposal.
        proposed_by                 UUID          REFERENCES app_user(id) ON DELETE SET NULL,

        requested_at                TIMESTAMPTZ   NOT NULL DEFAULT now(),
        accepted_at                 TIMESTAMPTZ,
        -- The donor DTO exposes rejectedAt; one column per milestone keeps the
        -- response a plain projection.
        rejected_at                 TIMESTAMPTZ,
        started_at                  TIMESTAMPTZ,
        ended_at                    TIMESTAMPTZ,
        cancelled_at                TIMESTAMPTZ,
        created_at                  TIMESTAMPTZ   NOT NULL DEFAULT now(),
        updated_at                  TIMESTAMPTZ   NOT NULL DEFAULT now(),

        CONSTRAINT ck_booking_status CHECK (status IN
            ('REQUESTED','ACCEPTED','REJECTED','RESCHEDULED',
             'CANCELLED','IN_PROGRESS','COMPLETED','NO_SHOW')),
        CONSTRAINT ck_booking_window    CHECK (scheduled_end_at > scheduled_start_at),
        -- Booking yourself is meaningless and would self-pay.
        CONSTRAINT ck_booking_not_self  CHECK (provider_id <> requester_id),
        CONSTRAINT ck_booking_price     CHECK (price_amount >= 0),
        CONSTRAINT ck_booking_seats     CHECK (seats_taken >= 0
                                               AND seats_taken <= max_participants),
        -- Timestamps the state implies must exist; the DB, not the service,
        -- guarantees the audit columns are filled.
        CONSTRAINT ck_booking_accepted  CHECK (status <> 'ACCEPTED' OR accepted_at IS NOT NULL),
        CONSTRAINT ck_booking_cancelled CHECK (status <> 'CANCELLED' OR cancelled_at IS NOT NULL),
        -- A proposal is all-or-nothing and a real window.
        CONSTRAINT ck_booking_proposal  CHECK ((proposed_start_at IS NULL) = (proposed_end_at IS NULL)
                                               AND (proposed_start_at IS NULL OR proposed_end_at > proposed_start_at)),
        -- RESCHEDULED means "a proposal is pending"; it cannot exist without one.
        CONSTRAINT ck_booking_rescheduled CHECK (status <> 'RESCHEDULED' OR proposed_start_at IS NOT NULL)
    );

    -- Race protection level 1 (§7.1): the same requester cannot hold two live
    -- requests for the same offering and start time (double-click).
    CREATE UNIQUE INDEX uq_booking_live_request
        ON session_booking (offering_id, requester_id, scheduled_start_at)
        WHERE status IN ('REQUESTED','ACCEPTED','RESCHEDULED','IN_PROGRESS');

    -- Race protection level 2 (§7.1), THE real fix: a provider cannot hold two
    -- overlapping live sessions. Checked by Postgres under concurrency; the
    -- loser of two simultaneous accepts gets 23P01 -> HTTP 409. REQUESTED is
    -- deliberately excluded: many people MAY request one slot.
    ALTER TABLE session_booking
        ADD CONSTRAINT ex_booking_provider_no_overlap
        EXCLUDE USING gist (
            provider_id WITH =,
            tstzrange(scheduled_start_at, scheduled_end_at, '[)') WITH &&
        ) WHERE (status IN ('ACCEPTED','RESCHEDULED','IN_PROGRESS'));

    -- A requester cannot be in two sessions at once either.
    ALTER TABLE session_booking
        ADD CONSTRAINT ex_booking_requester_no_overlap
        EXCLUDE USING gist (
            requester_id WITH =,
            tstzrange(scheduled_start_at, scheduled_end_at, '[)') WITH &&
        ) WHERE (status IN ('ACCEPTED','RESCHEDULED','IN_PROGRESS'));

    -- FK indexes + provider calendar / "my bookings", newest first.
    CREATE INDEX ix_booking_provider_time  ON session_booking (provider_id, scheduled_start_at DESC);
    CREATE INDEX ix_booking_requester_time ON session_booking (requester_id, scheduled_start_at DESC);
    -- FK index: RESTRICT on offering delete checks this.
    CREATE INDEX ix_booking_offering       ON session_booking (offering_id);
    -- FK index for the policy RESTRICT.
    CREATE INDEX ix_booking_policy         ON session_booking (cancellation_policy_id);
    -- FK index for proposed_by's SET NULL.
    CREATE INDEX ix_booking_proposed_by ON session_booking (proposed_by) WHERE proposed_by IS NOT NULL;
    -- FK index for the self-reference SET NULL.
    CREATE INDEX ix_booking_rescheduled_from ON session_booking (rescheduled_from_booking_id)
        WHERE rescheduled_from_booking_id IS NOT NULL;
    -- Provider's request inbox: a tiny slice of the table.
    CREATE INDEX ix_booking_pending  ON session_booking (provider_id, requested_at) WHERE status = 'REQUESTED';
    -- Reminder sweeps (a later wave) scan upcoming sessions by time.
    CREATE INDEX ix_booking_upcoming ON session_booking (scheduled_start_at) WHERE status IN ('ACCEPTED','RESCHEDULED');

    -- The requester's ranked preferred start times (PRD §12; donor shape).
    -- The booking's scheduled window starts as priority 1; the provider may
    -- accept a different one, which is then marked chosen.
    CREATE TABLE booking_preferred_slot (
        id         UUID PRIMARY KEY,
        -- CASCADE: slots are part of the request, never shared.
        booking_id UUID        NOT NULL REFERENCES session_booking(id) ON DELETE CASCADE,
        start_at   TIMESTAMPTZ NOT NULL,
        -- Computed by the server from the offering duration, never sent.
        end_at     TIMESTAMPTZ NOT NULL,
        priority   SMALLINT    NOT NULL DEFAULT 1,
        chosen     BOOLEAN     NOT NULL DEFAULT FALSE,

        CONSTRAINT ck_pref_slot_window   CHECK (end_at > start_at),
        CONSTRAINT ck_pref_slot_priority CHECK (priority BETWEEN 1 AND 5),
        -- Same time twice, or two slots at one rank, is a malformed request.
        CONSTRAINT uq_pref_slot          UNIQUE (booking_id, start_at),
        CONSTRAINT uq_pref_slot_priority UNIQUE (booking_id, priority)
    );
    -- At most one slot per booking can be the accepted one. The unique
    -- constraint above already indexes booking_id, so no extra FK index.
    CREATE UNIQUE INDEX uq_pref_slot_chosen ON booking_preferred_slot (booking_id) WHERE chosen;

    -- Every transition, in the same transaction as the status change, so the
    -- current status never exists without its history row (PRD §11).
    CREATE TABLE booking_status_history (
        id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        booking_id  UUID        NOT NULL REFERENCES session_booking(id) ON DELETE CASCADE,
        -- NULL on creation (nothing -> REQUESTED).
        from_status VARCHAR(16),
        to_status   VARCHAR(16) NOT NULL,
        -- SET NULL keeps the audit row if the actor account is removed.
        actor_id    UUID        REFERENCES app_user(id) ON DELETE SET NULL,
        actor_role  VARCHAR(10) NOT NULL,
        reason      TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

        CONSTRAINT ck_status_history_actor CHECK (actor_role IN ('REQUESTER','PROVIDER','SYSTEM'))
    );
    -- FK index + audit trail read in order.
    CREATE INDEX ix_status_history_booking ON booking_status_history (booking_id, created_at);
    -- FK index for the SET NULL.
    CREATE INDEX ix_status_history_actor ON booking_status_history (actor_id);

    -- =====================================================================
    -- payment / refund (data-model §8, verbatim; refund reason + REJECTED)
    -- =====================================================================
    CREATE TABLE payment (
        id                 UUID PRIMARY KEY,
        booking_id         UUID          NOT NULL REFERENCES session_booking(id) ON DELETE RESTRICT,
        payer_id           UUID          NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
        payee_id           UUID          NOT NULL REFERENCES app_user(id) ON DELETE RESTRICT,
        amount             NUMERIC(12,2) NOT NULL,
        currency           CHAR(3)       NOT NULL DEFAULT 'INR',
        status             VARCHAR(20)   NOT NULL DEFAULT 'PENDING',
        -- Only MOCK: a CHECK allowing values the system cannot produce lies.
        method             VARCHAR(12)   NOT NULL DEFAULT 'MOCK',
        -- 'booking:<id>' — a replayed "pay" request cannot charge twice.
        idempotency_key    VARCHAR(80)   NOT NULL,
        refunded_amount    NUMERIC(12,2) NOT NULL DEFAULT 0,
        failure_reason     TEXT,
        paid_at            TIMESTAMPTZ,
        created_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),
        updated_at         TIMESTAMPTZ   NOT NULL DEFAULT now(),

        CONSTRAINT ck_payment_status CHECK (status IN
            ('PENDING','PAID','FAILED','REFUNDED','PARTIALLY_REFUNDED','CANCELLED')),
        CONSTRAINT ck_payment_method  CHECK (method IN ('MOCK')),
        CONSTRAINT ck_payment_amount  CHECK (amount >= 0),
        CONSTRAINT ck_payment_refund  CHECK (refunded_amount >= 0 AND refunded_amount <= amount),
        CONSTRAINT ck_payment_paid_at CHECK (status <> 'PAID' OR paid_at IS NOT NULL),
        CONSTRAINT ck_payment_parties CHECK (payer_id <> payee_id),
        CONSTRAINT uq_payment_idempotency UNIQUE (idempotency_key)
    );
    -- One live payment per booking/payer; failed attempts may accumulate.
    CREATE UNIQUE INDEX uq_payment_live ON payment (booking_id, payer_id)
        WHERE status IN ('PENDING','PAID','PARTIALLY_REFUNDED');
    -- FK indexes + transaction history per side.
    CREATE INDEX ix_payment_payer ON payment (payer_id, created_at DESC);
    CREATE INDEX ix_payment_payee ON payment (payee_id, created_at DESC);

    CREATE TABLE refund (
        id           UUID PRIMARY KEY,
        payment_id   UUID          NOT NULL REFERENCES payment(id) ON DELETE RESTRICT,
        amount       NUMERIC(12,2) NOT NULL,
        currency     CHAR(3)       NOT NULL,
        -- PROVIDER_REJECTED added to the doc's list: a rejected paid request
        -- refunds in full and deserves its own reason, not a borrowed one.
        reason       VARCHAR(24)   NOT NULL,
        status       VARCHAR(12)   NOT NULL DEFAULT 'PENDING',
        -- Always TRUE until a gateway exists (PRD §14-15: simulated refunds).
        is_mock      BOOLEAN       NOT NULL DEFAULT TRUE,
        processed_at TIMESTAMPTZ,
        created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),

        CONSTRAINT ck_refund_amount CHECK (amount > 0),
        CONSTRAINT ck_refund_reason CHECK (reason IN
            ('REQUESTER_CANCELLED','PROVIDER_CANCELLED','PROVIDER_REJECTED','NO_SHOW','SYSTEM','DISPUTE')),
        CONSTRAINT ck_refund_status CHECK (status IN ('PENDING','COMPLETED','FAILED'))
    );
    -- FK index: RESTRICT on payment delete.
    CREATE INDEX ix_refund_payment ON refund (payment_id);

    -- =====================================================================
    -- booking_cancellation — the PRD §15 "store" list, one row per cancel
    -- =====================================================================
    CREATE TABLE booking_cancellation (
        -- PK = booking: a booking is cancelled at most once.
        booking_id       UUID          PRIMARY KEY REFERENCES session_booking(id) ON DELETE CASCADE,
        cancelled_by     UUID          REFERENCES app_user(id) ON DELETE SET NULL,
        actor_role       VARCHAR(10)   NOT NULL,
        cancelled_at     TIMESTAMPTZ   NOT NULL DEFAULT now(),
        -- Hours before start at the moment of cancelling: the input the rule
        -- was chosen on, kept so the decision can be re-checked later.
        hours_before     NUMERIC(8,2)  NOT NULL,
        original_amount  NUMERIC(12,2) NOT NULL,
        fee_amount       NUMERIC(12,2) NOT NULL,
        refund_amount    NUMERIC(12,2) NOT NULL,
        currency         CHAR(3)       NOT NULL,
        policy_id        UUID          NOT NULL REFERENCES cancellation_policy(id) ON DELETE RESTRICT,
        -- SET NULL if a rule is deleted; rule_label below keeps the meaning.
        rule_id          BIGINT        REFERENCES cancellation_policy_rule(id) ON DELETE SET NULL,
        rule_label       VARCHAR(120)  NOT NULL,
        reason           TEXT,

        CONSTRAINT ck_cancel_actor CHECK (actor_role IN ('REQUESTER','PROVIDER','SYSTEM')),
        -- Fee + refund must account for exactly the original amount.
        CONSTRAINT ck_cancel_money CHECK (fee_amount >= 0 AND refund_amount >= 0
                                          AND fee_amount + refund_amount = original_amount)
    );
    -- FK indexes for the SET NULL / RESTRICT paths.
    CREATE INDEX ix_cancel_policy ON booking_cancellation (policy_id);
    CREATE INDEX ix_cancel_rule   ON booking_cancellation (rule_id) WHERE rule_id IS NOT NULL;
    CREATE INDEX ix_cancel_actor  ON booking_cancellation (cancelled_by);
  `);
};

// Rollback hook: reverse dependency order, so every FK target outlives its
// referrers. IF EXISTS keeps a half-applied up() reversible.
export const down = (pgm) => {
  // Drops children before parents; the type last, after the table using it.
  pgm.sql(`
    DROP TABLE IF EXISTS booking_cancellation;
    DROP TABLE IF EXISTS refund;
    DROP TABLE IF EXISTS payment;
    DROP TABLE IF EXISTS booking_status_history;
    DROP TABLE IF EXISTS booking_preferred_slot;
    DROP TABLE IF EXISTS session_booking;
    DROP TABLE IF EXISTS availability_exception;
    DROP TABLE IF EXISTS availability_rule;
    DROP TYPE  IF EXISTS timerange;
    DROP TABLE IF EXISTS session_offering;
    DROP TABLE IF EXISTS cancellation_policy_rule;
    DROP TABLE IF EXISTS cancellation_policy;
  `);
};

/**
 * =============================================================================
 * 0050_meetings.js — one meeting room per accepted booking, and its chat
 * =============================================================================
 *
 * SPEC (read, not ported): 1on1_sb Meeting / MeetingMessage entities and
 * Flyway V3-V5. PRD §16-18.
 *
 * DESIGN
 *   * meeting.booking_id is UNIQUE: "one room per booking" is a database fact,
 *     which is what makes createMeetingForBooking() idempotent without a
 *     read-then-write race (INSERT ... ON CONFLICT (booking_id) DO NOTHING).
 *   * WHO MAY JOIN is derived from the booking (its requester and provider),
 *     not stored in a participant table. A second copy of "who is in this
 *     session" would be one more thing to keep in sync when a booking is
 *     reassigned; the booking is already the source of truth.
 *   * PRESENCE (who is in the room right now) is live socket state in
 *     src/realtime/, not rows: it changes every few seconds and is worthless
 *     after a restart.
 *   * CHAT is persisted, so a late joiner or a reconnect sees the history.
 *
 * NUMBERING: 0050-0059 is this wave's block.
 * =============================================================================
 */

// One pgm.sql() literal: the house convention.
export const up = (pgm) => {
  // Raw SQL keeps names explicit; the idempotency relies on uq_meeting_booking.
  pgm.sql(`
    CREATE TABLE meeting (
        -- UUIDv7 from Node; also the /meeting/:meetingId URL segment.
        id          UUID PRIMARY KEY,
        -- The booking this room belongs to. CASCADE: a hard-deleted booking
        -- takes its room and chat with it.
        booking_id  UUID        NOT NULL REFERENCES session_booking(id) ON DELETE CASCADE,
        -- Lifecycle: SCHEDULED until someone first joins, ACTIVE while in use,
        -- ENDED once closed (1on1_sb's MeetingStatus names). VARCHAR + CHECK.
        status      VARCHAR(12) NOT NULL DEFAULT 'SCHEDULED',
        -- First join; NULL until the room is first used.
        started_at  TIMESTAMPTZ,
        -- Explicit end; NULL while open.
        ended_at    TIMESTAMPTZ,
        -- Row creation (the booking's ACCEPTED moment, in practice).
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

        -- The idempotency key for createMeetingForBooking().
        CONSTRAINT uq_meeting_booking UNIQUE (booking_id),
        CONSTRAINT ck_meeting_status  CHECK (status IN ('SCHEDULED','ACTIVE','ENDED')),
        -- An end time only exists after a start time.
        CONSTRAINT ck_meeting_times   CHECK (ended_at IS NULL OR (started_at IS NOT NULL AND ended_at >= started_at))
    );

    CREATE TABLE meeting_message (
        -- UUIDv7: time-ordered, the keyset tiebreak after created_at.
        id          UUID PRIMARY KEY,
        -- The room. CASCADE with it.
        meeting_id  UUID        NOT NULL REFERENCES meeting(id) ON DELETE CASCADE,
        -- Author. SET NULL so the other participant keeps the transcript if
        -- the sender deletes their account.
        sender_id   UUID        REFERENCES app_user(id) ON DELETE SET NULL,
        -- Plain text; React escapes it on render.
        body        TEXT        NOT NULL,
        -- Sort/paging key.
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

        -- Bounded at the database as well as the socket handler: chat is the
        -- one user-written field arriving over a socket rather than HTTP, so
        -- express.json()'s body limit does not protect it. 4000 = the donor's
        -- cap, which the ported composer already enforces. Not blank, as in sb.
        CONSTRAINT ck_meeting_message_body CHECK (char_length(body) <= 4000 AND length(btrim(body)) > 0)
    );

    -- History page: one room, newest first, keyset on (created_at, id).
    CREATE INDEX ix_meeting_message_meeting ON meeting_message (meeting_id, created_at DESC, id DESC);
    -- FK index: deleting a user must not full-scan meeting_message.
    CREATE INDEX ix_meeting_message_sender ON meeting_message (sender_id);
  `);
};

// Rollback, children first. No CASCADE: a surprise dependent should stop it.
export const down = (pgm) => {
  // meeting_message references meeting.
  pgm.sql(`
    DROP TABLE IF EXISTS meeting_message;
    DROP TABLE IF EXISTS meeting;
  `);
};

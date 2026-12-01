/**
 * =============================================================================
 * 0040_notifications.js — stored, per-recipient notifications
 * =============================================================================
 *
 * SPEC (read, not ported): 1on1_sb V1__init.sql `notification` + its two
 * indexes, NotificationType / NotificationEntityType. Type strings are the
 * donor's enum names verbatim, so the ported page's copy keys on them.
 *
 * DIFFERENCES FROM THE DONOR, ON PURPOSE
 *   * No `payload` JSONB snapshot. The donor froze actorName/postExcerpt at
 *     insert time; here the list query JOINs the live actor/post instead, so
 *     a renamed user is shown by their current name and nothing user-written
 *     is duplicated into a second table. A deleted actor (ON DELETE SET NULL)
 *     or deleted post simply renders without that detail.
 *   * id has no DEFAULT: UUIDv7 from Node, per the data-model PK convention.
 *   * uq_notification_unread_dedupe (below) — the donor had no dedupe, so a
 *     like/unlike/like loop created a notification per like.
 *   * Indexes carry `id DESC` as the keyset tiebreaker (the list is keyset
 *     paginated on (created_at, id), like the feed).
 *
 * NUMBERING: 0040-0049 is this wave's block (0030s are peer 1's bookings).
 * =============================================================================
 */

// House convention: one pgm.sql() literal, diffable against the doc.
export const up = (pgm) => {
  // Raw SQL so constraint/index names stay explicit — the dedupe relies on one.
  pgm.sql(`
    CREATE TABLE notification (
        -- UUIDv7 from Node: time-ordered, so it is also the keyset tiebreaker.
        id                UUID PRIMARY KEY,
        -- Whose bell this rings. CASCADE: a deleted account's inbox goes too.
        recipient_id      UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- Who did the thing. SET NULL, not CASCADE: the recipient keeps the
        -- history ("someone liked your post") after the actor deletes their account.
        actor_id          UUID        REFERENCES app_user(id) ON DELETE SET NULL,
        -- What happened; the donor's NotificationType names (CHECK below).
        notification_type VARCHAR(32) NOT NULL,
        -- What it points at (POST, USER, BOOKING, ...). Deliberately FK-free:
        -- one column pair addresses many tables, and a deleted target must
        -- leave a renderable notification, not block the delete.
        entity_type       VARCHAR(24),
        entity_id         UUID,
        -- NULL = unread. A timestamp rather than a boolean: "when did they
        -- read it" is free, and the partial indexes key off IS NULL.
        read_at           TIMESTAMPTZ,
        -- Sort key for the list; DB clock so all writers share one source.
        created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),

        -- The donor's full list, including types nothing emits yet, so peer 1's
        -- SESSION_* emits need no migration. VARCHAR + CHECK, not an enum type:
        -- adding a value later is one ALTER of this constraint.
        CONSTRAINT ck_notification_type CHECK (notification_type IN (
            'NEW_FOLLOWER','NEW_COMMENT','NEW_LIKE','REPOST','MENTION','NEW_MESSAGE',
            'SESSION_REQUESTED','SESSION_ACCEPTED','SESSION_REJECTED','SESSION_RESCHEDULED',
            'SESSION_REMINDER','SESSION_CANCELLED','SESSION_COMPLETED',
            'PAYMENT_CONFIRMED','REFUND_PROCESSED',
            'CERTIFICATE_ISSUED','BADGE_AWARDED','AI_TASK_COMPLETE','MODERATION_ACTION')),
        -- Same idea for the pointer's kind; the donor left it unchecked and its
        -- own comment worried about a mistyped 'Post' slipping through.
        CONSTRAINT ck_notification_entity_type CHECK (entity_type IS NULL OR entity_type IN (
            'USER','POST','COMMENT','BOOKING','PAYMENT','MESSAGE','MEETING','CERTIFICATION',
            'OFFERING','REVIEW','BADGE')),
        -- Never notify yourself; notify() already skips it, this is the backstop.
        CONSTRAINT ck_notification_not_self CHECK (actor_id IS NULL OR actor_id <> recipient_id)
    );

    -- The list query: one recipient, newest first, keyset on (created_at, id).
    CREATE INDEX ix_notification_recipient ON notification (recipient_id, created_at DESC, id DESC);
    -- The bell: COUNT of unread for one recipient touches only unread rows.
    CREATE INDEX ix_notification_unread ON notification (recipient_id) WHERE read_at IS NULL;

    -- DEDUPE: at most ONE UNREAD notification per (recipient, type, entity,
    -- actor). A like/unlike/like loop, or five comments in a row, rings the
    -- bell once; after it is read, the next one rings again (partial index).
    -- NULLS NOT DISTINCT (PG 15+) so a NULL entity/actor still dedupes —
    -- plain UNIQUE treats every NULL as different and would let them pile up.
    -- notify() inserts with ON CONFLICT DO NOTHING against this index, so the
    -- dedupe is atomic: no read-then-write race between two concurrent likes.
    CREATE UNIQUE INDEX uq_notification_unread_dedupe
        ON notification (recipient_id, notification_type, entity_type, entity_id, actor_id)
        NULLS NOT DISTINCT
        WHERE read_at IS NULL;
  `);
};

// Rollback: one table; its indexes and constraints go with it. No CASCADE.
export const down = (pgm) => {
  // RESTRICT (the default) so an unexpected dependent stops the rollback loudly.
  pgm.sql(`DROP TABLE IF EXISTS notification;`);
};

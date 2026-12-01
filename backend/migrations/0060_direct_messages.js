/**
 * =============================================================================
 * 0060_direct_messages.js — 1:1 direct messaging (PRD §22 sendMessage, §28)
 * =============================================================================
 *
 * 1on1_sb has no DM implementation (only meeting chat), so this is designed
 * here. 01-data-model.md §6 planned conversation + conversation_participant +
 * message; this ships the 1:1 subset (amendment text is in the wave-6 report).
 *
 * DESIGN
 *   * ONE CONVERSATION PER UNORDERED USER PAIR. The pair is stored canonically
 *     (user_low_id < user_high_id, enforced by a CHECK) under a UNIQUE
 *     constraint, so "A messages B" and "B messages A" resolve to the same row
 *     and a concurrent double-open cannot create two: the second INSERT hits
 *     uq_conversation_pair and the code reads back the winner.
 *   * NO conversation_participant TABLE. A 1:1 conversation has exactly two
 *     members, and they are already the two pair columns; a second copy of
 *     "who is in this conversation" would be one more thing to keep in sync.
 *     Per-participant read state is therefore two columns (low/high), not
 *     rows. Group chat would bring the participant table back.
 *   * READ STATE is a per-participant last_read_at pointer: unread = messages
 *     from the other person newer than my pointer. One UPDATE marks a whole
 *     thread read; no per-message seen flags to write on every view.
 *   * last_message_at drives the inbox order and hides empty conversations
 *     (opening a thread without sending must not appear in the other inbox).
 *   * Message ids are UUIDv7, not the data model's bigint: they travel in
 *     socket payloads and keyset cursors, which already validate UUIDs.
 *   * The notification entity kind gains 'CONVERSATION' so NEW_MESSAGE dedupes
 *     per (recipient, conversation, sender) and the bell links to the thread.
 *
 * NUMBERING: 0060-0069 is this wave's block.
 * =============================================================================
 */

// One pgm.sql() literal: the house convention.
export const up = (pgm) => {
  // Raw SQL keeps every constraint name explicit (they are the API of the schema).
  pgm.sql(`
    CREATE TABLE conversation (
        -- UUIDv7 from Node; also the /messages/:conversationId URL segment.
        id                 UUID PRIMARY KEY,
        -- The pair, canonical order. CASCADE: deleting an account removes its
        -- 1:1 threads (the other side has no one left to talk to).
        user_low_id        UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        user_high_id       UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- Each side's read pointer; NULL = never opened (everything unread).
        low_last_read_at   TIMESTAMPTZ,
        high_last_read_at  TIMESTAMPTZ,
        -- Inbox order; NULL until the first message (hidden from inboxes).
        last_message_at    TIMESTAMPTZ,
        -- Row creation.
        created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),

        -- The canonical form: also forbids a conversation with yourself.
        CONSTRAINT ck_conversation_pair_order CHECK (user_low_id < user_high_id),
        -- One thread per pair, whichever side opened it.
        CONSTRAINT uq_conversation_pair UNIQUE (user_low_id, user_high_id)
    );

    -- Inbox for the user on the HIGH side: newest activity first, keyset on
    -- (last_message_at, id). The query ORs the two sides; pg BitmapOr-s these.
    CREATE INDEX ix_conversation_high ON conversation (user_high_id, last_message_at DESC, id DESC);
    -- Inbox for the user on the LOW side, same order.
    CREATE INDEX ix_conversation_low ON conversation (user_low_id, last_message_at DESC, id DESC);

    CREATE TABLE conversation_message (
        -- UUIDv7: time-ordered, the keyset tiebreak after created_at.
        id               UUID PRIMARY KEY,
        -- The thread. CASCADE with it.
        conversation_id  UUID        NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
        -- Author; always one of the pair (enforced in the route). CASCADE with
        -- the conversation's own CASCADE on the same user.
        sender_id        UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- Plain text; React escapes it on render. Attachments are a later (S3) parcel.
        body             TEXT        NOT NULL,
        -- Sort/paging key and the unread comparison.
        created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),

        -- Same cap and not-blank rule as meeting chat; the route checks first,
        -- this is the backstop.
        CONSTRAINT ck_conversation_message_body CHECK (char_length(body) <= 4000 AND length(btrim(body)) > 0)
    );

    -- Thread page and unread count: one conversation, newest first.
    CREATE INDEX ix_conversation_message_thread ON conversation_message (conversation_id, created_at DESC, id DESC);
    -- FK index: deleting a user must not full-scan the messages.
    CREATE INDEX ix_conversation_message_sender ON conversation_message (sender_id);

    -- NEW_MESSAGE notifications point at the conversation (see header).
    ALTER TABLE notification DROP CONSTRAINT ck_notification_entity_type;
    ALTER TABLE notification ADD CONSTRAINT ck_notification_entity_type CHECK (entity_type IS NULL OR entity_type IN (
        'USER','POST','COMMENT','BOOKING','PAYMENT','MESSAGE','MEETING','CERTIFICATION',
        'OFFERING','REVIEW','BADGE','CONVERSATION'));
  `);
};

// Rollback, children first. No CASCADE: a surprise dependent should stop it.
export const down = (pgm) => {
  // CONVERSATION notifications would violate the restored CHECK; they point at
  // tables that are about to vanish anyway.
  pgm.sql(`
    DELETE FROM notification WHERE entity_type = 'CONVERSATION';
    ALTER TABLE notification DROP CONSTRAINT ck_notification_entity_type;
    ALTER TABLE notification ADD CONSTRAINT ck_notification_entity_type CHECK (entity_type IS NULL OR entity_type IN (
        'USER','POST','COMMENT','BOOKING','PAYMENT','MESSAGE','MEETING','CERTIFICATION',
        'OFFERING','REVIEW','BADGE'));
    DROP TABLE IF EXISTS conversation_message;
    DROP TABLE IF EXISTS conversation;
  `);
};

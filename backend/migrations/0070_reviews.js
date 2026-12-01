/**
 * =============================================================================
 * 0070_reviews.js — reviews after a completed session, and the rating aggregate
 * =============================================================================
 *
 * SCOPE
 *   The `review` table (data-model §8) plus a trigger that keeps
 *   app_user.rating_avg / rating_count exact.
 *
 * SOURCE OF TRUTH
 *   docs/architecture/01-data-model.md §8 (table, verbatim), amended in §16.
 *   1on1_sb V1__init.sql had the same table and a GET-only API; it never built
 *   review creation. The `moderation` JSONB and `updated_at` columns are not
 *   carried: there is no moderation feature and reviews are not editable (§16).
 *
 * WHY A TRIGGER FOR THE AGGREGATE (same choice as 0020's like_count trigger)
 *   rating_avg / rating_count are read on every profile, every UserSummary card
 *   and by search ranking — list-wide, hot reads. Reviews are written at most
 *   twice per completed session — cold writes. That is the textbook case for a
 *   denormalised column. A trigger keeps it right for EVERY write path (API,
 *   a manual psql fix, a future moderation tool), which an app-level UPDATE
 *   would not.
 *
 *   One deliberate difference from like_count: that trigger adds/subtracts 1,
 *   which is exact for a COUNT. An AVERAGE maintained incrementally drifts with
 *   rounding and cannot recover from one bad update, so this trigger
 *   RECOMPUTES avg/count over the user's public reviews instead — exact, and
 *   one indexed scan of a single user's reviews (ix_review_reviewee).
 * =============================================================================
 */

// node-pg-migrate up hook; one pgm.sql() literal per house convention.
export const up = (pgm) => {
  // Raw SQL so constraint names (uq_review_once, ck_review_rating) stay exact:
  // the route maps uq_review_once to HTTP 409 by name.
  pgm.sql(`
    CREATE TABLE review (
        -- UUIDv7 minted in Node (data model §3).
        id          UUID PRIMARY KEY,
        -- CASCADE: a review is about its session; it has no meaning without it.
        booking_id  UUID        NOT NULL REFERENCES session_booking(id) ON DELETE CASCADE,
        reviewer_id UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- The OTHER party of the booking; the route derives it, never the client.
        reviewee_id UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        rating      SMALLINT    NOT NULL,
        -- Optional text; length capped in the CHECK below as well as the API.
        body        TEXT,
        -- Kept from §8/donor so a later "private feedback" option needs no
        -- migration; only public reviews count towards the aggregate.
        is_public   BOOLEAN     NOT NULL DEFAULT TRUE,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),

        -- The 1-5 scale lives in the schema: no write path can store a 6.
        CONSTRAINT ck_review_rating   CHECK (rating BETWEEN 1 AND 5),
        -- Reviewing yourself is meaningless (and would inflate your own score).
        CONSTRAINT ck_review_not_self CHECK (reviewer_id <> reviewee_id),
        -- Backstop for the API's 2000-char cap; a direct INSERT cannot bypass it.
        CONSTRAINT ck_review_body_len CHECK (body IS NULL OR char_length(body) <= 2000),
        -- ONE review per side per session. DB-enforced, so two concurrent
        -- submits cannot both land: the second gets 23505 -> HTTP 409.
        CONSTRAINT uq_review_once     UNIQUE (booking_id, reviewer_id)
    );

    -- FK index + the public reviews list on a profile, newest first. Partial:
    -- private reviews are never listed or counted.
    CREATE INDEX ix_review_reviewee ON review (reviewee_id, created_at DESC) WHERE is_public;
    -- FK index for the reviewer CASCADE (uq_review_once leads with booking_id,
    -- so it does not cover reviewer_id).
    CREATE INDEX ix_review_reviewer ON review (reviewer_id);

    -- Recompute one user's aggregate from their public reviews.
    CREATE FUNCTION review_rating_recompute(p_user UUID) RETURNS void
    LANGUAGE sql AS $$
        UPDATE app_user u
           -- NULL avg when there are no reviews: "no rating yet", not "0 stars".
           -- round(..., 2) matches rating_avg NUMERIC(3,2).
           SET rating_avg   = (SELECT round(avg(r.rating)::numeric, 2) FROM review r
                                WHERE r.reviewee_id = p_user AND r.is_public),
               rating_count = (SELECT count(*) FROM review r
                                WHERE r.reviewee_id = p_user AND r.is_public)
         WHERE u.id = p_user;
    $$;

    -- Trigger body: recompute for whoever the change touches.
    CREATE FUNCTION review_rating_sync() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
        -- The new reviewee on INSERT/UPDATE.
        IF TG_OP IN ('INSERT', 'UPDATE') THEN
            PERFORM review_rating_recompute(NEW.reviewee_id);
        END IF;
        -- The old reviewee on DELETE, or if an UPDATE moved the review.
        IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.reviewee_id <> NEW.reviewee_id) THEN
            PERFORM review_rating_recompute(OLD.reviewee_id);
        END IF;
        -- AFTER trigger: the return value is ignored.
        RETURN NULL;
    END;
    $$;

    -- AFTER, FOR EACH ROW: sees the committed-to-be row and fires for bulk
    -- deletes (a cascade from a removed booking) too. UPDATE limited to the
    -- columns that change the aggregate.
    CREATE TRIGGER trg_review_rating
        AFTER INSERT OR DELETE OR UPDATE OF rating, is_public, reviewee_id ON review
        FOR EACH ROW EXECUTE FUNCTION review_rating_sync();
  `);
};

// Rollback: reverse dependency order. Resets the aggregate columns too, so a
// down/up cycle cannot leave stale ratings behind with no reviews to back them.
export const down = (pgm) => {
  // Trigger -> functions -> table, then clear what the trigger had written.
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_review_rating ON review;
    DROP FUNCTION IF EXISTS review_rating_sync();
    DROP FUNCTION IF EXISTS review_rating_recompute(UUID);
    DROP TABLE IF EXISTS review;
    UPDATE app_user SET rating_avg = NULL, rating_count = 0 WHERE rating_count <> 0 OR rating_avg IS NOT NULL;
  `);
};

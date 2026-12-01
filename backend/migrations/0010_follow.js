/**
 * =============================================================================
 * 0010_follow.js — the social graph: who follows whom, and the counters on it
 * =============================================================================
 *
 * SCOPE
 *   One table (`follow`) plus the trigger that keeps app_user.follower_count /
 *   following_count true. Nothing else from data-model §6 (post, comment,
 *   conversation…) — those belong to the Feed wave and depend on nothing here.
 *
 * SOURCE OF TRUTH
 *   docs/architecture/01-data-model.md §6, verbatim for the table. The trigger
 *   is the "ideally by trigger" the same section asks for, and is written back
 *   into the doc in the same parcel.
 *
 * SPEC (not code) — 1on1_sb V1__init.sql `follow` + FollowService.java.
 *   1on1_sb bumped the counters with two app-level UPDATEs inside the service's
 *   transaction. That is correct only as long as every future write path
 *   remembers to do the same; a trigger is correct for every path, including a
 *   hand-run DELETE in psql, so the invariant lives in the database instead.
 *
 * NUMBERING
 *   0003-0009 are reserved for peer 1's auth/identity work this wave; the
 *   social graph starts at 0010 so the two parcels cannot collide on a number.
 * =============================================================================
 */

// node-pg-migrate's up hook. One pgm.sql() literal is the house convention so
// this file diffs line-for-line against the SQL in the data-model doc.
export const up = (pgm) => {
  // A raw literal rather than pgm.createTable(): the builder API would hide the
  // constraint names that the doc and future error mapping both rely on.
  pgm.sql(`
    -- =====================================================================
    -- follow — one row per directed "A follows B" edge
    -- =====================================================================
    CREATE TABLE follow (
        -- CASCADE both ways: when an account is hard-deleted its edges mean
        -- nothing, and leaving them would leave the counters of the OTHER
        -- side pointing at a ghost.
        follower_id  UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        following_id UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- When the edge was made — orders "followers, newest first" lists.
        created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

        -- [CHANGED from 1on1_sb] Composite natural PK instead of a UUID id +
        -- unique pair. Nothing references a follow row by id, so the surrogate
        -- cost 16 bytes per row and a whole extra index for no reader. The PK
        -- also makes a double-follow IMPOSSIBLE rather than guarded against,
        -- which is what lets the app use INSERT ... ON CONFLICT DO NOTHING.
        CONSTRAINT pk_follow          PRIMARY KEY (follower_id, following_id),
        -- Self-follow is rejected by the API with a 400 first; this CHECK is
        -- the backstop for any path that skips the API.
        CONSTRAINT ck_follow_not_self CHECK (follower_id <> following_id)
    );

    -- "Who follows me", newest first. The PK already serves the forward
    -- direction (follower_id leading), so only the reverse needs an index.
    CREATE INDEX ix_follow_reverse ON follow (following_id, created_at DESC);

    -- =====================================================================
    -- Counter maintenance — app_user.follower_count / following_count
    -- =====================================================================
    -- Fires once per inserted or deleted edge, inside the same transaction as
    -- the edge itself, so a counter can never disagree with the rows it counts.
    -- An ON CONFLICT DO NOTHING that inserts nothing fires nothing, which is
    -- exactly the idempotency the API promises (re-follow = no double count).
    CREATE FUNCTION follow_counts_sync() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
        -- A new edge: the target gains a follower, the actor gains a following.
        IF TG_OP = 'INSERT' THEN
            UPDATE app_user SET follower_count  = follower_count  + 1 WHERE id = NEW.following_id;
            UPDATE app_user SET following_count = following_count + 1 WHERE id = NEW.follower_id;
            -- AFTER trigger: the return value is ignored, NULL is conventional.
            RETURN NULL;
        END IF;
        -- A removed edge. GREATEST(...,0) is a floor, not a fix: if a counter
        -- was ever wrong before this trigger existed, it cannot go negative and
        -- break a CHECK or a UI that assumes non-negative counts.
        UPDATE app_user SET follower_count  = GREATEST(follower_count  - 1, 0) WHERE id = OLD.following_id;
        UPDATE app_user SET following_count = GREATEST(following_count - 1, 0) WHERE id = OLD.follower_id;
        -- Same as above: AFTER triggers return NULL.
        RETURN NULL;
    END;
    $$;

    -- FOR EACH ROW so a bulk DELETE (e.g. a cascade from a deleted account)
    -- adjusts every affected counterpart, not just one.
    CREATE TRIGGER trg_follow_counts
        AFTER INSERT OR DELETE ON follow
        FOR EACH ROW EXECUTE FUNCTION follow_counts_sync();
  `);
};

// Rollback hook: reverse dependency order.
export const down = (pgm) => {
  // The trigger depends on both the table and the function, so it goes first;
  // DROP TABLE would take it implicitly, but naming it keeps the intent legible.
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_follow_counts ON follow;
    DROP FUNCTION IF EXISTS follow_counts_sync();
    DROP TABLE IF EXISTS follow;
  `);
};

/**
 * =============================================================================
 * 0020_feed.js — posts, comments, likes, and the counters on them
 * =============================================================================
 *
 * SOURCE OF TRUTH
 *   docs/architecture/01-data-model.md §6 (tables, verbatim) and §9 (the
 *   ix_post_* / ix_comment_* / ix_post_like_user rows of the index catalogue).
 *   The two counter triggers are written back into §6 in the same parcel.
 *
 * SPEC (read, not ported) — 1on1_sb V1__init.sql post/comment/post_like.
 *   Dropped from the donor on purpose, following the doc: `payload` JSONB
 *   (only IMAGE used it; media is a later S3 parcel), `moderation_status`,
 *   `repost_count`/`bookmark_count` (no feature behind them), `version`
 *   (JPA optimistic locking — nothing here edits a post concurrently),
 *   `comment_like`, `bookmark`, `poll_*` (no endpoints).
 *
 * WHY TRIGGERS FOR like_count / comment_count, NOT COUNT() ON READ
 *   A feed page renders 20 posts; COUNT on read is two correlated aggregates
 *   per post on every render, growing with each post's popularity. The doc
 *   already denormalises these columns and warns they drift unless maintained
 *   in the same transaction as the row they count — a trigger does exactly
 *   that for every write path (API, cascade, hand-run SQL), the same pattern
 *   as trg_follow_counts in 0010. 1on1_sb's app-level UPDATEs covered only the
 *   paths someone remembered.
 *
 * NUMBERING
 *   0020-0029 is this wave's block; 0011-0019 stay reserved for search-era
 *   work, so peers cannot collide on a number.
 * =============================================================================
 */

// One pgm.sql() literal, the house convention: diffs line-for-line with the doc.
export const up = (pgm) => {
  // Raw SQL keeps constraint/index names explicit — tests and the doc rely on them.
  pgm.sql(`
    -- =====================================================================
    -- post — one row per published item, soft-deleted via deleted_at
    -- =====================================================================
    CREATE TABLE post (
        -- UUIDv7 supplied by Node (src/db/uuidv7.js): time-ordered, so it
        -- doubles as the keyset tiebreaker after published_at.
        id                UUID PRIMARY KEY,
        -- CASCADE: a hard-deleted account takes its posts with it.
        author_id         UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- VARCHAR + CHECK, not a PG enum: values are edited with one ALTER.
        post_type         VARCHAR(12) NOT NULL,
        -- Nullable: a LINK post may have no commentary.
        body              TEXT,
        -- Required for LINK only (ck_post_link).
        link_url          TEXT,
        -- Required for CODE only (ck_post_code).
        code_language     VARCHAR(40),
        -- Reserved for reposts; no endpoint yet. SET NULL keeps a repost alive
        -- (as an orphan) when the original is hard-deleted.
        reposted_post_id  UUID        REFERENCES post(id) ON DELETE SET NULL,
        -- The API only creates PUBLIC today; the column exists so FOLLOWERS /
        -- PRIVATE need no migration, and the feed query already honours it.
        visibility        VARCHAR(12) NOT NULL DEFAULT 'PUBLIC',
        -- Denormalised; maintained ONLY by trg_post_like_count below.
        like_count        INTEGER     NOT NULL DEFAULT 0,
        -- Denormalised; maintained ONLY by trg_comment_count below.
        comment_count     INTEGER     NOT NULL DEFAULT 0,
        -- The feed's sort key. Distinct from created_at so scheduled posts can
        -- exist later without re-keying the feed.
        published_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
        -- Row-insertion time, for audit.
        created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
        -- No trigger maintains this yet (data-model §12): UPDATEs set it.
        updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
        -- Soft delete: likes/comments stay referentially intact, and every
        -- read path filters deleted_at IS NULL (the partial indexes below too).
        deleted_at        TIMESTAMPTZ,

        -- The four types the doc allows; the API creates TEXT/LINK/CODE this
        -- wave (IMAGE waits for S3 presigned upload).
        CONSTRAINT ck_post_type       CHECK (post_type IN ('TEXT','IMAGE','LINK','CODE')),
        CONSTRAINT ck_post_visibility CHECK (visibility IN ('PUBLIC','FOLLOWERS','PRIVATE')),
        -- Per-type requirements enforced by the database, not only the API.
        CONSTRAINT ck_post_link       CHECK (post_type <> 'LINK' OR link_url IS NOT NULL),
        CONSTRAINT ck_post_code       CHECK (post_type <> 'CODE'
                                        OR (body IS NOT NULL AND code_language IS NOT NULL)),
        CONSTRAINT ck_post_no_self_repost CHECK (reposted_post_id IS NULL
                                                 OR reposted_post_id <> id)
    );

    -- Profile timeline AND the per-author probe the follow-feed fans out over.
    -- id DESC is the keyset tiebreaker, so (published_at, id) < cursor is an
    -- index range scan, never a sort.
    CREATE INDEX ix_post_author ON post (author_id, published_at DESC, id DESC)
        WHERE deleted_at IS NULL;
    -- A future global/public feed page; partial keeps deleted/private rows out.
    CREATE INDEX ix_post_feed ON post (published_at DESC, id DESC)
        WHERE deleted_at IS NULL AND visibility = 'PUBLIC';

    -- =====================================================================
    -- comment — flat today; parent_comment_id reserved for replies
    -- =====================================================================
    CREATE TABLE comment (
        -- UUIDv7 from Node, as for post.
        id                UUID PRIMARY KEY,
        -- A hard-deleted post takes its comments.
        post_id           UUID        NOT NULL REFERENCES post(id)     ON DELETE CASCADE,
        -- A hard-deleted account takes its comments.
        author_id         UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- Replies: no endpoint yet; CASCADE so a removed thread root takes its replies.
        parent_comment_id UUID        REFERENCES comment(id) ON DELETE CASCADE,
        -- NOT NULL: an empty comment is not a comment.
        body              TEXT        NOT NULL,
        -- Reserved for comment likes (no table yet); stays 0.
        like_count        INTEGER     NOT NULL DEFAULT 0,
        -- Read order (oldest first) and the pagination key.
        created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
        -- Soft delete, mirroring post.
        deleted_at        TIMESTAMPTZ,

        CONSTRAINT ck_comment_self CHECK (parent_comment_id IS NULL
                                          OR parent_comment_id <> id)
    );

    -- FK index + the comments list's order, live rows only.
    CREATE INDEX ix_comment_post ON comment (post_id, created_at) WHERE deleted_at IS NULL;
    -- FK index: deleting a user must not full-scan comment.
    CREATE INDEX ix_comment_author ON comment (author_id);
    -- FK index for the self-reference; partial since most comments are top-level.
    CREATE INDEX ix_comment_parent ON comment (parent_comment_id, created_at)
        WHERE parent_comment_id IS NOT NULL;

    -- =====================================================================
    -- post_like — one row per (post, user); the PK makes double-likes impossible
    -- =====================================================================
    CREATE TABLE post_like (
        post_id    UUID        NOT NULL REFERENCES post(id)     ON DELETE CASCADE,
        user_id    UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
        -- "Posts I liked" order.
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        -- Structural idempotency: INSERT ... ON CONFLICT DO NOTHING needs no read.
        CONSTRAINT pk_post_like PRIMARY KEY (post_id, user_id)
    );
    -- FK index (user_id is not the PK prefix) + "posts I liked".
    CREATE INDEX ix_post_like_user ON post_like (user_id, created_at DESC);

    -- =====================================================================
    -- Counter triggers
    -- =====================================================================
    -- like_count: +1 per inserted like, -1 per removed like (floored at 0).
    -- An ON CONFLICT DO NOTHING that inserts nothing fires nothing, which is
    -- the like endpoint's idempotency.
    CREATE FUNCTION post_like_count_sync() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
        -- New like.
        IF TG_OP = 'INSERT' THEN
            UPDATE post SET like_count = like_count + 1 WHERE id = NEW.post_id;
            -- AFTER trigger: return value ignored.
            RETURN NULL;
        END IF;
        -- Removed like; GREATEST is a floor against pre-existing drift.
        UPDATE post SET like_count = GREATEST(like_count - 1, 0) WHERE id = OLD.post_id;
        RETURN NULL;
    END;
    $$;

    -- Per row, so a cascade removing many likes adjusts each post.
    CREATE TRIGGER trg_post_like_count
        AFTER INSERT OR DELETE ON post_like
        FOR EACH ROW EXECUTE FUNCTION post_like_count_sync();

    -- comment_count counts LIVE comments, so soft delete must move it too:
    -- insert of a live row +1, deleted_at NULL->set -1 (and back +1),
    -- hard delete of a still-live row -1.
    CREATE FUNCTION comment_count_sync() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
        -- New comment (always live in practice; checked for completeness).
        IF TG_OP = 'INSERT' THEN
            IF NEW.deleted_at IS NULL THEN
                UPDATE post SET comment_count = comment_count + 1 WHERE id = NEW.post_id;
            END IF;
            RETURN NULL;
        END IF;
        -- Soft delete or undelete: only a change in liveness matters.
        IF TG_OP = 'UPDATE' THEN
            IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
                UPDATE post SET comment_count = GREATEST(comment_count - 1, 0) WHERE id = NEW.post_id;
            ELSIF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
                UPDATE post SET comment_count = comment_count + 1 WHERE id = NEW.post_id;
            END IF;
            RETURN NULL;
        END IF;
        -- Hard delete (cascades): only a live row was being counted.
        IF OLD.deleted_at IS NULL THEN
            UPDATE post SET comment_count = GREATEST(comment_count - 1, 0) WHERE id = OLD.post_id;
        END IF;
        RETURN NULL;
    END;
    $$;

    -- UPDATE OF deleted_at: the trigger does not fire for unrelated edits.
    CREATE TRIGGER trg_comment_count
        AFTER INSERT OR UPDATE OF deleted_at OR DELETE ON comment
        FOR EACH ROW EXECUTE FUNCTION comment_count_sync();
  `);
};

// Rollback: reverse dependency order; no CASCADE, so a surprise dependent stops it.
export const down = (pgm) => {
  // Triggers and functions first, then children before parents.
  pgm.sql(`
    DROP TRIGGER IF EXISTS trg_comment_count ON comment;
    DROP TRIGGER IF EXISTS trg_post_like_count ON post_like;
    DROP FUNCTION IF EXISTS comment_count_sync();
    DROP FUNCTION IF EXISTS post_like_count_sync();
    DROP TABLE IF EXISTS post_like;
    DROP TABLE IF EXISTS comment;
    DROP TABLE IF EXISTS post;
  `);
};

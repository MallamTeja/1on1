/**
 * =============================================================================
 * 0002_identity.js — app_user and refresh_token: the auth contract, in the schema
 * =============================================================================
 *
 * SCOPE
 *   Everything CLAUDE.md's "Auth contract — decided" section needs and nothing
 *   else: local email+password accounts, additive Google linkage, and the
 *   rotating single-use refresh-token family. The social graph, content, session
 *   supply, booking, money and reputation tables (data-model §6-§8) are
 *   deliberately deferred to later migrations. They depend on nothing here
 *   except app_user, so shipping identity first unblocks the repository layer
 *   without forcing a review of fifteen tables at once.
 *
 * SOURCE OF TRUTH
 *   docs/architecture/01-data-model.md §5 (tables) and §9 (index catalogue).
 *   Three deviations from that document are marked [DEVIATION] below. Each is
 *   also written back into the doc, so the doc stays authoritative instead of
 *   quietly falling behind the schema — two workers share it as a contract.
 *
 * NO `CREATE INDEX CONCURRENTLY` HERE — AND WHY IT MATTERS LATER
 *   node-pg-migrate wraps every migration in a transaction, and
 *   `CREATE INDEX CONCURRENTLY` is illegal inside a transaction block. On an
 *   empty table a plain `CREATE INDEX` is correct and cheap, so this file uses
 *   it. The trap appears the first time somebody indexes a *populated* table in
 *   staging: a plain CREATE INDEX takes an ACCESS EXCLUSIVE lock and blocks
 *   every write for its duration. That migration must be marked
 *   non-transactional — `export const config = { transaction: false };` — and
 *   only then is CONCURRENTLY available. Do not reach for it here.
 * =============================================================================
 */

export const up = (pgm) => {
  // One `pgm.sql()` literal, per the house convention, so this file diffs
  // line-for-line against data-model §5 rather than against a JS builder API
  // where a mistyped helper argument silently changes the DDL.
  pgm.sql(`
    -- =====================================================================
    -- app_user — one row per human, whatever they authenticated with
    -- =====================================================================
    CREATE TABLE app_user (
        -- No DEFAULT: the application supplies a UUIDv7 from
        -- backend/src/db/uuidv7.js. Generating in Node means the id exists
        -- BEFORE the INSERT, so signup can build the user row and its first
        -- refresh_token row without a RETURNING round-trip in between.
        -- v7 not v4: the time-ordered high bits keep inserts landing on the
        -- rightmost B-tree page instead of scattering across the whole index.
        id                  UUID PRIMARY KEY,

        -- A handle, not a name. Registration derives one from the email
        -- local-part and retries with a numeric suffix on collision, which is
        -- what makes uq_app_user_username below load-bearing in code.
        username            VARCHAR(40)  NOT NULL,

        -- 255 is the practical RFC 5321 ceiling for a full address. Stored
        -- exactly as typed: case-insensitivity lives in an expression index,
        -- never in a second normalised column that can drift out of sync.
        email               VARCHAR(255) NOT NULL,

        -- NULLABLE on purpose: a Google-only account has no password. bcrypt
        -- emits 60 chars; 100 leaves headroom to move to a different hash
        -- prefix later without an ALTER on a large table.
        password_hash       VARCHAR(100),

        -- Which credential the account was CREATED with — for display and
        -- audit, not an authorisation input. A LOCAL user who later links
        -- Google keeps 'LOCAL' here and simply gains a google_subject.
        auth_provider       VARCHAR(16)  NOT NULL DEFAULT 'LOCAL',

        -- Google's 'sub' claim: the only identifier Google guarantees stable.
        -- Matching a returning Google user on email instead would be an account
        -- takeover primitive — addresses get reassigned, and an IdP response is
        -- attacker-influenced input. NULL on every local-only account.
        google_subject      VARCHAR(255),

        full_name           VARCHAR(120) NOT NULL,   -- shown everywhere; collected at signup so NOT NULL
        headline            VARCHAR(200),            -- optional profile tagline
        avatar_url          TEXT,                    -- an S3 URL; binary blobs are forbidden in Postgres here
        bio                 TEXT,                    -- free-form, deliberately unbounded
        location            VARCHAR(120),            -- free text; not yet a normalised place table

        -- An IANA zone name, never a numeric offset: offsets shift twice a year
        -- and this product schedules meetings across zones. Default is the
        -- launch market rather than UTC, so the common case needs no write.
        timezone            VARCHAR(64)  NOT NULL DEFAULT 'Asia/Kolkata',

        -- A boolean rather than a role table: at this size "is this user
        -- bookable" is one bit, and ix_app_user_provider indexes it partially.
        is_provider         BOOLEAN      NOT NULL DEFAULT FALSE,

        -- MODERATION state — what the platform did to this account.
        account_status      VARCHAR(16)  NOT NULL DEFAULT 'ACTIVE',

        -- [DEVIATION 1 from data-model §5 — the doc omits this column.]
        -- EMAIL-PROOF state: whether the user proved they own the address.
        -- Orthogonal to account_status, which is why it is a second column and
        -- not extra values in the first: an ACTIVE account may be UNVERIFIED,
        -- and a VERIFIED one may be SUSPENDED. Merging them makes "suspended
        -- but verified" unrepresentable.
        -- Not an invention — 1on1_sb carried this exact column and CHECK
        -- (V1__init.sql:42 and :58-59) and the port to this repo dropped it
        -- silently. Three places already depend on it: toUserResponse() in
        -- backend/src/lib/session.js, the non-optional verificationStatus in
        -- frontend/src/lib/types.ts, and the exact-key-set assertion at
        -- backend/tests/auth.test.js:69.
        -- VARCHAR(16) matches account_status rather than hugging the longest
        -- value ('UNVERIFIED', 10): varchar is variable-length in Postgres, so
        -- the declared limit costs no storage and consistency reads better.
        verification_status VARCHAR(16)  NOT NULL DEFAULT 'UNVERIFIED',

        rating_avg          NUMERIC(3,2),                   -- NULL until a first review exists; 3,2 spans 1.00-5.00
        rating_count        INTEGER      NOT NULL DEFAULT 0, -- denormalised; see the counter caveat below
        follower_count      INTEGER      NOT NULL DEFAULT 0, -- denormalised: counting rows per feed render is far worse
        following_count     INTEGER      NOT NULL DEFAULT 0, -- denormalised, same trade
        last_active_at      TIMESTAMPTZ,                     -- NULL until the first authenticated request

        -- timestamptz always, never timestamp: a naive timestamp silently means
        -- a different instant per client, and this product is multi-timezone by
        -- design (every user carries a timezone column above).
        created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
        -- CAVEAT: this DEFAULT fires on INSERT only. No trigger maintains it
        -- yet, so every UPDATE path must set it explicitly. A moddatetime
        -- trigger is the obvious fix; it is deferred, not forgotten, and is
        -- recorded as an open question in data-model §12.
        updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),

        -- A NAMED constraint, not an inline UNIQUE: backend/src/db/pgErrors.js
        -- string-matches err.constraint === 'uq_app_user_username' to decide to
        -- retry with a suffix. An auto-generated name would break that silently.
        CONSTRAINT uq_app_user_username   UNIQUE (username),

        -- UNIQUE permits many NULLs in Postgres, which is exactly what is
        -- wanted here: every local-only account has google_subject NULL and
        -- they must not collide, while two accounts can never claim one 'sub'.
        CONSTRAINT uq_app_user_google     UNIQUE (google_subject),

        -- VARCHAR + CHECK instead of a native enum type: adding a value to a PG
        -- enum is easy, but removing or reordering one requires rewriting the
        -- type and every dependency on it. A CHECK is edited with one ALTER.
        CONSTRAINT ck_app_user_provider   CHECK (auth_provider IN ('LOCAL','GOOGLE')),
        CONSTRAINT ck_app_user_status     CHECK (account_status IN
                                            ('ACTIVE','SUSPENDED','DEACTIVATED','DELETED')),

        -- [DEVIATION 1, continued] The four values the frontend union type
        -- declares. Naming the constraint matters: pgErrors.js maps CHECK
        -- violations to HTTP 400, and the name is what says which rule broke.
        CONSTRAINT ck_app_user_verification CHECK (verification_status IN
                                            ('UNVERIFIED','PENDING','VERIFIED','REJECTED')),

        -- The constraint that lets email+password and Google coexist safely.
        -- A Google user has no password_hash, a local user has no
        -- google_subject, and an account with NEITHER — unreachable by any
        -- login path, invisible dead data — cannot be created at all.
        CONSTRAINT ck_app_user_credential CHECK (password_hash IS NOT NULL
                                                 OR google_subject IS NOT NULL),

        -- Guards the denormalised average against a bad recomputation writing
        -- an impossible value; the individual review ratings are themselves 1-5.
        CONSTRAINT ck_app_user_rating     CHECK (rating_avg IS NULL
                                                 OR rating_avg BETWEEN 1.00 AND 5.00)
    );

    -- Case-insensitive email uniqueness AND the login lookup, in one object.
    -- The rejected alternative is 1on1_sb's denormalised email_normalized
    -- column (V1__init.sql:30): it works until one code path updates email
    -- without recomputing it, and nothing in the database prevents that. An
    -- expression index cannot drift — Postgres recomputes LOWER(email) on every
    -- write. One column, one truth.
    -- The NAME is load-bearing: pgErrors.js maps this exact string to HTTP 409.
    -- A unique-index violation reports the INDEX name in err.constraint, so an
    -- index rather than a table constraint is fine as long as the name matches.
    CREATE UNIQUE INDEX uq_app_user_email_lower ON app_user (LOWER(email));

    -- Fuzzy people search. A B-tree cannot serve full_name ILIKE '%teja%' —
    -- a leading wildcard leaves no prefix to descend on — so a trigram GIN is
    -- the only index type that answers it. Needs pg_trgm from migration 0001.
    CREATE INDEX ix_app_user_name_trgm ON app_user USING gin (full_name gin_trgm_ops);

    -- Discover browses providers, a small fraction of all users. The partial
    -- predicate keeps every non-provider row out of the index entirely, which
    -- is what makes it far smaller than an index on the boolean itself.
    -- CAVEAT: keying on (id) alone means this cannot also serve an ORDER BY, so
    -- a ranked provider list still sorts in memory. Widening it to carry
    -- rating_avg or last_active_at is recorded as an open question in §12 —
    -- left as the doc specifies here rather than redesigned on a guess, because
    -- the Discover query that would settle it has not been written yet.
    CREATE INDEX ix_app_user_provider ON app_user (id) WHERE is_provider;

    -- =====================================================================
    -- refresh_token — rotating, single-use, revocable, family-scoped
    -- =====================================================================
    CREATE TABLE refresh_token (
        id             UUID PRIMARY KEY,   -- app-generated UUIDv7, same reasoning as app_user.id

        -- ON DELETE CASCADE: deleting a user must not leave live credentials
        -- behind. This is the one FK in the table where cascade is unambiguous.
        user_id        UUID        NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,

        -- SHA-256 hex of the token, NEVER the raw token: a database leak then
        -- yields nothing usable, because an attacker cannot invert the hash
        -- into the value a client must actually present.
        -- Always exactly 64 chars, so CHAR(64) rather than VARCHAR(64). Note
        -- CHAR is bpchar, whose comparison semantics are blank-padded; that is
        -- harmless here because hashRefreshToken() always emits 64 hex chars,
        -- but callers should bind the parameter as $1::char(64) so the planner
        -- sees a bpchar operand and uses uq_refresh_token_hash.
        token_hash     CHAR(64)    NOT NULL,

        -- Survives rotation and identifies one login session. This is what
        -- makes reuse detection expressible: presenting an already-revoked
        -- token means it was stolen and replayed, so the whole family is
        -- revoked rather than the single row. A flat per-token list could not
        -- represent that relationship at all.
        -- DO NOT DELETE THIS AS DEAD SCHEMA. As of 2026-09-09 the application
        -- cannot reach it: saveRefreshToken(userId, hash, expiresAt) has no
        -- parameter to carry a family, so every token necessarily starts its
        -- own family and revoke-the-family cannot fire yet. That is a WIRING
        -- GAP in the repository signature, not a mistake in the schema. A
        -- column the design needs and the code has not reached yet is correct;
        -- a column deleted because it looked unused is how a security feature
        -- quietly disappears — and this one is the response to a token theft.
        family_id      UUID        NOT NULL,

        issued_at      TIMESTAMPTZ NOT NULL DEFAULT now(),  -- when this row was minted
        expires_at     TIMESTAMPTZ NOT NULL,                -- absolute deadline; no DEFAULT, the app owns the TTL

        -- NULL means live. Set when the token is redeemed (single-use) or on
        -- logout. Rows are revoked, never deleted on redemption: a replayed
        -- token must still FIND its row so it can trigger family revocation.
        -- Deleting on redemption would make a replay indistinguishable from a
        -- random miss, which is precisely the signal we need.
        revoked_at     TIMESTAMPTZ,

        -- Points at the successor minted by the rotation that revoked this row,
        -- turning a family into a walkable chain for audit and forensics.
        -- ON DELETE SET NULL so purging an expired ancestor can never
        -- cascade-delete a live descendant.
        -- Same status as family_id above: unreachable from the current
        -- repository signature and deliberately kept. See that comment.
        replaced_by_id UUID        REFERENCES refresh_token(id) ON DELETE SET NULL,

        user_agent     TEXT,       -- free-form client string for a future "your sessions" screen
        ip_address     INET,       -- INET not TEXT: it validates the value and stores v4/v6 compactly

        -- Makes token_hash address exactly one row, so the rotation statement
        -- can target it by value, and gives that lookup an index.
        -- BE PRECISE ABOUT WHAT STOPS A REPLAY, because it is easy to credit
        -- the wrong mechanism: it is the CONDITIONAL PREDICATE, not this
        -- constraint and not statement fusion. Rotation is
        --   UPDATE refresh_token SET revoked_at = now()
        --    WHERE token_hash = $1 AND revoked_at IS NULL RETURNING ...
        -- Under READ COMMITTED two concurrent redemptions of one token
        -- serialise on the row lock; when the winner commits, the loser
        -- re-evaluates its WHERE against the new row version, sees revoked_at
        -- is no longer NULL, and matches zero rows. The "AND revoked_at IS
        -- NULL" predicate is the whole guarantee. (Backticks are avoided in
        -- these comments on purpose: this SQL lives inside a JS template
        -- literal, so one stray backtick terminates it and the file stops
        -- parsing.) Fusing the successor INSERT into the same
        -- statement via a CTE is still worth doing, but it buys ATOMICITY of
        -- the pair — no window where the old token is dead and the new one was
        -- never issued — which is availability, not security.
        -- What is genuinely unsafe is splitting the check from the write:
        -- a SELECT followed by a separate UPDATE reopens the replay hole that
        -- the in-memory store avoided only by accident of Node's single thread
        -- never yielding between the get and the delete.
        CONSTRAINT uq_refresh_token_hash   UNIQUE (token_hash),

        -- A token expiring before it is issued is a clock skew or code bug.
        -- Catching it at write time beats debugging it at refresh time, when
        -- the symptom is an unexplained logout.
        CONSTRAINT ck_refresh_token_window CHECK (expires_at > issued_at)
    );

    -- FK index on user_id. Postgres does NOT create these automatically the way
    -- MySQL does; without it, deleting an app_user sequentially scans
    -- refresh_token WHILE HOLDING LOCKS. Doubles as the "log out everywhere"
    -- lookup. Partial on revoked_at IS NULL because revoked rows are retained
    -- for replay detection but are never the target of either query.
    CREATE INDEX ix_refresh_token_user ON refresh_token (user_id) WHERE revoked_at IS NULL;

    -- [DEVIATION 2 from data-model §9 — not in the index catalogue.]
    -- Family-wide revocation is a documented core operation in §5 ("log out
    -- everywhere revokes the family_id"; reuse detection "revokes the entire
    -- family_id"), but the catalogue lists no index on family_id. Without one,
    -- UPDATE refresh_token SET revoked_at = now() WHERE family_id = $1
    -- sequentially scans the table on the hottest security path in the system —
    -- the response to a token theft. Partial for the same reason as above:
    -- already-revoked rows are never re-revoked.
    CREATE INDEX ix_refresh_token_family ON refresh_token (family_id) WHERE revoked_at IS NULL;

    -- [DEVIATION 3 from data-model §9 — not in the index catalogue.]
    -- FK index on the self-reference. §9's own stated principle is "every FK
    -- child column indexed"; this one was missed against its own rule. It is
    -- not theoretical: the expiry sweep
    -- (DELETE FROM refresh_token WHERE expires_at < now()) deletes ancestor
    -- rows, and each delete must locate the rows whose replaced_by_id points at
    -- the victim in order to apply ON DELETE SET NULL. Unindexed, that is a
    -- full scan per deleted row. Partial because the newest token in every
    -- family has replaced_by_id NULL, and a NULL can never match the lookup.
    CREATE INDEX ix_refresh_token_replaced_by ON refresh_token (replaced_by_id)
        WHERE replaced_by_id IS NOT NULL;
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    -- Reverse dependency order: refresh_token holds an FK to app_user, so it
    -- must be dropped first or the statement fails.
    -- No CASCADE, deliberately. RESTRICT is the default and it is the safe one:
    -- if a later migration added something referencing app_user, this rollback
    -- should stop and say so rather than silently demolish it and report
    -- success. A rollback that lies is worse than one that fails.
    -- Indexes and constraints are owned by their tables and disappear with
    -- them, so dropping each by name would be noise that drifts out of date.
    DROP TABLE IF EXISTS refresh_token;
    DROP TABLE IF EXISTS app_user;
  `);
};

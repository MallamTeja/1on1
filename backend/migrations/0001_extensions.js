/**
 * =============================================================================
 * 0001_extensions.js — PostgreSQL extensions every later migration depends on
 * =============================================================================
 *
 * WHY THIS IS ITS OWN MIGRATION
 *   An extension is *database*-scoped, not table-scoped. If `btree_gist` were
 *   created inside the booking migration that needs it, rolling that migration
 *   back would drop the extension out from under the availability constraints
 *   in another migration that also depends on it. Separating them makes each
 *   `down` reverse exactly what its `up` created — the property that lets the
 *   up/down/up cycle be trusted.
 *
 * WHY NUMERIC FILENAME PREFIXES RATHER THAN TIMESTAMPS
 *   `node-pg-migrate` orders migrations by filename and defaults to timestamps.
 *   Timestamps exist to stop two developers minting colliding names on separate
 *   branches. This schema has a single writer and is ported section-by-section
 *   from docs/architecture/01-data-model.md, so a readable zero-padded sequence
 *   that maps onto the doc's order is worth more than collision-proofing we do
 *   not need.
 *
 * TRANSACTIONS
 *   `node-pg-migrate` wraps each migration in a transaction, and PostgreSQL
 *   supports transactional DDL, so a failure here rolls the whole file back.
 *   This is also why no migration in this project may use
 *   `CREATE INDEX CONCURRENTLY` — that statement is illegal inside a
 *   transaction block. See the note in 0002.
 *
 * Source of truth: docs/architecture/01-data-model.md §4.
 * =============================================================================
 */

// `up` is what `pnpm --filter 1on1-backend run migrate:up` executes; CI runs it
// on every deploy, so it must be idempotent-safe against a database that may
// already have these extensions from a manual bootstrap.
export const up = (pgm) => {
  // One `pgm.sql()` template literal per migration is the house convention: the
  // SQL then diffs line-for-line against the data-model doc. Re-encoding it into
  // node-pg-migrate's JS builder API (`pgm.createExtension(...)`) would hide a
  // typo behind a helper and make doc-vs-schema review a translation exercise.
  pgm.sql(`
    -- btree_gist teaches a GiST index how to handle scalar equality, i.e. the
    -- \`provider_id WITH =\` operand of the booking-overlap EXCLUDE constraints.
    -- Core GiST cannot do equality on a uuid, so without this extension every
    -- exclusion constraint in data-model §7.1 fails at CREATE time. It is a hard
    -- prerequisite, not an optimisation, and it lands in 0001 — long before the
    -- booking tables — because discovering it missing in staging costs a deploy.
    CREATE EXTENSION IF NOT EXISTS btree_gist;

    -- pg_trgm backs ix_app_user_name_trgm, created in the very next migration.
    -- A B-tree cannot serve \`full_name ILIKE '%teja%'\`: the leading wildcard
    -- means there is no common prefix to descend on. Trigram GIN is the only
    -- index type that answers substring search, so people-search needs this.
    CREATE EXTENSION IF NOT EXISTS pg_trgm;

    -- unaccent folds "Ramírez" onto "Ramirez" so search is diacritic-insensitive.
    -- Nothing indexes it yet — it is installed now because all three extensions
    -- are *trusted* (PostgreSQL 13+), meaning the database owner can install
    -- them without superuser rights. Doing all three under one privileged
    -- moment avoids a later migration failing on a permission we no longer have.
    CREATE EXTENSION IF NOT EXISTS unaccent;

    -- DELIBERATELY ABSENT: pgcrypto. 1on1_sb installed it for exactly one
    -- reason — \`DEFAULT gen_random_uuid()\`, a UUIDv4. 1on1 generates UUIDv7 in
    -- Node (backend/src/db/uuidv7.js) so the application knows an id before the
    -- INSERT and can build related rows without a round-trip. With no caller
    -- left, installing pgcrypto would be attack surface bought for nothing.
    -- See data-model §3 and §4.
  `);
};

// `down` exists so this migration is not a one-way door. A migration that cannot
// roll back can only be undone by restoring a backup, which is not a thing you
// want to discover during an incident.
export const down = (pgm) => {
  pgm.sql(`
    -- Reverse order of creation, so a dependency is never dropped before the
    -- thing that depends on it.
    -- No CASCADE, deliberately: if a later migration left an index or constraint
    -- depending on one of these, the default RESTRICT makes this rollback fail
    -- loudly. CASCADE would silently drop that dependent object and report
    -- success, leaving a database that still *looks* migrated but no longer
    -- enforces the booking-overlap guarantee. A noisy failure is the safe one.
    DROP EXTENSION IF EXISTS unaccent;
    DROP EXTENSION IF EXISTS pg_trgm;
    DROP EXTENSION IF EXISTS btree_gist;
  `);
};

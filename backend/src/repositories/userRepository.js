/**
 * =============================================================================
 * backend/src/repositories/userRepository.js — which store the app talks to
 * =============================================================================
 *
 * This file no longer CONTAINS a store. It picks one:
 *
 *   ./userRepository.pg.js      real PostgreSQL. What production runs.
 *   ./userRepository.memory.js  two Maps on the heap. A test double, and the
 *                               reason `pnpm test` still passes on a fresh
 *                               clone with no database anywhere.
 *
 * Everything else in the app keeps importing THIS path and is unaware there is
 * a choice — routes/auth.js, routes/googleAuth.js and lib/session.js changed
 * zero lines when PostgreSQL landed. That is the repository seam paying out,
 * and keeping the selection here rather than in server.js is what preserves it:
 * a caller that had to know which implementation it was talking to would be a
 * caller the seam had already failed.
 *
 * =============================================================================
 * HOW THE CHOICE IS MADE
 * =============================================================================
 *
 *   USER_REPOSITORY=pg       force PostgreSQL
 *   USER_REPOSITORY=memory   force the in-memory double
 *   (unset)                  'pg' when NODE_ENV=production, else 'memory'
 *
 * WHY THE DEFAULT FLIPS ON NODE_ENV RATHER THAN ON "IS DATABASE_URL SET?"
 *   Presence-of-a-URL sounds more helpful and is a trap. DATABASE_URL is
 *   inherited wholesale from the shell, and src/config/loadEnv.js also fills it
 *   in from the repo-root .env — so the moment any developer configures a
 *   database for anything, every test run on that machine would silently switch
 *   stores, and the suite would behave differently for them than in CI. An
 *   environment name is a statement of intent; a connection string is not.
 *
 *   The consequence is deliberate and is the safe direction: a production boot
 *   with no explicit setting loads PostgreSQL, and a production boot that has
 *   been explicitly told `memory` refuses to start at all (see the guard at the
 *   bottom of userRepository.memory.js). There is no configuration in which
 *   production quietly gets a store that forgets its users.
 *
 * =============================================================================
 * WHY TOP-LEVEL AWAIT, AND WHY IT MUST NOT BE "TIDIED" INTO LAZY LOADING
 * =============================================================================
 *   `await import()` at module scope is unusual enough to attract a refactor
 *   into something that resolves on first use. Do not do it. The in-memory
 *   double throws AT MODULE SCOPE when NODE_ENV=production, and that throw is
 *   only useful if it happens while the module graph is still evaluating —
 *   i.e. before server.js reaches app.listen().
 *
 *   With top-level await, the rejected import rejects this module, which fails
 *   the whole graph: Node prints the error and exits non-zero, and nothing ever
 *   binds a port. With lazy loading the server would boot happily and die on
 *   the first person who tried to sign in. tests/security.test.js asserts the
 *   first behaviour by requiring the process to EXIT rather than time out, so
 *   a lazy version fails that test — but it would fail it with "the server
 *   started in production mode", which does not obviously point back here.
 *
 *   For the same reason there is no try/catch around the import. Swallowing
 *   that rejection is precisely the bug the guard exists to prevent.
 *
 * WHY EXPLICIT RE-EXPORTS RATHER THAN `export * from`
 *   `export *` cannot be conditional — the specifier has to be a static string,
 *   which is the one thing this file needs to vary. Listing the eight bindings
 *   by hand also documents the interface in the place a reader looks for it,
 *   and makes an implementation that forgets a function fail loudly at import
 *   with "does not provide an export named X" rather than at 3am with
 *   "users.findByGoogleId is not a function".
 * =============================================================================
 */

/**
 * Resolved once, at import. Reading process.env here rather than through
 * config/env.js is deliberate: env.js is imported by pool.js, and routing this
 * decision through it would create an import cycle between the config layer and
 * the data layer for the sake of one string.
 */
const selection = process.env.USER_REPOSITORY?.trim().toLowerCase()
  // The default. See the long note above for why this keys off NODE_ENV and
  // not off whether a connection string happens to be present.
  || (process.env.NODE_ENV === 'production' ? 'pg' : 'memory');

/**
 * Reject an unrecognised value instead of falling back to something plausible.
 * A typo like USER_REPOSITORY=postgres silently selecting the in-memory double
 * is the exact class of failure this whole file exists to make impossible — in
 * production it would boot fine and lose every account on the next restart.
 */
if (selection !== 'pg' && selection !== 'memory') {
  throw new Error(
    `USER_REPOSITORY must be "pg" or "memory", got "${process.env.USER_REPOSITORY}". ` +
      'Leave it unset to get "pg" in production and "memory" everywhere else.'
  );
}

/**
 * The one dynamic import. Its rejection is intentionally uncaught — see above.
 *
 * The ternary keeps both specifiers as string literals, so a bundler or a
 * static analyser can still see both files are reachable; building the path by
 * concatenation would hide them and is a common way to break a deploy that
 * tree-shakes.
 */
const implementation = await (selection === 'pg'
  ? import('./userRepository.pg.js')
  : import('./userRepository.memory.js'));

/* -------------------------------------------------------------------------- */
/* The interface. Both implementations provide exactly these eight.            */
/* -------------------------------------------------------------------------- */

/** findById(id) -> user | null */
export const findById = implementation.findById;

/** findByEmail(email) -> user | null. The caller lowercases; both stores also
 *  compare case-insensitively, so neither is the only thing standing between a
 *  mixed-case address and a duplicate account. */
export const findByEmail = implementation.findByEmail;

/** findByGoogleId(sub) -> user | null. Google's `sub` claim, never an email. */
export const findByGoogleId = implementation.findByGoogleId;

/** createUser(input) -> user. Throws a 409 HttpError if the email is taken. */
export const createUser = implementation.createUser;

/** linkGoogleAccount(id, sub, patch) -> user | null. May upgrade verification
 *  to VERIFIED; must never downgrade it. */
export const linkGoogleAccount = implementation.linkGoogleAccount;

/** saveRefreshToken(userId, sha256Hash, expiresAtIso). The HASH, never the
 *  token — the raw value exists only inside the HTTP-only cookie. */
export const saveRefreshToken = implementation.saveRefreshToken;

/** consumeRefreshToken(hash) -> { userId } | null. SINGLE USE: reading a token
 *  spends it, atomically, or the whole rotation design is decorative. */
export const consumeRefreshToken = implementation.consumeRefreshToken;

/** rotateRefreshToken(oldHash, newHash, expiresAtIso) -> { userId } | null.
 *  Spend + issue successor in one step (one SQL statement under pg). This is
 *  what POST /refresh uses; consumeRefreshToken stays for logout. */
export const rotateRefreshToken = implementation.rotateRefreshToken;

/** revokeRefreshTokensForUser(userId). Sign out everywhere. */
export const revokeRefreshTokensForUser = implementation.revokeRefreshTokensForUser;

/**
 * Which implementation is live, for the boot summary and for tests that assert
 * the selection rather than infer it from behaviour.
 *
 * NOT part of the persistence interface, and deliberately not something any
 * route may branch on: the moment a caller writes `if (activeRepository ===
 * 'memory')` the seam is broken and the two stores are free to diverge. It is
 * for logging and for tests, and both of those observe rather than decide.
 */
export const activeRepository = selection;

/**
 * rotateRefreshToken() IS re-exported (above) — reversed on 2026-12-01.
 *
 * It was once pg-only, so POST /refresh used consumeRefreshToken() followed by
 * a separate saveRefreshToken(). That stayed replay-safe but lost family_id
 * lineage on every rotation and left a crash window with neither token valid.
 * The double now implements it too, so the route can call the fused version
 * without ever hitting `undefined` under the memory store.
 */

/**
 * =============================================================================
 * backend/src/repositories/userRepository.memory.js — the IN-MEMORY TEST DOUBLE
 * =============================================================================
 *
 * !! THIS IS NO LONGER THE PRODUCTION STORE. !!
 *
 *   Until 2026-09-09 this file WAS the only implementation, and it lived at
 *   ./userRepository.js. The real one is now ./userRepository.pg.js, and
 *   ./userRepository.js is a selector that loads one or the other. This file
 *   survives on purpose rather than being deleted, because a fast, dependency
 *   free double is what keeps `pnpm test` green on a fresh clone with nothing
 *   installed but Node — which is the first command a reviewer runs and the one
 *   CI runs. Deleting it would have made every one of the 87 existing tests
 *   require a running, migrated PostgreSQL.
 *
 * WHY IT MUST NEVER BE THE THING THAT SHIPS
 *   Every user and every session here lives in two plain JavaScript Maps on the
 *   heap. That means:
 *
 *     * ALL DATA IS LOST ON RESTART. nodemon restarts on every save, so you
 *       will be logged out and your test account will be gone several times a
 *       minute while developing. That is expected, not a bug.
 *     * IT DOES NOT WORK ON MORE THAN ONE INSTANCE. Two Node processes behind a
 *       load balancer would each have their own separate set of users.
 *     * IT IS NOT BOUNDED. Nothing is ever evicted, so it leaks memory forever.
 *
 *   Deploying this would mean an app where accounts silently vanish. The guard
 *   at the bottom of this file throws if NODE_ENV is "production", so it cannot
 *   ship by accident. tests/security.test.js asserts that guard fires — keep
 *   both the guard and its exact message, they are a tested contract.
 *
 * WHY THE SEAM EXISTED AT ALL — AND WHAT IT BOUGHT
 *   When this was written the database was genuinely not chosen. Rather than
 *   block auth on a pending infrastructure decision, every persistence call in
 *   the app was routed through the function signatures below and through
 *   nothing else: no route, service or middleware constructs a query, knows a
 *   table name, or imports a driver. That is the REPOSITORY PATTERN, and
 *   2026-09-09 is the day it paid out — swapping in PostgreSQL changed ZERO
 *   lines in routes/auth.js, routes/googleAuth.js and lib/session.js.
 *
 * THE INTERFACE BOTH IMPLEMENTATIONS PROVIDE
 *   findById(id)                       -> user | null
 *   findByEmail(email)                 -> user | null    (email is pre-lowercased)
 *   findByGoogleId(googleId)           -> user | null
 *   createUser(input)                  -> user
 *   linkGoogleAccount(id, googleId, p) -> user | null
 *   saveRefreshToken(userId, hash, expiresAt)
 *   consumeRefreshToken(hash)          -> { userId } | null   (SINGLE USE)
 *   revokeRefreshTokensForUser(id)
 *
 * WHERE THE BEHAVIOURAL CONTRACT IS PINNED
 *   This double and the SQL implementation must be indistinguishable through
 *   the HTTP API. tests/repositoryParity.test.js runs the same assertions
 *   against both, so a divergence fails a test rather than surfacing in
 *   production as an inexplicable logout.
 * =============================================================================
 */
import crypto from 'crypto';

/** userId -> user record. */
const usersById = new Map();
/** lowercased email -> userId. A stand-in for a unique index on email. */
const userIdByEmail = new Map();
/** Google's stable subject id -> userId. Stand-in for a unique index on googleId. */
const userIdByGoogleId = new Map();
/** sha256(refresh token) -> { userId, expiresAt }. Never the raw token. */
const refreshTokensByHash = new Map();

/**
 * Records are cloned on the way out so a caller cannot reach into the store and
 * mutate it by accident — `user.email = 'x'` in a route would otherwise
 * silently corrupt the "database". A real driver gives you a detached row for
 * free; the in-memory version has to do it by hand, and skipping it would let
 * bugs hide here that would not reproduce once a real DB is wired in.
 */
function detach(user) {
  return user ? { ...user } : null;
}

export async function findById(id) {
  return detach(usersById.get(id));
}

export async function findByEmail(email) {
  const id = userIdByEmail.get(email);
  return id ? detach(usersById.get(id)) : null;
}

export async function findByGoogleId(googleId) {
  const id = userIdByGoogleId.get(googleId);
  return id ? detach(usersById.get(id)) : null;
}

/**
 * The frontend's UserResponse type requires a `username`, but the registration
 * form only collects fullName / email / password — so one has to be derived.
 * Local part of the email, stripped to a safe character set, with a numeric
 * suffix on collision.
 *
 * The loop is a placeholder for a real uniqueness strategy: against a real DB
 * this must be an INSERT against a unique index with a retry on violation, not
 * a check-then-write, because between the check and the write another request
 * can take the name. That race cannot happen here (single-threaded, no await
 * inside the loop) which is exactly why it is worth flagging now.
 */
function deriveUsername(email) {
  const base = email.split('@')[0].replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 30) || 'user';
  let candidate = base;
  let suffix = 1;
  while ([...usersById.values()].some((user) => user.username === candidate)) {
    candidate = `${base}${suffix++}`;
  }
  return candidate;
}

/**
 * @param {object} input
 * @param {string}      input.email        already lowercased by the caller
 * @param {string}      input.fullName
 * @param {string|null} input.passwordHash null for a Google-only account
 * @param {string|null} input.googleId
 * @param {'LOCAL'|'GOOGLE'}  input.authProvider
 * @param {'UNVERIFIED'|'PENDING'|'VERIFIED'|'REJECTED'} input.verificationStatus
 */
export async function createUser(input) {
  const user = {
    id: crypto.randomUUID(),
    email: input.email,
    username: deriveUsername(input.email),
    fullName: input.fullName,
    /**
     * NULLABLE ON PURPOSE. A user who only ever signed in with Google has no
     * password, and that must be representable — the alternative (inventing a
     * random password) creates an account nobody can ever recover by email.
     * Every read of this field has to handle null; see routes/auth.js login.
     */
    passwordHash: input.passwordHash ?? null,
    googleId: input.googleId ?? null,
    /**
     * Which credential CREATED the account. It stays put when a second method
     * is linked later, because it is provenance, not a list of what works — a
     * LOCAL account that links Google can then sign in either way. The frontend
     * type (AuthProvider in frontend/src/lib/types.ts) only allows one value,
     * which is why `googleId` above is the real "can they use Google?" test.
     */
    authProvider: input.authProvider,
    verificationStatus: input.verificationStatus ?? 'UNVERIFIED',
    createdAt: new Date().toISOString(),
  };

  usersById.set(user.id, user);
  userIdByEmail.set(user.email, user.id);
  if (user.googleId) userIdByGoogleId.set(user.googleId, user.id);

  return detach(user);
}

/** Attach a Google identity to an account that already exists. */
export async function linkGoogleAccount(userId, googleId, patch = {}) {
  const user = usersById.get(userId);
  if (!user) return null;

  user.googleId = googleId;
  // Google having verified the address is the only email verification this app
  // currently has, so a link is allowed to upgrade the status — but never to
  // downgrade one that is already VERIFIED.
  if (patch.verificationStatus === 'VERIFIED') user.verificationStatus = 'VERIFIED';
  userIdByGoogleId.set(googleId, userId);

  return detach(user);
}

export async function saveRefreshToken(userId, tokenHash, expiresAt) {
  refreshTokensByHash.set(tokenHash, { userId, expiresAt });
}

/**
 * Look up a refresh token AND invalidate it in the same step — the token is
 * single-use, so reading it must consume it.
 *
 * The delete happens before the expiry check on purpose: an expired token is
 * dead either way, and leaving it in the map would just accumulate garbage.
 *
 * A real implementation must make this ATOMIC (a conditional delete, or
 * `DELETE ... RETURNING` in SQL). If two requests can both read the same token
 * before either deletes it, "single use" is not enforced and a stolen refresh
 * cookie can be replayed alongside the legitimate one — which is the exact
 * attack rotation is meant to stop.
 */
export async function consumeRefreshToken(tokenHash) {
  const record = refreshTokensByHash.get(tokenHash);
  if (!record) return null;

  refreshTokensByHash.delete(tokenHash);
  if (new Date(record.expiresAt).getTime() < Date.now()) return null;

  return { userId: record.userId };
}

/**
 * Spend a refresh token and store its successor as one step — the double's
 * twin of the fused CTE in ./userRepository.pg.js, so routes/auth.js can call
 * one function whichever store is live.
 *
 * Atomic only because the body never awaits: Node runs it to completion on one
 * thread, so no second request can read `oldHash` between the get and the
 * delete. Adding an `await` anywhere in here reopens the replay hole.
 */
export async function rotateRefreshToken(oldHash, newHash, expiresAt) {
  // Same lookup consumeRefreshToken() does; unknown or already-spent -> lost.
  const record = refreshTokensByHash.get(oldHash);
  // Null tells the route "signed out", identical to the pg zero-row case.
  if (!record) return null;

  // Spend before the expiry check, as consumeRefreshToken() does, so a dead
  // token does not linger in the map as garbage.
  refreshTokensByHash.delete(oldHash);
  // Expired tokens must not mint a successor, matching `expires_at > now()`.
  if (new Date(record.expiresAt).getTime() < Date.now()) return null;

  // The successor inherits the user; written in the same tick as the delete,
  // so there is no window where the user holds neither token.
  refreshTokensByHash.set(newHash, { userId: record.userId, expiresAt });
  // Same return shape as the pg implementation, so callers cannot tell them apart.
  return { userId: record.userId };
}

/** Sign out everywhere: drop every outstanding session for this user. */
export async function revokeRefreshTokensForUser(userId) {
  for (const [hash, record] of refreshTokensByHash) {
    if (record.userId === userId) refreshTokensByHash.delete(hash);
  }
}

/**
 * The guard promised in the header. Reaching this module in production is a
 * configuration mistake serious enough to refuse to boot over — a silent
 * fallback to a store that forgets every account is far worse than a crash on
 * startup that names the problem.
 *
 * It fires at MODULE SCOPE rather than inside each function, so the failure
 * lands at boot on the deploy that misconfigured it, not hours later on the
 * first user who tries to sign in.
 *
 * THE WORDING IS A TESTED CONTRACT. tests/security.test.js matches
 * /in-memory store cannot run in production/ against the child process's
 * stderr; rephrasing that clause turns a caught misconfiguration into a silent
 * one. The second sentence is free to change and has — it used to say the
 * database was unchosen, which stopped being true on 2026-09-08.
 */
if (process.env.NODE_ENV === 'production') {
  throw new Error(
    'userRepository: the in-memory store cannot run in production. ' +
      'Set USER_REPOSITORY=pg (or leave it unset, which defaults to pg in production) ' +
      'so ./userRepository.pg.js is loaded instead.'
  );
}

/**
 * Every stored user, detached. Added 2026-12-01 by peer 2 (wave 2, granted by
 * the orch) for ONE caller: profileRepository.memory.js's search double, which
 * needs to scan all accounts the way pg scans app_user and has no other way to
 * reach these private Maps. Deliberately NOT on the userRepository.js facade or
 * the pg store — production search is SQL in profileRepository.pg.js, so a
 * facade-level "list every user" would be an unbounded query nothing should call.
 */
export async function listUsers() {
  // Copies, never the live records — same reason every finder above detaches.
  return [...usersById.values()].map(detach);
}

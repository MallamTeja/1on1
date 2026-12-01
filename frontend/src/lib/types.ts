/**
 * Wire shapes, mirrored from the Node/Express API so the client and server
 * agree. This is the *auth subset* only — the shapes the login/register/refresh
 * flow needs. More DTOs get added here as features land; nothing goes in before
 * something imports it, so this file can't rot ahead of the backend.
 *
 *   AuthResponse   the login/register/refresh body. `user` is the one place the
 *                  client learns who is actually signed in, so it must be read
 *                  from here rather than assumed or cached from an earlier
 *                  session.
 *   UserResponse   the signed-in account itself.
 *
 * `T | null` versus `field?: T` is a real distinction: `T | null` means the
 * server declares the field and may send null (the key is always present),
 * `field?: T` means it may not arrive at all. Test with loose `!= null` rather
 * than `!== null` — that is the check that holds whichever shape shows up.
 */

// Which credential CREATED the account — provenance, not capability. The
// backend keeps this fixed when a Google identity is linked to an existing
// LOCAL account (backend/src/repositories/userRepository.js), so branching UI
// on this value to decide "can they use Google?" is wrong for linked accounts;
// the presence of a googleId is that test, and it is not exposed here.
export type AuthProvider = "LOCAL" | "GOOGLE";
// All four members are backend-asserted rather than aspirational:
// backend/tests/auth.test.js pins the exact key set of the user response by
// deepEqual, and the repository declares these same four values. Adding a
// fifth here without the server, or dropping one, desynchronises client and
// server with NO compile error on either side — this union is the contract.
//
// Orthogonal to account moderation state: this is email-proof, not standing.
export type VerificationStatus =
  | "UNVERIFIED"
  | "PENDING"
  | "VERIFIED"
  | "REJECTED";

/**
 * The signed-in account itself — narrower than a public profile.
 *
 * A `type`, not an `interface`, on purpose: interfaces are open to declaration
 * merging, so a stray re-declaration anywhere in the project could quietly
 * widen a wire contract the backend test pins shut. A type alias cannot be
 * reopened.
 *
 * Every field below is non-optional, and that non-optionality IS the contract —
 * the server is proven to send all six keys, so marking any of them `?` would
 * both force pointless null checks and imply the server might omit it.
 */
export type UserResponse = {
  // Server-minted UUID. The only stable handle for a user; email and username
  // can both change, so nothing else may be used as a key.
  id: string;
  // Derived server-side from the email's local part, because registration only
  // collects fullName/email/password and never asks for a handle.
  username: string;
  // Pre-lowercased by the server, which treats it as the unique index. Compare
  // case-sensitively here at your peril.
  email: string;
  // Display name as typed by the user — not split into given/family, because
  // that split does not survive contact with real names.
  fullName: string;
  authProvider: AuthProvider;
  // Non-nullable because the server defaults it to UNVERIFIED at creation.
  // There is no "unknown" state to model, so a UI branch for one would be
  // unreachable code.
  verificationStatus: VerificationStatus;
};

/**
 * Login/register/refresh response body. The refresh token never appears here.
 *
 * One shape shared by all three endpoints, deliberately: it gives the client
 * exactly one code path for starting a session. Three per-endpoint types would
 * let the three drift, and the drift would land in whichever one is exercised
 * least — refresh, the one that runs on every page load.
 */
export type AuthResponse = {
  // Required, so a response missing it is a type error at the boundary rather
  // than a literal "Bearer undefined" header on the next request.
  accessToken: string;
  // Typed `string`, not the literal "Bearer", even though the server always
  // sends "Bearer" and lib/api.ts hardcodes that scheme when building the
  // header. The looseness is currently unenforced: a non-Bearer scheme would
  // typecheck here and then be ignored downstream. Tighten to a literal union
  // if a second scheme ever appears.
  tokenType: string;
  // SECONDS, not milliseconds — the name carries the unit because that is the
  // whole comment. Nothing reads this yet; the first proactive-refresh timer
  // that assumes milliseconds will fire a thousand times too late, by which
  // point the token is long dead.
  expiresInSeconds: number;
  // Required, which is what makes "read the signed-in user from THIS response"
  // an enforceable rule rather than a convention someone can forget.
  user: UserResponse;
};

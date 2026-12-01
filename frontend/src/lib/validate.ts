/**
 * Client-side validation, mirroring the Node API's request validation so the
 * two never disagree about what is acceptable.
 *
 *   POST /api/auth/register
 *     email     required, email-shaped, max 255
 *     password  required, min 8, max 100
 *     fullName  required, max 120
 *
 *   POST /api/auth/login
 *     email     required, email-shaped
 *     password  required            <- deliberately no minimum
 *
 * The server stays the authority; this only spares the user a round trip.
 *
 * Every function here returns a MESSAGE or undefined rather than a boolean,
 * because a boolean would force the copy to live at the call site — and then
 * the same failure would be worded differently on Login and on Register.
 */
// `as const` is load-bearing, not decoration. It freezes these to literal
// types, so a field's `maxLength` and the interpolated message below are
// provably the same number as the server's rule. Without it they widen to
// `number` and any reassignment typechecks — which is how a form's cap and its
// error text drift apart and start contradicting each other.
export const LIMITS = {
  // The practical column width for an email, and the server's cap.
  emailMax: 255,
  // Applies to a password being CHOSEN only. It must never be applied at
  // login — see validateExistingPassword for why that distinction exists.
  passwordMin: 8,
  // An upper bound exists at all because bcrypt silently ignores bytes past
  // 72; capping well below that keeps the whole password meaningful rather
  // than letting a user believe in 200 characters of security they don't have.
  passwordMax: 100,
  fullNameMax: 120,
} as const;

/**
 * Practical shape check: one @, no spaces, a dot in the domain.
 *
 * Deliberately LOOSER than RFC 5322. The server is the authority, so the only
 * mistake that matters here is being stricter than it — a client regex that
 * rejects a valid address produces a user who cannot register and a bug nobody
 * can reproduce from the server logs. Being too lenient costs one round trip;
 * being too strict costs the account.
 */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// `undefined` means valid — not `null`, and not `""`. The forms collect these
// into a record and test it with `some(Boolean)` (see anyInvalid), so "no
// error" has to be falsy. An empty string would also be falsy but reads like a
// message that failed to load rather than the absence of one.
export type FieldError = string | undefined;

export function validateEmail(raw: string): FieldError {
  // Trims for the CHECK but does not mutate the field, so the caller must trim
  // again before submitting. The two trims are one contract: drop the one at
  // the call site and " a@b.c" passes here and then fails server-side, which
  // is the genuinely confusing half of that failure.
  const value = raw.trim();
  // Emptiness first, so someone who has typed nothing is asked for an address
  // rather than told that nothing is malformed.
  if (!value) return "Enter your email address.";
  // Shape before length, deliberately: a 300-character string that is not an
  // address should be told it is not an address, not that it is too long.
  if (!EMAIL_SHAPE.test(value)) return "This needs to look like name@company.com.";
  if (value.length > LIMITS.emailMax)
    // Interpolated from LIMITS so the number in the message cannot disagree
    // with the number being enforced.
    return `Use ${LIMITS.emailMax} characters or fewer.`;
  // Explicit undefined rather than falling off the end, so every exit is
  // visible and a future missing branch surfaces as a type error.
  return undefined;
}

/**
 * For a password being chosen — the server's min/max applies.
 *
 * Not trimmed, unlike email: leading and trailing spaces are legitimate
 * password characters, and silently stripping them would create an account
 * whose password does not match what the user believes they typed.
 */
export function validateNewPassword(value: string): FieldError {
  // "Choose", not "Enter" — the copy is the only cue distinguishing picking a
  // new password from recalling an existing one.
  if (!value) return "Choose a password.";
  // Length is the ONLY strength rule. Composition rules (needs a symbol, a
  // digit, a capital) were rejected: they push people toward predictable
  // substitutions like "P@ssw0rd" and measurably weaken the result, while
  // length is the one factor that reliably helps.
  if (value.length < LIMITS.passwordMin)
    return `Use at least ${LIMITS.passwordMin} characters.`;
  if (value.length > LIMITS.passwordMax)
    return `Use ${LIMITS.passwordMax} characters or fewer.`;
  return undefined;
}

/**
 * For a password being typed to log in. The server only requires it to be
 * non-blank here, so applying today's minimum would lock out an account whose
 * password predates it.
 *
 * This function exists mainly so the login form cannot accidentally import the
 * stricter one. Merging the two is the tempting refactor — they look almost
 * identical — and it breaks exactly the users who cannot tell you why.
 */
export function validateExistingPassword(value: string): FieldError {
  // Non-blank is the whole check: anything more is a rule about how passwords
  // are chosen, and this field is not where one is being chosen.
  if (!value) return "Enter your password.";
  return undefined;
}

export function validateFullName(raw: string): FieldError {
  // Trimmed for the same reason as email, with the same obligation on the
  // caller to trim what it actually submits.
  const value = raw.trim();
  if (!value) return "Enter your name.";
  // Length is the only rule, and there is no character-set restriction on
  // purpose: names legitimately contain apostrophes, hyphens, spaces and every
  // script there is, so any allowlist here would reject a real person's real
  // name — the kind of bug that only ever affects other people.
  if (value.length > LIMITS.fullNameMax)
    return `Use ${LIMITS.fullNameMax} characters or fewer.`;
  return undefined;
}

/**
 * True if any field in the record carries a message.
 *
 * `Object.values(...).some(Boolean)` and NOT `Object.keys(...).length > 0`: a
 * clean field is still PRESENT in the record, holding `undefined`, so the keys
 * are always all there. Counting keys would report every form invalid,
 * including one the user has not touched.
 */
export function anyInvalid(errors: Record<string, FieldError>): boolean {
  return Object.values(errors).some(Boolean);
}

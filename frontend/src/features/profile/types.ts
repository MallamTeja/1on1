/**
 * Profile-feature wire shapes, mirrored field-for-field from the Java records
 * so a rename on either side shows up as a type error, not a silent blank:
 *
 *   CertificationResponse / RecordExternalCertificationRequest
 *       backend/.../dto/CertificationDtos.java
 *   ReviewResponse   backend/.../dto/ReviewDtos.java
 *   ProfileUpdateRequest / SkillUpsert   backend/.../dto/ProfileDtos.java
 *
 * Jackson inclusion is `always`, so nullable Java fields arrive as `null`
 * (typed `T | null` here), never as a missing key.
 */

// entity/CertificationKind.java — PLATFORM is issued by 1on1 itself (hashed,
// publicly verifiable); EXTERNAL is one the user already holds elsewhere.
export type CertificationKind = "PLATFORM" | "EXTERNAL";

// entity/AnchorStatus.java — on-chain anchoring state of a PLATFORM certificate.
export type AnchorStatus = "NOT_ANCHORED" | "PENDING" | "ANCHORED" | "FAILED";

// One certificate as GET /api/users/{userId}/certifications returns it.
export type CertificationResponse = {
  // Path id for DELETE /api/certifications/{id}.
  id: string;
  // What was earned, e.g. "AWS Solutions Architect – Associate".
  title: string;
  // Who granted it, e.g. "Amazon Web Services".
  issuer: string;
  // Decides which optional fields below can be non-null.
  certificationKind: CertificationKind;
  // LocalDate → "YYYY-MM-DD"; always set (@NotNull on write).
  issuedOn: string;
  // Null when the credential never expires.
  expiresOn: string | null;
  // EXTERNAL only: the issuer's credential number, if the user gave one.
  externalCredentialId: string | null;
  // EXTERNAL only: the issuer's verification page — user-supplied, so render via safeHttpUrl.
  externalUrl: string | null;
  // PLATFORM only (null for EXTERNAL): lowercase hex SHA-256 of the payload.
  certificateHash: string | null;
  // PLATFORM only: names the hash function so verification is unambiguous.
  hashAlgorithm: string | null;
  // PLATFORM only: the public id a third party verifies against.
  publicVerificationId: string | null;
  // Anchoring progress; NOT_ANCHORED for EXTERNAL rows.
  anchorStatus: AnchorStatus;
  // DELETE is a soft revoke: the row stays (audit) and listings still return it.
  revoked: boolean;
  // When it was revoked; null while active.
  revokedAt: string | null;
  // Optional reason given at revoke time.
  revokeReason: string | null;
  // Instant → ISO-8601 string.
  createdAt: string;
};

// POST /api/certifications/external body. Optional fields are sent as null
// (not omitted) when blank, matching how the record's nullables are declared.
export type RecordExternalCertificationRequest = {
  // @NotBlank, ≤200.
  title: string;
  // @NotBlank, ≤200.
  issuer: string;
  // @NotNull LocalDate — the "YYYY-MM-DD" an <input type="date"> produces.
  issuedOn: string;
  // Optional LocalDate.
  expiresOn: string | null;
  // Optional, ≤160.
  externalCredentialId: string | null;
  // Optional, ≤2048.
  externalUrl: string | null;
};

// One review as GET /api/users/{userId}/reviews returns it (public reviews only).
export type ReviewResponse = {
  // List key.
  id: string;
  // The completed session this review is about.
  bookingId: string;
  // Only the id — the DTO carries no reviewer name, so the UI links to their profile.
  reviewerId: string;
  // The profile owner.
  revieweeId: string;
  // Integer star rating.
  rating: number;
  // Free text; may be null for a rating-only review.
  body: string | null;
  // Always true in this listing (service filters to public), kept for parity.
  isPublic: boolean;
  // Instant → ISO-8601 string.
  createdAt: string;
};

// ProfileDtos.SkillUpsert — one entry of the replace-the-whole-set skills list.
export type SkillUpsert = {
  // @NotBlank, ≤80; the server resolves or creates the skill by name.
  name: string;
  // 0.0–70.0, nullable BigDecimal.
  yearsExperience: number | null;
  // Highlights the chip on the profile.
  primary: boolean;
};

// PATCH /api/users/me body. Every field optional: omitted/null = "leave
// unchanged", empty string = "blank it" (ProfileService's emptyToNull) —
// EXCEPT timezone, which the service ignores when blank, so it can't be cleared.
// Only the fields this UI edits are listed — metadata/links/coverUrl are left
// out so a save can never clobber data the form doesn't show.
export type ProfileUpdateRequest = {
  // ≤120.
  fullName?: string;
  // ≤200.
  headline?: string;
  // Unbounded text.
  bio?: string;
  // ≤2048; an http(s) image URL.
  avatarUrl?: string;
  // ≤120.
  location?: string;
  // ≤64; an IANA zone like "Asia/Kolkata". Never send "": blank is ignored server-side.
  timezone?: string;
  // Turns the "Session Provider" role on/off.
  isProvider?: boolean;
  // When present, REPLACES the whole skill set — so the form always sends the full list.
  skills?: SkillUpsert[];
};

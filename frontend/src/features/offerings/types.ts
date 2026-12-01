/**
 * Ported from 1on1_sb features/offerings/types.ts; import path and policy id type changed.
 * Request bodies for backend/.../dto/SessionOfferingDtos.java.
 * Only the request side lives here: OfferingResponse, OfferingFormat and
 * OfferingStatus already exist in lib/types, and a second copy would drift.
 */
// The format enum is shared with the response type, so both must name the same union.
// 1on1: OfferingFormat lives in lib/sessionsApi.
import type { OfferingFormat } from "../../lib/sessionsApi";

// CreateOfferingRequest — the `?` fields are the ones the server defaults when omitted.
export type CreateOfferingRequest = {
  // @NotBlank @Size(max = 160) on the server; the client trims before sending.
  title: string;
  // @Size(max = 5000); null on create keeps the column NULL rather than "".
  description?: string | null;
  // @NotNull — the one enum the server cannot default.
  format: OfferingFormat;
  // @NotNull @Min(5) @Max(480), and an Integer, so whole minutes only.
  durationMinutes: number;
  // @DecimalMin("0"); omitted means 0, which the server reports back as isFree.
  priceAmount?: number;
  // @Size(min = 3, max = 3) — an ISO 4217 code; the client always sends one.
  currency?: string;
  // @Min(1); the service 400s unless this is exactly 1 for a ONE_ON_ONE offering.
  maxParticipants?: number;
  // @Size(max = 5000); free text shown to the person booking.
  requirements?: string | null;
  // @Min(0); server default 60, so a booking can't land with zero warning.
  minNoticeMinutes?: number;
  // @Min(0); server default 0 — the gap the provider keeps after each session.
  bufferAfterMinutes?: number;
  // A Long on the server; the form never sends it, so the platform default policy applies.
  // 1on1: a uuid string (the Java backend used a Long).
  cancellationPolicyId?: string;
};

// UpdateOfferingRequest has the same fields, all optional: null or omitted means "leave unchanged".
export type UpdateOfferingRequest = Partial<CreateOfferingRequest>;

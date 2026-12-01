// The shared helper, not a local fetch: it already attaches the access token
// and maps failures to ApiError / NetworkError, which the room branches on.
import { get } from "../../lib/usersApi";
// Type-only import keeps the wire contract next to the call that returns it.
import type { JoinResponse } from "./types";

/**
 * Section 3.2's pre-subscribe call: ICE servers plus current occupants in one
 * round trip. 404 (uniformly) means "no such meeting, or you're not in it" —
 * the backend won't say which, so strangers can't probe for meeting ids.
 */
export function fetchMeetingJoin(meetingId: string) {
  // Cast, not runtime-validated: same convention as every wrapper in lib/api.ts.
  return get(`/api/meetings/${meetingId}/join`) as Promise<JoinResponse>;
}

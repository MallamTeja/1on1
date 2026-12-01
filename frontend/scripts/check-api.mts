/**
 * Runnable check for the 401 refresh-retry in src/lib/api.ts.
 * Run: pnpm --filter 1on1-frontend run check:api   (Node strips the types.)
 *
 * Why a script and not a test framework: the frontend has no test runner, and
 * this one behaviour is security-adjacent (a race here logs users out or
 * replays a single-use cookie), so it earns exactly one check, no more.
 */
// node:assert, not a library: zero new dependencies for one script.
import assert from "node:assert/strict";
// The real module under test, imported directly — no copy that could drift.
import {
  ApiError,
  apiRequest,
  getAccessToken,
  refreshSession,
  setAccessToken,
  setSessionListener,
} from "../src/lib/api.ts";

// How many times the refresh endpoint was actually hit — the single-flight proof.
let refreshCalls = 0;
// Flipped later to simulate a refused (expired/revoked) refresh cookie.
let refreshOk = true;
// Every session change AuthProvider would have been told about, in order.
const seen: (string | null)[] = [];
// Stand-in for AuthProvider: record the user id (or null for signed out).
setSessionListener((session) => seen.push(session?.user?.id ?? null));

// Build a JSON Response the way the Express API answers.
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

// Stub fetch: replaces the network so the check is hermetic and instant.
globalThis.fetch = (async (url: string, init: RequestInit) => {
  // The refresh endpoint: slow on purpose so concurrent callers overlap.
  if (url === "/api/auth/refresh") {
    // Count first: a second network refresh is exactly the bug we hunt.
    refreshCalls++;
    // 20 ms window in which every other caller must JOIN, not start a new one.
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Token named after the call count, so a reused promise is visible.
    return refreshOk
      ? json(200, { accessToken: `T${refreshCalls}`, user: { id: "u1" } })
      : json(401, { message: "no session" });
  }
  // Login 401 means wrong password — it must never trigger a refresh.
  if (url === "/api/auth/login") return json(401, { message: "bad creds" });
  // Any other endpoint accepts only the token minted by refresh #1.
  const headers = init.headers as Record<string, string>;
  return headers.Authorization === "Bearer T1"
    ? json(200, { ok: 1 })
    : json(401, { message: "expired" });
}) as typeof fetch;

// 1. Three concurrent 401s plus AuthProvider's own refresh share ONE refresh.
const results = await Promise.all([
  apiRequest("GET", "/api/x"),
  apiRequest("GET", "/api/y"),
  apiRequest("PATCH", "/api/z", {}),
  refreshSession(),
]);
// More than one would rotate the single-use cookie twice and log the user out.
assert.equal(refreshCalls, 1, "concurrent callers must share one refresh");
// Every request was retried once with the fresh token and succeeded.
assert.deepEqual(results.slice(0, 3), [{ ok: 1 }, { ok: 1 }, { ok: 1 }]);
// The new token is in the in-memory holder for the next call.
assert.equal(getAccessToken(), "T1");
// The shell was told about the user exactly once.
assert.deepEqual(seen, ["u1"]);

// 2. An auth-path 401 is surfaced as-is and never refreshes.
await assert.rejects(
  apiRequest("POST", "/api/auth/login", {}),
  (err: unknown) => err instanceof ApiError && err.status === 401
);
// Still one: login's 401 did not reach the refresh endpoint.
assert.equal(refreshCalls, 1, "auth paths must not refresh");

// 3. A refused refresh surfaces the ORIGINAL 401 and signs the shell out.
setAccessToken("stale");
refreshOk = false;
await assert.rejects(
  apiRequest("GET", "/api/x"),
  (err: unknown) => err instanceof ApiError && err.message === "expired"
);
// A dead token must not keep riding on later requests.
assert.equal(getAccessToken(), null);
// The shell now shows signed-out.
assert.deepEqual(seen, ["u1", null]);

// Reaching here means every assertion held.
console.log("check-api: 401 retry + single-flight refresh OK");

/**
 * Thin wrapper over the 1on1 Node/Express API.
 *
 * The one rule that shapes everything here: no token ever travels in a URL.
 * The backend sets an HTTP-only refresh cookie and every call opts into
 * sending it with `credentials: "include"`; the short-lived access token comes
 * back in a response body and is held in memory only.
 *
 * Scope: the auth calls, plus apiRequest() — the shared request core (401 ->
 * single-flight refresh -> one retry) that feature clients like usersApi.ts
 * build on, so the retry logic exists exactly once.
 *
 * The Node backend implements every endpoint below (see backend/src/routes/).
 * The NetworkError path still matters: it is what keeps the pages walkable when
 * no API is running alongside the dev server.
 */
import type { AuthResponse } from "./types";

/**
 * Empty default is correct: `vite.config.js` proxies `/api` to
 * http://localhost:5000 in dev, so same-origin relative paths just work.
 */
// `?.` because import.meta.env exists only under Vite; plain Node (which runs
// scripts/check-api.mts against this file) has no env object at all.
const API_BASE: string = import.meta.env?.VITE_API_BASE_URL ?? "";

/**
 * The short-lived access token, held in memory only (see the file header).
 * Every request reads it from here rather than from React state, since these
 * functions are plain async calls, not hooks — ./auth.tsx calls
 * `setAccessToken` whenever a login/register/refresh response resolves.
 *
 * Deliberately NOT localStorage/sessionStorage: anything readable by script is
 * readable by injected script, and the refresh token stays in an HTTP-only
 * cookie for the same reason.
 */
let accessToken: string | null = null;

export function setAccessToken(token: string | null): void {
  accessToken = token;
}

export function getAccessToken(): string | null {
  return accessToken;
}

function authHeader(): Record<string, string> {
  return accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
}

/**
 * The server answered, and said no. A runtime class, not a type alias — the
 * pages branch on `instanceof` and read `.status` (Login on 401, Register on
 * 409), so this has to survive to runtime.
 */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/** The server never answered — not deployed, offline, CORS, DNS. */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/** HTTP verbs the API uses; a union so a typo fails typecheck, not at runtime. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Who to tell when a refresh changes the session behind React's back — i.e. a
 * 401 retry deep inside some page's request. AuthProvider registers itself
 * here so the shell sees the new user, or sees signed-out when refresh fails.
 * One listener, not a list: there is exactly one AuthProvider.
 */
let sessionListener: ((session: AuthResponse | null) => void) | null = null;

export function setSessionListener(
  listener: ((session: AuthResponse | null) => void) | null
): void {
  // Replaced, not appended, so a StrictMode remount cannot register twice.
  sessionListener = listener;
}

/**
 * The refresh currently on the wire, shared by every caller that needs one.
 * The refresh cookie is single-use: two concurrent refreshes would each
 * present the same cookie, the second would lose, and the user would be
 * logged out. Handing every concurrent caller the SAME promise is the fix.
 */
let refreshInFlight: Promise<AuthResponse> | null = null;

/** One fetch, no retry: the shared bottom layer of apiRequest(). */
async function send(method: HttpMethod, path: string, body?: unknown): Promise<unknown> {
  // Declared outside the try so the status checks below can read it.
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      // Explicit verb; usersApi needs GET/PATCH/DELETE, auth needs POST.
      method,
      // Sends the HTTP-only refresh cookie; it never touches JS.
      credentials: "include",
      headers: {
        // Only claim JSON when there is a body, or Express parses nothing.
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        // Read per call: the token changes on every refresh.
        ...authHeader(),
      },
      // undefined (not "null") keeps GET/DELETE bodiless.
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    // fetch only rejects when no response arrived at all.
    throw new NetworkError(`${path} could not be reached`);
  }

  if (!response.ok) {
    let message = `Request failed with ${response.status}`;
    try {
      const payload = (await response.json()) as { message?: string };
      if (payload?.message) message = payload.message;
    } catch {
      /* a non-JSON error body is fine — keep the status line */
    }
    throw new ApiError(response.status, message);
  }

  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Every API call goes through here. On a 401 from a non-auth endpoint it
 * refreshes the session ONCE (sharing any refresh already in flight) and
 * retries ONCE. Exported so usersApi.ts and later feature clients get the
 * same behaviour instead of each growing its own retry.
 */
export async function apiRequest(
  method: HttpMethod,
  path: string,
  body?: unknown
): Promise<unknown> {
  try {
    // Happy path: one request, no refresh.
    return await send(method, path, body);
  } catch (err) {
    // Only an expired/missing access token earns a retry. /api/auth/* is
    // excluded: there a 401 means "wrong password" or "no session", and a
    // refresh would either be pointless or recurse into itself.
    const retryable =
      err instanceof ApiError && err.status === 401 && !path.startsWith("/api/auth/");
    // Anything else (403, 404, 500, network) is the caller's to handle.
    if (!retryable) throw err;
    try {
      // Shared single-flight refresh; also sets the new access token.
      await refreshSession();
    } catch {
      // Refresh refused or unreachable: the original 401 is the honest error.
      throw err;
    }
    // Exactly one retry with the new token; a second 401 is a real denial.
    return send(method, path, body);
  }
}

/** POST through the retrying core; kept so the auth calls below read plainly. */
function post(path: string, body?: unknown): Promise<unknown> {
  // Auth paths skip the retry inside apiRequest, so this is effectively one fetch.
  return apiRequest("POST", path, body);
}

/**
 * Exchange the HTTP-only refresh cookie for a fresh access token. The body
 * carries `user` too — every caller should read the signed-in user from
 * *this* response rather than from anything left over from a previous
 * session, since it is the only place that is guaranteed current.
 *
 * SINGLE-FLIGHT: the cookie is single-use and rotates on every call, so all
 * concurrent callers (AuthProvider's mount, any number of 401 retries) share
 * one network call. A second call made after the first settled starts a new
 * one — that is a genuine new refresh, not a race.
 */
export function refreshSession(): Promise<AuthResponse> {
  // Join the refresh already on the wire rather than racing it.
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (post("/api/auth/refresh") as Promise<AuthResponse>)
    .then((session) => {
      // Token first, so a retry issued right after this resolves carries it.
      setAccessToken(session.accessToken);
      // Lets AuthProvider update the user even when a page triggered this.
      sessionListener?.(session);
      // Callers still get the full AuthResponse.
      return session;
    })
    .catch((err: unknown) => {
      // Only a server "no" means signed out; a network blip must not log
      // the user out of a tab that may recover on the next call.
      if (err instanceof ApiError) {
        // Drop the dead access token so no request keeps sending it.
        setAccessToken(null);
        // Tell the shell the session is gone.
        sessionListener?.(null);
      }
      // Re-throw so each caller can branch (AuthProvider: "signed out").
      throw err;
    })
    .finally(() => {
      // Clear the slot only after settling, so late joiners still share it.
      refreshInFlight = null;
    });
  // Every concurrent caller receives this same promise.
  return refreshInFlight;
}

export function loginWithPassword(email: string, password: string) {
  return post("/api/auth/login", { email, password }) as Promise<AuthResponse>;
}

/**
 * Field names match the register endpoint's expected body exactly — the name
 * field is `fullName`, and a `name` key would arrive as a blank fullName and
 * fail validation.
 */
export function registerAccount(input: {
  fullName: string;
  email: string;
  password: string;
}) {
  return post("/api/auth/register", input) as Promise<AuthResponse>;
}

/**
 * The OAuth entry point. Hitting it is a full-page navigation, not a fetch —
 * Google has to see the browser. The backend redirects to Google, handles the
 * callback at GET /api/auth/google/callback, sets the same HTTP-only refresh
 * cookie a password login sets, and returns the browser to /oauth2/callback with
 * no token in the URL. AuthProvider's one refreshSession() on mount picks it
 * up; pages/OAuthCallback.tsx waits on that and then leaves.
 *
 * A failed handshake lands on /login?error=<code> instead — the codes are
 * listed in Login.tsx. Google sign-in is optional and additive: the backend
 * answers 503 when it is unconfigured, and email+password is unaffected.
 */
export function googleAuthorizeUrl(): string {
  return `${API_BASE}/api/auth/google`;
}

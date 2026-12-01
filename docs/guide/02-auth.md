# 02 — Authentication: passwords, tokens, rotation, Google

> How a person signs in to **1on1**, how the session stays alive, and why each choice beats the obvious alternative.
> Every claim below points at the line of code that makes it true. When a code comment and the code disagree, this guide follows the code and says so.

**Read first:** [`backend/src/routes/auth.js`](../../backend/src/routes/auth.js) and [`backend/src/lib/session.js`](../../backend/src/lib/session.js). Together they are about 380 lines, and everything else here hangs off them.

---

## 1. The big picture: two tokens, two hiding places

1on1 uses **two different tokens**. Each one covers the other's weak spot.

| | Access token | Refresh token |
|---|---|---|
| What it is | Signed JWT (HS256), made by [`signAccessToken`](../../backend/src/lib/tokens.js#L49) | 32 random bytes, base64url, made by [`mintRefreshToken`](../../backend/src/lib/tokens.js#L91) |
| Lifetime | 15 min (`ACCESS_TOKEN_TTL_SECONDS` default 900, [env.js](../../backend/src/config/env.js#L116)) | 30 days (`REFRESH_TOKEN_TTL_DAYS` default 30, [env.js](../../backend/src/config/env.js#L117)) |
| Travels in | The JSON **response body**, then `Authorization: Bearer …` | An **HttpOnly cookie** called `refresh_token` ([session.js](../../backend/src/lib/session.js#L23)) |
| Browser keeps it in | A plain JS variable ([api.ts](../../frontend/src/lib/api.ts#L37)) | The cookie jar. JavaScript cannot read it. |
| Server stores | Nothing. It checks only the signature. | Only the **SHA-256 hash** ([tokens.js](../../backend/src/lib/tokens.js#L105)) |
| Can be revoked early? | No. That is why it is short. | Yes. Set `revoked_at` on its row. |
| Single-use? | No | **Yes.** It rotates on every refresh. |

```mermaid
flowchart LR
    subgraph Browser
        MEM["JS variable<br/>accessToken (15 min)"]
        JAR["Cookie jar<br/>refresh_token (30 days)<br/>HttpOnly, SameSite=Lax"]
    end
    subgraph API["Express API"]
        RA["requireAuth<br/>verify signature only"]
        RF["POST /api/auth/refresh<br/>rotate the cookie"]
    end
    DB[("Postgres<br/>refresh_token.token_hash")]
    MEM -- "Authorization: Bearer" --> RA
    JAR -- "sent automatically<br/>credentials: include" --> RF
    RF -- "hash lookup + rotate" --> DB
    RF -- "new accessToken in body" --> MEM
    RF -- "Set-Cookie: successor" --> JAR
```

### Why not just put one long-lived token in `localStorage`?

That is the most common tutorial pattern, and it is the one this design rejects.

- **`localStorage` can be read by any script on the page.** One XSS bug, such as a bad npm package or an unescaped field, can send the token to an attacker. The attacker then uses it from their own machine for as long as it lives. See the comment at [api.ts L33-36](../../frontend/src/lib/api.ts#L33).
- **An HttpOnly cookie cannot be read by script at all.** `document.cookie` does not show it. An XSS payload can still make calls *while it runs on the page*. It cannot carry away a durable credential. See [session.js L28-32](../../backend/src/lib/session.js#L28).
- **The access token is readable, but it lives in memory and dies in 15 minutes.** A stolen one is a small, short window.

**Pattern name:** *split credentials*. One token is short-lived and readable, and the other is long-lived and invisible to script. Each covers the other's weakness. [tokens.js L19-23](../../backend/src/lib/tokens.js#L19) says this in four lines.

**The cost:** a hard reload loses the in-memory token. The app must trade the cookie for a new access token on every page load. `AuthProvider` does this ([§6](#6-frontend-one-refresh-shared-by-everyone)).

### Why is the refresh token opaque and not a JWT?

A JWT is self-validating, so you cannot revoke it without a lookup. The refresh token is **meant** to be looked up, so making it a JWT would add claims and weight but no benefit. As an opaque random string, it means nothing without its database row. Delete or revoke the row, and the token is dead ([tokens.js L13-17](../../backend/src/lib/tokens.js#L13)).

### Cookie flags, one by one

From [`refreshCookieOptions()`](../../backend/src/lib/session.js#L48):

| Flag | Value | Why |
|---|---|---|
| `httpOnly` | `true` | Script cannot read it. This is the whole reason it is a cookie. |
| `secure` | from config | HTTPS only. Off on `http://localhost`, because the browser drops Secure cookies there. |
| `sameSite` | `'lax'` | The browser does not attach it to a cross-site POST. That gives free CSRF protection for `/refresh`. It **is** sent on a top-level GET navigation, which the Google redirect needs. |
| `path` | `'/'` | Narrowing it to `/api/auth` is tempting. But any later endpoint that needs the cookie would silently get nothing. |
| `maxAge` | 30 days in **ms** | Express takes milliseconds, not seconds. |

`clearSessionCookie()` ([L162](../../backend/src/lib/session.js#L162)) must pass the **same** flags. If they do not match, the browser keeps the cookie and logout only *looks* successful. `auth.test.js` pins the flags at [L191](../../backend/tests/auth.test.js#L191) and checks that the access token is never in a cookie at [L206](../../backend/tests/auth.test.js#L206).

---

## 2. The tables

Migration [`0002_identity.js`](../../backend/migrations/0002_identity.js) creates both tables.

```mermaid
erDiagram
    app_user ||--o{ refresh_token : "owns (ON DELETE CASCADE)"
    refresh_token |o--o| refresh_token : "replaced_by_id points at successor"
    app_user {
        uuid id PK "UUIDv7 made in Node, no DEFAULT"
        varchar username UK "uq_app_user_username, retried with suffix"
        varchar email "unique on LOWER(email) via uq_app_user_email_lower"
        varchar password_hash "NULL for Google-only accounts"
        varchar auth_provider "LOCAL or GOOGLE, how the account was created"
        varchar google_subject UK "Google sub claim, never the email"
        varchar full_name "trigram GIN index ix_app_user_name_trgm"
        varchar verification_status "UNVERIFIED PENDING VERIFIED REJECTED"
        varchar account_status "ACTIVE SUSPENDED DEACTIVATED DELETED"
    }
    refresh_token {
        uuid id PK "UUIDv7"
        uuid user_id FK "app_user.id"
        char token_hash UK "SHA-256 hex, 64 chars, never the raw token"
        uuid family_id "survives rotation, one login lineage"
        timestamptz expires_at "the app owns the TTL"
        timestamptz revoked_at "NULL means live"
        uuid replaced_by_id FK "successor row, for forensics"
    }
```

Details worth knowing:

- **`ck_app_user_credential`** ([L154](../../backend/migrations/0002_identity.js#L154)) requires `password_hash IS NOT NULL OR google_subject IS NOT NULL`. An account that no login path can reach cannot exist.
- **Email case-insensitivity is an expression index**, `LOWER(email)` ([L172](../../backend/migrations/0002_identity.js#L172)), not a second "normalised" column. Postgres recomputes it on every write, so it cannot drift. 1on1_sb used a separate `email_normalized` column, and this migration rejected that.
- **Rows are revoked, never deleted, on redemption** ([L227-232](../../backend/migrations/0002_identity.js#L227)). A replayed token must still *find* its row, or a replay looks the same as a random miss.
- **`token_hash` is `CHAR(64)`**, so queries bind `$1::char(64)` and not `$1::text`. The wrong cast can stop the planner from using `uq_refresh_token_hash` ([userRepository.pg.js L518-526](../../backend/src/repositories/userRepository.pg.js#L518)).

---

## 3. Register and login

### Endpoints

All of them are mounted at `/api/auth` ([server.js L333](../../backend/src/server.js#L333)).

| Method | Path | Auth | Request | Success | Errors |
|---|---|---|---|---|---|
| POST | `/api/auth/register` | none | `{ email, password, fullName }` | **201** AuthResponse + `Set-Cookie` | 400 bad field, **409** email taken |
| POST | `/api/auth/login` | none | `{ email, password }` | 200 AuthResponse + `Set-Cookie` | 400 bad body, **401** `Invalid email or password.` |
| POST | `/api/auth/refresh` | `refresh_token` cookie | none | 200 AuthResponse + rotated `Set-Cookie` | 401 no cookie, or spent / expired / forged cookie |
| POST | `/api/auth/logout` | cookie (optional) | none | **204 always** | none |
| GET | `/api/auth/me` | Bearer | none | 200 UserResponse | 401 |
| GET | `/api/auth/google` | none | none | 302 to Google | 503 if Google is not configured |
| GET | `/api/auth/google/callback` | handshake cookies | `?code&state` | 302 to `/oauth2/callback` | 302 to `/login?error=<code>` |

**AuthResponse** = `{ accessToken, tokenType: "Bearer", expiresInSeconds, user }`. `user` passes through the [`toUserResponse`](../../backend/src/lib/session.js#L67) **allowlist**: `id, username, email, fullName, authProvider, verificationStatus`. An allowlist names what to include, and a blocklist names what to hide. When someone adds a new sensitive column, a blocklist leaks it and an allowlist hides it by default.

The status codes are a **contract**. [Register.tsx L129](../../frontend/src/pages/Register.tsx#L129) branches on 409, and [Login.tsx L154](../../frontend/src/pages/Login.tsx#L154) branches on 401 ([auth.js L16-17](../../backend/src/routes/auth.js#L16)).

### The flow

```mermaid
sequenceDiagram
    autonumber
    participant U as Login.tsx
    participant API as api.ts
    participant R as auth.js
    participant S as session.js
    participant DB as userRepository
    U->>API: loginWithPassword(email, pw)
    API->>R: POST /api/auth/login
    R->>DB: findByEmail(email)
    DB-->>R: user or null
    R->>R: bcrypt compare against user hash OR DUMMY_HASH
    alt no user, Google-only, or wrong password
        R-->>API: 401 Invalid email or password
        API-->>U: ApiError(401)
    else match
        R->>S: issueSession(res, user)
        S->>DB: saveRefreshToken(userId, sha256(token), expiry)
        S-->>R: Set-Cookie refresh_token + AuthResponse
        R-->>API: 200 AuthResponse
        U->>API: refreshSession()
        API->>R: POST /api/auth/refresh (cookie)
        R-->>API: 200 AuthResponse + rotated cookie
        API-->>U: setSession(response), navigate to /
    end
```

### Three details that matter

**1. One error message for every failure** ([auth.js L104-108](../../backend/src/routes/auth.js#L104)). "No such user", "wrong password" and "this account uses Google" all return `Invalid email or password.` Any difference would turn login into an **oracle** that tells an attacker which emails are members. [auth.test.js L155](../../backend/tests/auth.test.js#L155) asserts that the bodies are identical.

**2. The timing defence.** An unknown email skips bcrypt and returns in about 1 ms. A known email runs bcrypt and takes about 300 ms. A stopwatch can tell them apart even though both return 401. So login always compares against [`DUMMY_HASH`](../../backend/src/lib/passwords.js#L70) when there is no real hash ([auth.js L101](../../backend/src/routes/auth.js#L101)). **Pattern:** *constant-work branches*. It costs four lines and closes a 300x timing gap.

**3. Register knowingly leaks membership** ([auth.js L50-62](../../backend/src/routes/auth.js#L50)). It answers 409 when an email is taken. The comment explains the trade-off: a signup form is enumerable in practice anyway. The real fix is "always 201, then email the owner", which needs an email pipeline the app does not have yet. This is a **documented, deliberate gap**, not an oversight.

> **Code-vs-intent note.** After `loginWithPassword()` succeeds, [Login.tsx L143](../../frontend/src/pages/Login.tsx#L143) and [Register.tsx L119](../../frontend/src/pages/Register.tsx#L119) call `refreshSession()` and ignore the AuthResponse that login just returned. The comment says this keeps "exactly one way a session starts". The cost is one extra round trip and one extra rotation on every sign-in. Both pages also still `navigate("/")` with a `TODO: point at /dashboard once that route exists`, but `/dashboard` now exists ([App.tsx L128](../../frontend/src/App.tsx#L128)).

### Why `bcryptjs` and not native `bcrypt`

From [passwords.js L4-19](../../backend/src/lib/passwords.js#L4):

- `bcrypt` is a **native C++ addon**. It needs node-gyp or a prebuilt binary, so its install script must run.
- This repo's `.npmrc` pins `only-built-dependencies=["esbuild"]`, so pnpm **refuses to run any other package's install script**. Native bcrypt would install and then fail at import with a missing-binding error. (The project memory note "1on1 blocks native Node addons" records the same rule.)
- `bcryptjs` is pure JavaScript, uses the **same algorithm** and produces the **same `$2b$` hash format**.
- **The trade-off:** it is about 3-4x slower per hash. At cost 12 ([L35](../../backend/src/lib/passwords.js#L35)), that is a few hundred ms per login, which is acceptable. Because the stored format is identical, moving to native bcrypt later is a one-line import change that keeps every stored hash valid.

**Pattern:** *keep the format, swap the implementation*. Choose the dependency whose output is compatible with the faster option, so the upgrade path stays open.

---

## 4. Refresh rotation: one fused statement

### The rule

Every refresh **spends** the presented cookie and **issues a successor**. Each refresh token works exactly once ([auth.js L117-133](../../backend/src/routes/auth.js#L117)).

**Why rotate:** without rotation, a stolen cookie gives 30 days of silent access. With rotation, the thief and the real user are *racing*. Whoever refreshes second presents a spent token and gets a 401. Rotation does not prevent the theft. It caps the damage and makes the theft **visible**.

### Lifecycle of one `refresh_token` row

```mermaid
stateDiagram-v2
    state "Live (revoked_at IS NULL, expires_at in future)" as Live
    state "Rotated (revoked_at set, replaced_by_id set)" as Rotated
    state "Revoked by logout (revoked_at set)" as LoggedOut
    state "Expired (row untouched)" as Expired
    [*] --> Live: issueSession() INSERT
    Live --> Rotated: POST /refresh wins the race
    Live --> LoggedOut: POST /logout revokes every row for the user
    Live --> Expired: clock passes expires_at
    Rotated --> Rotated: replay matches 0 rows, 401
    LoggedOut --> LoggedOut: replay matches 0 rows, 401
    Expired --> Expired: refresh matches 0 rows, 401
    Rotated --> [*]: future expiry sweep
    LoggedOut --> [*]: future expiry sweep
    Expired --> [*]: future expiry sweep
```

Expiry is checked **in the WHERE clause**, so an expired row is never marked revoked. That keeps `revoked_at` meaning one thing only, "redeemed or logged out", and never "reaped". See [userRepository.pg.js L528-535](../../backend/src/repositories/userRepository.pg.js#L528).

### The statement

[`rotateRefreshToken`](../../backend/src/repositories/userRepository.pg.js#L612), called from [`rotateSession`](../../backend/src/lib/session.js#L119), which is called from [auth.js L149](../../backend/src/routes/auth.js#L149):

```sql
WITH spent AS (
  UPDATE refresh_token
     SET revoked_at     = now(),
         replaced_by_id = $2              -- successor id, minted in Node first
   WHERE token_hash = $1::char(64)
     AND revoked_at IS NULL               -- THE MUTEX
     AND expires_at > now()
  RETURNING user_id, family_id
)
INSERT INTO refresh_token (id, user_id, token_hash, family_id, expires_at)
SELECT $2, spent.user_id, $3::char(64), spent.family_id, $4
  FROM spent
RETURNING user_id
```

```mermaid
flowchart TD
    A["POST /api/auth/refresh<br/>cookie present?"] -->|no| X1["401 Not signed in"]
    A -->|yes| B["mint successor token in Node<br/>hash both old and new"]
    B --> C["CTE arm 1: UPDATE ... WHERE token_hash = old<br/>AND revoked_at IS NULL AND expires_at > now()"]
    C -->|"0 rows: unknown, spent, expired, or lost the race"| D["INSERT reads FROM spent, which is empty<br/>so nothing is inserted"]
    D --> X2["clear cookie, 401 Session expired"]
    C -->|1 row| E["CTE arm 2: INSERT successor<br/>same user_id, same family_id"]
    E --> F["findById(userId)"]
    F -->|"account gone"| X2
    F -->|found| G["Set-Cookie successor<br/>200 AuthResponse with new access JWT"]
```

### Why `AND revoked_at IS NULL` is the actual security

Under READ COMMITTED, suppose two requests carry the same cookie at the same moment ([userRepository.pg.js L494-516](../../backend/src/repositories/userRepository.pg.js#L494)):

1. T1 matches the row, takes a row lock and sets `revoked_at`.
2. T2 reaches the same row and **blocks** on T1's lock.
3. T1 commits.
4. T2 wakes up and **re-evaluates its WHERE clause against the new row version**. Postgres calls this EvalPlanQual. `revoked_at IS NULL` is now false, so T2 matches 0 rows.

Remove that predicate and T2's re-check still passes on `token_hash = $1`. Both requests then win and both mint a successor, and nothing reports it. **The predicate must reference the column the statement changes.**

### Why one statement and not two

Two possible two-statement versions break in different ways:

| Version | What goes wrong |
|---|---|
| `SELECT … WHERE revoked_at IS NULL`, then `UPDATE … SET revoked_at` | **Replay hole.** A plain SELECT does not block on a row lock. Both requests read "live", both update, both get a session. With pm2 running several processes against one database, this is ordinary traffic, not bad luck. |
| Conditional `UPDATE` (safe), then a separate `INSERT` successor | Replay-safe, but it leaves a **crash window**. If the process dies between the two statements, the old token is dead and the new one was never written, so the user is signed out for no visible reason. It also **loses `family_id`**, because the successor starts a new family. |
| **Fused CTE (current)** | One statement, so it is atomic. The INSERT reads `FROM spent`, so a request that lost the race cannot mint anything. The successor inherits `family_id`, and `replaced_by_id` links the chain for forensics. |

The code comment is precise about this, so it is worth repeating: **the conditional predicate stops the replay. Fusing the statements buys atomicity, family continuity and forensics** ([userRepository.pg.js L561-579](../../backend/src/repositories/userRepository.pg.js#L561)). If you credit the wrong part, a later refactor can break the right part.

Another trap is documented at [L590-596](../../backend/src/repositories/userRepository.pg.js#L590). Do **not** move `replaced_by_id` into a third CTE that runs a second UPDATE. Postgres does not support updating the same row twice in one statement, and the column would silently stay NULL. The successor id is minted in Node **before** the query for this reason. It is the payoff of app-generated UUIDv7 ids.

The in-memory twin, [`rotateRefreshToken` in userRepository.memory.js L210](../../backend/src/repositories/userRepository.memory.js#L210), is atomic **only because its body never awaits**. Node runs it to completion on one thread. Adding an `await` inside it reopens the hole.

### How the race is proven: [`refreshRotation.test.js`](../../backend/tests/refreshRotation.test.js)

A `Promise.all` of two refreshes **usually passes even against broken code**, because the race window is microseconds wide. The test therefore *constructs* the interleaving ([L35-62](../../backend/tests/refreshRotation.test.js#L35)):

1. It opens its own `pg.Client` and takes a row lock on the token row inside an open transaction.
2. It fires both refreshes without awaiting them.
3. It polls `pg_stat_activity` until **both** server backends are parked on that lock.
4. It commits, which releases both onto the same tuple at the same instant.

The correct code gives 200 + 401 on every run, and SELECT-then-UPDATE gives 200 + 200 on every run. **Pattern:** *deterministic concurrency test with a barrier*. A test you have never seen fail proves nothing. The file ends with the deliberate-break procedure so you can watch it fail. [L423](../../backend/tests/refreshRotation.test.js#L423) asserts that `replaced_by_id` is non-NULL, which shows the FK resolves at the end of the statement.

### Replay attack: what happens today, and what is still planned

```mermaid
sequenceDiagram
    autonumber
    participant V as Victim browser
    participant T as Thief
    participant API as POST /api/auth/refresh
    participant DB as refresh_token
    Note over V,T: Thief has copied cookie R1, for example from malware on the device
    T->>API: refresh with R1
    API->>DB: UPDATE WHERE hash=R1 AND revoked_at IS NULL
    DB-->>API: 1 row, family F
    API->>DB: INSERT R2 in family F
    API-->>T: 200 + cookie R2 + access JWT
    V->>API: refresh with R1 (its copy)
    API->>DB: UPDATE WHERE hash=R1 AND revoked_at IS NULL
    DB-->>API: 0 rows, R1 already revoked
    API-->>V: 401 Session expired + clear cookie
    Note over V: Victim is visibly signed out. This is the detection signal.
    opt PLANNED reuse detection, NOT implemented yet
        API->>DB: R1 found but already revoked, so revoke all of family F
        DB-->>API: R2 revoked too
        Note over T: Thief's next refresh with R2 would get 401
    end
```

**Be clear about the current state.** Today, a replayed token gets a 401, so single use is enforced and tested ([auth.test.js L246](../../backend/tests/auth.test.js#L246)). But **revoke-the-family is not wired**. The route does not tell "already rotated" apart from "unknown" ([auth.js L152-160](../../backend/src/routes/auth.js#L152)). In the scenario above, the thief keeps R2's chain alive until the victim logs out, because logout revokes **every** row for the user ([auth.js L186](../../backend/src/routes/auth.js#L186), [`revokeRefreshTokensForUser`](../../backend/src/repositories/userRepository.pg.js#L659)), or until R2 expires.

What changed is that the pieces are now in place. Since `rotateRefreshToken` carries `family_id` forward, a family is a real lineage. The index `ix_refresh_token_family` already exists ([0002 L290](../../backend/migrations/0002_identity.js#L290)). The remaining work:

1. When the conditional UPDATE matches 0 rows, look up the row by hash, **without** the `revoked_at` filter.
2. If the row exists, is revoked and has `replaced_by_id IS NOT NULL`, it is reuse. Run `UPDATE refresh_token SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`.
3. Keep this off the **logout** path. The logout path uses `consumeRefreshToken`, and a double-clicked Logout button must not become a security event ([L474-477](../../backend/src/repositories/userRepository.pg.js#L474)).

> **Stale comments to know about.** [userRepository.pg.js L559](../../backend/src/repositories/userRepository.pg.js#L559) still says `rotateRefreshToken` is "NOT YET REACHED BY ANY ROUTE". It is reached, through `rotateSession`. [L474](../../backend/src/repositories/userRepository.pg.js#L474) still lists `/refresh` as a caller of `consumeRefreshToken`, which now only logout calls. [0002 L214-221](../../backend/migrations/0002_identity.js#L214) and [`saveRefreshToken`'s note at L417-432](../../backend/src/repositories/userRepository.pg.js#L417) describe `family_id` as unreachable. That was true before the fused rotation was wired. [userRepository.js L157-165](../../backend/src/repositories/userRepository.js#L157) records the reversal correctly.

### Logout

[auth.js L172](../../backend/src/routes/auth.js#L172) consumes the presented token, revokes **every** live token for that user ("end my sessions" on a lost machine, not "end this tab"), clears the cookie, and **always returns 204**. Every possible outcome ends with the client signed out, so a 401 here would only confuse the client. Tested at [auth.test.js L361](../../backend/tests/auth.test.js#L361).

---

## 5. Google sign-in (OAuth 2.0 authorization code + PKCE)

Google is an **identity provider** here, not hosting. The server makes two HTTPS calls and then issues its **own** tokens. There is no `google-auth-library` and no Firebase, only `fetch` plus `jose` ([googleOAuth.js L6-19](../../backend/src/services/googleOAuth.js#L6)). It is **optional and additive**: with no Google config, `GET /api/auth/google` answers 503 and password login is unaffected ([googleAuth.js L101-105](../../backend/src/routes/googleAuth.js#L101), [google.test.js L39](../../backend/tests/google.test.js#L39)).

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant FE as SPA (Login / OAuthCallback)
    participant API as googleAuth.js
    participant G as accounts.google.com
    participant K as Google JWKS
    B->>API: GET /api/auth/google (full page navigation)
    API->>API: createState(), createPkcePair()
    API-->>B: Set-Cookie g_oauth_state, g_oauth_verifier (HttpOnly, Lax, 10 min) + 302
    B->>G: authorize?response_type=code, scope=openid email profile, S256 challenge, prompt=select_account
    G-->>B: 302 to /api/auth/google/callback?code and state
    B->>API: GET callback (handshake cookies attached because Lax allows top-level GET)
    API->>API: timingSafeEqual(state, cookie state), then clear handshake cookies
    API->>G: POST oauth2.googleapis.com/token with code, secret, verifier
    G-->>API: id_token (RS256 JWT)
    API->>K: jose createRemoteJWKSet fetches certs (cached)
    API->>API: jwtVerify checks signature, iss, aud = our client id, exp
    API->>API: findOrCreateGoogleUser(identity)
    API-->>B: Set-Cookie refresh_token + 302 to FRONTEND/oauth2/callback
    B->>FE: load /oauth2/callback
    FE->>API: AuthProvider mount, POST /api/auth/refresh
    API-->>FE: 200 AuthResponse
    FE-->>B: navigate to /dashboard
```

### Why each step exists

| Step | Code | Why |
|---|---|---|
| `state` in a cookie and in the URL | [googleAuth.js L110-125](../../backend/src/routes/googleAuth.js#L110) | **CSRF defence.** An attacker can make your browser hit the callback with *their* code, which would sign you into *their* account. They cannot set a cookie on our origin. A cookie also survives a nodemon restart and multiple instances. |
| PKCE `S256` | [googleOAuth.js L80](../../backend/src/services/googleOAuth.js#L80) | Optional for a confidential client, but kept as defence in depth. A stolen authorization code is useless without the verifier. |
| Handshake cookies `sameSite: 'lax'` | [googleAuth.js L59-67](../../backend/src/routes/googleAuth.js#L59) | The callback is a cross-site navigation from Google. `strict` would withhold the cookies, and every sign-in would fail the state check. |
| Constant-time state compare | [googleAuth.js L299](../../backend/src/routes/googleAuth.js#L299) | `===` returns at the first wrong character, which leaks the prefix through timing. |
| Code exchange is a back-channel call | [googleOAuth.js L130](../../backend/src/services/googleOAuth.js#L130) | The client secret never touches the browser. The implicit flow would put a token in the URL. |
| `jose` + Google JWKS | [googleOAuth.js L58](../../backend/src/services/googleOAuth.js#L58), [L181](../../backend/src/services/googleOAuth.js#L181) | Google rotates its keys every few weeks. `createRemoteJWKSet` caches them and re-fetches when it sees an unknown `kid`. It is built **once** at module load, so the cache survives. **The `audience` check is critical.** Without it, a token Google issued to *another* app would verify here. That is the confused-deputy bug, tested at [google.test.js L264](../../backend/tests/google.test.js#L264). |
| Match returning users on `sub` | [googleAuth.js L253](../../backend/src/routes/googleAuth.js#L253) | An email address can be reassigned. `sub` never changes. |
| Link to an existing account **only if** `email_verified === true` | [googleAuth.js L202-287](../../backend/src/routes/googleAuth.js#L202) | Linking on an unverified email is a known account-takeover route. If the email is unverified, the server refuses and creates nothing. `=== true` matters because the string `"false"` is truthy. |
| Redirect with **no token in the URL** | [googleAuth.js L198](../../backend/src/routes/googleAuth.js#L198) | URLs end up in browser history, logs and `Referer` headers. The access token arrives later in a response body. |

Why `jose` and not `jsonwebtoken`: one zero-dependency library both signs our HS256 tokens and verifies Google's RS256 tokens against a remote JWKS. It also refuses `alg: none` and never lets the token pick its own algorithm ([tokens.js L25-32](../../backend/src/lib/tokens.js#L25)).

> **Contradictory comment.** [googleAuth.js L186-194](../../backend/src/routes/googleAuth.js#L186) still says "Redirect to the frontend ROOT". The code at L198 redirects to `/oauth2/callback`, and the comment at L195-197 describes that correctly.

### The `?error=` codes

```mermaid
flowchart TD
    S["GET /api/auth/google/callback"] --> C1{"Google configured?"}
    C1 -->|no| E4["google_unavailable"]
    C1 -->|yes| C2{"error param from Google?"}
    C2 -->|"yes: user pressed Cancel"| E1["google_cancelled"]
    C2 -->|no| C3{"code, state and both cookies present?"}
    C3 -->|no| E2["google_failed"]
    C3 -->|yes| C4{"state equals cookie state?"}
    C4 -->|no| E2
    C4 -->|yes| C5{"token exchange OK and id_token verifies?"}
    C5 -->|no| E2
    C5 -->|yes| C6{"email claim present?"}
    C6 -->|no| E2
    C6 -->|yes| C7{"known sub, or email_verified true?"}
    C7 -->|no| E3["google_email_unverified"]
    C7 -->|yes| OK["issueSession + 302 to /oauth2/callback"]
    E1 & E2 & E3 & E4 --> L["302 to FRONTEND/login?error=code"]
```

All failures go through [`failRedirect`](../../backend/src/routes/googleAuth.js#L84). It clears the handshake cookies and redirects, because this is a browser navigation and nobody would read a JSON body. The codes are **deliberately coarse**. Four different server-side failures all become `google_failed`, so a prober learns nothing about which step broke. The detail goes to the server log. [Login.tsx L44-75](../../frontend/src/pages/Login.tsx#L44) holds the user-facing wording, plus a generic fallback for unknown codes. [OAuthCallback.tsx L36-50](../../frontend/src/pages/OAuthCallback.tsx#L36) forwards any `?error=` to Login. If the cookie exchange fails, it sends `google_failed` itself.

### The hermetic Google test: stubbing `globalThis.fetch`

[`google.test.js`](../../backend/tests/google.test.js#L1) runs the **real** verification code with **no network access**. Here is how.

- [`tests/helpers/googleStub.js`](../../backend/tests/helpers/googleStub.js) is loaded with Node's `--import` flag, which runs it **before** the app's entry point. It replaces `globalThis.fetch` at [L89](../../backend/tests/helpers/googleStub.js#L89), so both our code and `jose` see the fake.
- The stub generates a real RS256 keypair. It serves the public half at Google's JWKS URL and signs ID tokens with the private half at Google's token URL. **Signature, issuer, audience and expiry are all genuinely checked.** Only the network is fake.
- The test identity rides **inside the authorization code** as base64url JSON (`encodeIdentity`). That way one server process can sign in many different people, including "same `sub`, different email".
- Any other outbound URL **throws** ([L120-122](../../backend/tests/helpers/googleStub.js#L120)). A test that quietly starts depending on the internet fails instead of passing slowly.

**Why this beats the obvious approach:** the obvious approach is to make the token URL configurable for tests. That would be a real security regression, because the token URL is where the client secret is sent. With the `--import` stub, **zero production code changes**, and there are no `if (NODE_ENV === 'test')` branches. **Pattern:** *seam at the platform boundary*. Replace the global, not your code.

---

## 6. Frontend: one refresh, shared by everyone

### `apiRequest()`: single-flight refresh and one retry

Every feature client (for example [`usersApi.ts`](../../frontend/src/lib/usersApi.ts#L28)) calls [`apiRequest`](../../frontend/src/lib/api.ts#L148):

1. Send the request with the in-memory Bearer token and `credentials: "include"`.
2. On **401 from a non-`/api/auth/` path**, call `refreshSession()`. `/api/auth/*` is excluded: a 401 there means "wrong password", and refreshing would be pointless or recursive.
3. If the refresh fails, rethrow the **original** 401, which is the honest error.
4. Otherwise **retry exactly once**. A second 401 is a real denial.

[`refreshSession`](../../frontend/src/lib/api.ts#L193) is **single-flight**. While a refresh is on the wire, every caller gets the **same promise** (`refreshInFlight`, [L98](../../frontend/src/lib/api.ts#L98)). The cookie is single-use. If two refreshes ran in parallel, the second would present a cookie the first had just spent, get a 401, and log the user out.

```mermaid
sequenceDiagram
    autonumber
    participant P1 as Page call /api/x
    participant P2 as Page call /api/y
    participant AP as AuthProvider mount
    participant C as api.ts
    participant S as Server
    P1->>C: apiRequest GET /api/x
    P2->>C: apiRequest GET /api/y
    C->>S: GET /api/x with stale token
    C->>S: GET /api/y with stale token
    S-->>C: 401
    S-->>C: 401
    C->>C: refreshInFlight is null, so start one
    C->>S: POST /api/auth/refresh (single network call)
    AP->>C: refreshSession()
    C-->>AP: same promise (joins, no new call)
    S-->>C: 200 new accessToken + rotated cookie
    C->>C: setAccessToken, sessionListener(user), clear refreshInFlight
    C->>S: retry GET /api/x once
    C->>S: retry GET /api/y once
    S-->>C: 200
    S-->>C: 200
    C-->>P1: data
    C-->>P2: data
```

Small but deliberate details:

- **The token is set before the promise resolves** ([L199](../../frontend/src/lib/api.ts#L199)), so the retries carry the new token.
- **Only an `ApiError` signs the user out** ([L208-213](../../frontend/src/lib/api.ts#L208)). A `NetworkError` (Wi-Fi drop) leaves the session in place, because the tab may recover.
- **`refreshInFlight` is cleared in `.finally`**, so callers that arrive late still share the result, and a later refresh is a genuinely new one.
- **`setSessionListener`** ([L85](../../frontend/src/lib/api.ts#L85)) lets a refresh triggered deep inside a page update the shell's user. It *replaces* the listener rather than appending, so a StrictMode remount cannot register twice.

**Proof: [`frontend/scripts/check-api.mts`](../../frontend/scripts/check-api.mts)** (run with `pnpm --filter 1on1-frontend run check:api`). It stubs `fetch` with a 20 ms slow refresh and asserts:

1. Three concurrent 401s plus `AuthProvider`'s refresh cause **exactly one** refresh call, all three retries succeed, and the listener fires once ([L56-70](../../frontend/scripts/check-api.mts#L56)).
2. A 401 from `/api/auth/login` never triggers a refresh ([L72-78](../../frontend/scripts/check-api.mts#L72)).
3. A refused refresh surfaces the **original** error, clears the token and tells the shell "signed out" ([L80-90](../../frontend/scripts/check-api.mts#L80)).

There is a script instead of a test framework because the frontend has no test runner. This one security-adjacent behaviour earns one check and no more.

### `AuthProvider` and the `started` ref

[auth.tsx L67-93](../../frontend/src/lib/auth.tsx#L67). React StrictMode mounts, cleans up and remounts in development, so the effect runs twice. A "cancelled" flag only decides which response to *keep*. It does not stop the second network call, and that second call would spend the rotated cookie. The `started` ref makes the **network call** fire once per real mount. This is the frontend half of the backend's rotation contract ([auth.js L129-132](../../backend/src/routes/auth.js#L129)).

### `RequireAuth`: a layout route

[RequireAuth.tsx](../../frontend/src/components/RequireAuth.tsx#L18) is a **pathless layout route** in [App.tsx L126](../../frontend/src/App.tsx#L126). Every guarded page (`/dashboard`, `/profile`, `/search`, `/feed` and the rest) is a child, so one guard covers them all.

```mermaid
stateDiagram-v2
    state "Restoring (render hidden status text)" as Restoring
    state "SignedIn (render Outlet)" as SignedIn
    state "SignedOut (Navigate to /login, replace, state.from)" as SignedOut
    [*] --> Restoring: page load, user null, loading true
    Restoring --> SignedIn: AuthProvider refresh returns 200
    Restoring --> SignedOut: refresh returns 401 or network error
    SignedIn --> SignedOut: a later refresh is refused, sessionListener(null)
    SignedOut --> SignedIn: Login sets session
```

- **It waits on `loading` instead of calling `refreshSession()` itself.** A second refresher would race the single-use cookie ([L10-16](../../frontend/src/components/RequireAuth.tsx#L10)).
- **The "where to go back to" location travels in router state, not in `?next=`.** It never reaches the URL, so a crafted link cannot turn it into an open redirect ([L38-42](../../frontend/src/components/RequireAuth.tsx#L38)).
- **`replace`** keeps the guarded URL out of history, so pressing Back from `/login` does not loop.

### `updateUser`: patch the shell without a refresh

[auth.tsx L53-58](../../frontend/src/lib/auth.tsx#L53). After `PATCH /api/users/me`, [Profile.tsx L324](../../frontend/src/pages/Profile.tsx#L324) calls `updateUser({ fullName })`, so the AppShell name changes immediately. The alternative, calling `refreshSession()` to get a fresh `user`, would **rotate the single-use cookie for no reason**. `updateUser` uses a functional `setUser`, so two quick edits both apply. A signed-out tab (`null`) stays `null`, because patching nothing must not fake a login.

---

## 7. Which repository runs, and why tests need no database

[`userRepository.js`](../../backend/src/repositories/userRepository.js#L78) chooses a store **once, at import**:

| `USER_REPOSITORY` | `NODE_ENV` | Store |
|---|---|---|
| `pg` | any | PostgreSQL |
| `memory` | not production | in-memory Maps |
| `memory` | production | **refuses to boot** ([memory.js L252](../../backend/src/repositories/userRepository.memory.js#L252)) |
| unset | production | PostgreSQL |
| unset | anything else | in-memory |
| anything else | any | throws at import ([L89](../../backend/src/repositories/userRepository.js#L89)) |

The default keys off **`NODE_ENV`, not "is `DATABASE_URL` set?"**. A connection string leaks in from the shell or the `.env` file, and the moment a developer configured a database, their test runs would silently switch stores. An environment name states intent ([L28-40](../../backend/src/repositories/userRepository.js#L28)).

It uses **top-level `await import()`** on purpose ([L43-60](../../backend/src/repositories/userRepository.js#L43)). The memory double's production guard throws while the module graph is still loading, so the process exits **before** `app.listen()`. Lazy loading would boot the server, which would then die on the first sign-in. [security.test.js L201](../../backend/tests/security.test.js#L201) asserts that the process exits.

---

## 8. Quick reference: where to look

| Question | File |
|---|---|
| Where is the cookie set? | [session.js `issueSession` L86](../../backend/src/lib/session.js#L86), [`rotateSession` L119](../../backend/src/lib/session.js#L119) |
| Where is a Bearer token checked? | [middleware/requireAuth.js L15](../../backend/src/middleware/requireAuth.js#L15) |
| What stops a refresh replay? | [userRepository.pg.js L626](../../backend/src/repositories/userRepository.pg.js#L626), the `AND revoked_at IS NULL` line |
| Where are the Google error codes shown? | [Login.tsx L44](../../frontend/src/pages/Login.tsx#L44) |
| What proves single-flight? | [check-api.mts](../../frontend/scripts/check-api.mts) |
| What proves the race fix? | [refreshRotation.test.js L221](../../backend/tests/refreshRotation.test.js#L221) |

**Patterns in this chapter:** split credentials · opaque revocable refresh token · rotate-on-use · conditional UPDATE as mutex · CTE fusion for atomicity · constant-work branches against timing oracles · allowlist serializer · single-flight promise · layout-route guard · seam at the platform boundary (`--import` fetch stub) · repository seam with fail-closed production guard.

# 01 — Architecture: how the 1on1 system fits together

> **Scope:** the `1on1` keeper repo only (Node/Express + React/Vite/TS, AWS-only hosting).
> The legacy `1on1_sb` Java/Spring repo is a UI reference and nothing more. None of its
> backend crosses over, so nothing below describes it.
>
> **Verified against the code on 2026-12-01.** Older and deeper material lives in
> [docs/code/](../code/00-index.md), [docs/deployment/](../deployment/README.md) and
> [docs/decisions/](../decisions/). Section 8 lists the parts of those docs that are stale.

---

## 1. The system in one picture

The 1on1 product has three runtime pieces and two external APIs:

1. **The browser** runs a React 19 single-page app.
2. **Vercel** serves the static build and acts as a reverse proxy for `/api/*`.
3. **One AWS Lightsail VPS** runs the Express 5 API (under pm2) and PostgreSQL 19.

Google OAuth and the Gemini API are **external APIs the app calls**, not hosting. The
"AWS-only infra" rule covers where code and data run. It does not cover which identity
provider a user can sign in with.

```mermaid
flowchart LR
    U["User's browser<br/>React 19 SPA"]
    subgraph VERCEL["Vercel - open1on1.vercel.app"]
        STATIC["Static build<br/>index.html + chunks"]
        RW["Rewrite<br/>/api/* to the box"]
    end
    subgraph AWS["AWS Lightsail - ap-south-1"]
        subgraph BOX["oneonone-node-prod - Ubuntu 24.04"]
            API["Express 5 API<br/>pm2: 1on1-backend :5000"]
            PG[("PostgreSQL 19<br/>localhost only")]
        end
    end
    GOOG["Google OAuth<br/>external API"]
    GEM["Gemini API<br/>external API"]

    U -->|HTTPS| STATIC
    U -->|"HTTPS /api/*"| RW
    RW -->|"HTTP :5000 - cleartext gap"| API
    API --> PG
    API -->|"token exchange"| GOOG
    U -.->|"redirect to consent"| GOOG
    API -.-> GEM
```

**Why this shape.** The budget ceiling is about ₹800/mo. Co-locating Node and Postgres on one
Lightsail box costs about ₹470/mo and includes a static IPv4. A managed database (RDS) was
planned first and then dropped because its recurring cost would have exceeded the budget once
the AWS credits ran out. See
[2026-09-08-hosting-settled-lightsail-vps-and-vercel.md](../decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md)
and the superseded [11-rds-provisioning-plan.md](../deployment/11-rds-provisioning-plan.md).

**The trade-off you accept.** One box is a single point of failure, and Node and Postgres
compete for the same RAM. You get a low, flat cost. A crash or a disk failure takes down both
the API and the data, so snapshots are the backup strategy. See
[07-deployment-and-ops.md](07-deployment-and-ops.md).

The red flag in the picture is the `HTTP :5000` edge. That leg is covered in section 7 and in
the deployment guide.

---

## 2. The stack, and why each piece is there

| Layer | Choice | Why this one |
|---|---|---|
| Runtime | Node 26 LTS | One language end to end. `engines.node` is `26.x` in [backend/package.json](../../backend/package.json), and CI runs the same major. |
| Package manager | pnpm 12.25.1 | Pinned once in the root `packageManager` field. `preinstall: only-allow pnpm` blocks npm. |
| HTTP framework | Express 5 (ESM) | Express 5 forwards rejected promises to the error handler, so a thrown `async` error no longer hangs the request. |
| Env loading | `process.loadEnvFile` | Built into Node since 21.7. There is no `dotenv` dependency. See [loadEnv.js:76](../../backend/src/config/loadEnv.js). |
| DB driver | `pg` (pure JS) | Never `pg-native`. Native addons install and then fail at import in this repo, so a pure-JS driver is safer. |
| Migrations | node-pg-migrate | Plain JS migrations under [backend/migrations/](../../backend/migrations/), applied with `migrate:up`. |
| Auth | `jose` (JWT) + `bcryptjs` | Both are pure JS. Short-lived access JWT plus a rotating, single-use refresh cookie. |
| Realtime | socket.io 4.8.4 | Meeting signalling and chat on the same port as the API. |
| Frontend | React 19 + Vite 8 + TS 6.0.3 | TypeScript is pinned `<7` because typescript-eslint supports only `<6.1`. |
| Routing | react-router-dom 7 | Lazy routes, so each page is its own chunk. |
| Database | PostgreSQL 19 on the box | Local test clusters run PG 18. Production was upgraded from 16 with `pg_upgradecluster`. |

---

## 3. Backend layering: routes, then repositories, then pg

The backend is a **layered architecture** with one rule: every layer talks only to the layer
directly below it.

```mermaid
flowchart TB
    subgraph BOOT["server.js - bootstrap only"]
        MW["Global middleware<br/>cors, json, cookie-parser"]
        MOUNT["Router mounts<br/>/api/auth, /api/feed ..."]
        FB["notFound + errorHandler<br/>registered last"]
    end
    subgraph ROUTES["routes/*.js - HTTP layer"]
        R1["validate input<br/>requireAuth<br/>shape the JSON"]
    end
    subgraph SVC["services/*.js + lib/*.js"]
        S1["notify, meetings,<br/>payments, slots, session"]
    end
    subgraph REPO["repositories/*.js - selector facades"]
        SEL{"activeRepository<br/>pg or memory"}
        MEM["*.memory.js<br/>Maps on the heap"]
        PGI["*.pg.js<br/>SQL"]
    end
    POOL["db/pool.js<br/>pg.Pool, max 10"]
    DB[("PostgreSQL")]

    MW --> MOUNT --> R1
    R1 --> S1
    R1 --> SEL
    S1 --> SEL
    SEL -->|memory| MEM
    SEL -->|pg| PGI
    PGI --> POOL --> DB
    R1 -.->|"throw HttpError"| FB
```

### 3.1 `server.js` is a bootstrap, nothing more

[server.js](../../backend/src/server.js) wires parts together and owns no business logic. Read
it top to bottom as a map of the API:

| Lines | What happens | Why it is there |
|---|---|---|
| [100](../../backend/src/server.js) | `import './config/loadEnv.js'` comes first | ES imports are hoisted. Any module that reads `process.env` at load time would see an empty environment if the `.env` loaded later. |
| [225](../../backend/src/server.js) | `cors({ origin(fn), credentials: true })` | Cookie auth needs an explicit origin allowlist. A wildcard origin plus credentials is refused by every browser. |
| [261](../../backend/src/server.js), [277](../../backend/src/server.js) | `express.json()`, `cookieParser()` | Parse the body and the refresh cookie before any route runs. Middleware order is behaviour. |
| [302](../../backend/src/server.js) | `GET /api/health` | A cheap liveness probe. The deploy script curls it to prove the process really came back. |
| [333–394](../../backend/src/server.js) | `app.use('/api/...', router)` | Prefixes live here, handlers live in `routes/`, so routers stay relocatable. |
| [405](../../backend/src/server.js), [412](../../backend/src/server.js) | `notFound`, then `errorHandler` | Registered last, because Express matches in registration order. Every thrown error lands in one place, so no stack trace leaks. |
| [439](../../backend/src/server.js), [455](../../backend/src/server.js) | `app.listen`, then `attachRealtime(httpServer)` | Socket.IO shares the HTTP server and port, so dev needs no second port. |

**Pattern: composition root.** All wiring happens in one file, so "what URLs exist?" has one
answer. The rule that keeps it true is in the file header: if you are about to write an `if`
in `server.js`, it belongs in a router or a middleware.

### 3.2 Routes: the HTTP layer

Each file in [backend/src/routes/](../../backend/src/routes/) owns one resource. A worked example
is the feed route, [feed.js](../../backend/src/routes/feed.js):

```js
feedRouter.get('/', requireAuth, asyncHandler(async (req, res) => {
  const cursor = decodeCursor(req.query.cursor);   // validate at the edge
  const size = parseSize(req.query.size);          // clamp 1..50
  const { content, next } = await postsRepo.feedPage({ viewerId: req.user.id, cursor, limit: size });
  res.json({ content: content.map(publicPost), size, hasNext: next !== null, nextCursor: encodeCursor(next) });
}));
```

Three things to notice:

- **Validation at the boundary.** The route rejects a bad cursor with a 400 before the
  repository sees it. Repositories can then trust their input.
- **Keyset pagination.** The cursor is `base64url(timestamp|id)`, not a page number. "Give me
  rows older than this one" stays correct when new posts arrive, and Postgres can serve it
  from an index without counting skipped rows.
- **`asyncHandler` plus `HttpError`.** A route throws `badRequest(...)` from
  [httpError.js](../../backend/src/lib/httpError.js). The central
  [errorHandler.js](../../backend/src/middleware/errorHandler.js) turns it into JSON. No route
  writes its own error response.

Auth is a per-route middleware, [requireAuth.js](../../backend/src/middleware/requireAuth.js). It
verifies the bearer JWT and sets `req.user`. Some routers apply it to every route (notifications,
conversations). Others apply it per route, because `GET /api/users/:id` must stay public.

### 3.3 Services: logic shared across routes

[backend/src/services/](../../backend/src/services/) holds behaviour that more than one route
needs. The best example is [notify.js](../../backend/src/services/notify.js). Its contract is that
it **never throws into the caller**. A follow must still succeed when the notification store is
down. Every failure is logged and swallowed, and the function resolves `false`.

**Pattern: fire-and-forget side effect with an error firewall.** Raising a notification is
secondary to the action that caused it. So its failures must never become the primary action's
failure.

### 3.4 Repositories: the selector facade

This is the most important design idea in the backend. Every persistence module is a trio:

```
repositories/postRepository.js         <- the facade every caller imports
repositories/postRepository.pg.js      <- real SQL (production)
repositories/postRepository.memory.js  <- Maps on the heap (tests, fresh clones)
```

The facade picks one implementation **once, at import time**, and re-exports its functions.
The selection logic lives in [userRepository.js](../../backend/src/repositories/userRepository.js):

| Line | Code | Why |
|---|---|---|
| [78–81](../../backend/src/repositories/userRepository.js) | `USER_REPOSITORY` or `pg` when `NODE_ENV=production`, else `memory` | The default keys off **intent** (the environment name), not off "is `DATABASE_URL` set?". A URL leaks in from the shell or `.env`, and would silently change which store your tests run against. |
| [89](../../backend/src/repositories/userRepository.js) | throw unless `pg` or `memory` | A typo like `postgres` must fail at boot, not fall back to a store that forgets users. |
| [104](../../backend/src/repositories/userRepository.js) | `await import(...)` at module scope | Top-level await makes a failed import fail the whole module graph **before** `app.listen()`. Lazy loading would boot fine and then die on the first sign-in. |
| [155](../../backend/src/repositories/userRepository.js) | `export const activeRepository` | For logs and tests only. No route may branch on it, or the two stores would drift apart. |

Every other facade imports `activeRepository` instead of reading the variable again. See
[profileRepository.js:28](../../backend/src/repositories/profileRepository.js). That means one switch
controls all stores, so "pg profiles over memory users" cannot happen. In that mix, every follow
would fail its foreign key against users that exist only on the heap.

Each `*.memory.js` file refuses to load in production. For example,
[userRepository.memory.js:252](../../backend/src/repositories/userRepository.memory.js) throws when
`NODE_ENV=production`.

```mermaid
stateDiagram-v2
    [*] --> ReadEnv: module import
    ReadEnv --> Validate: USER_REPOSITORY set
    ReadEnv --> DefaultPg: unset and NODE_ENV=production
    ReadEnv --> DefaultMemory: unset otherwise
    Validate --> Crash: value not pg or memory
    Validate --> LoadPg: pg
    Validate --> LoadMemory: memory
    DefaultPg --> LoadPg
    DefaultMemory --> LoadMemory
    LoadMemory --> Crash: NODE_ENV=production
    LoadMemory --> Listening: dev or test
    LoadPg --> Listening
    Crash --> [*]: exit non-zero, no port bound
    Listening --> [*]
```

**Why this beats the obvious path.** The obvious path is `if (process.env.DB) usePg() else useMap()`
inside each route. That spreads the decision across many files, and a route can quietly start
depending on one store's quirks. The facade is a **dependency seam**:

- Callers (`routes/auth.js`, `lib/session.js`) changed **zero lines** when PostgreSQL landed.
- `pnpm test` runs hermetically on a fresh clone with no database.
- The `test:pg` suite runs the same tests against real Postgres.

**What it costs you.** Every new repository function must be written twice, once in SQL and
once over Maps. The two can disagree in subtle ways, such as ordering or unique-violation
behaviour. The pg suite is what catches that, so run `test:pg` before you trust a new repository.

### 3.5 The data layer: `db/pool.js`

[pool.js](../../backend/src/db/pool.js) owns the single `pg.Pool`:

- `getPool()` ([line 75](../../backend/src/db/pool.js)) creates the pool **lazily**. A missing
  `DATABASE_URL` therefore fails on the first query with a named error, not at import.
- The pool caps at 10 connections on a long-running box, and 1 on Lambda
  ([line 87](../../backend/src/db/pool.js)).
- `withTransaction(callback)` ([line 132](../../backend/src/db/pool.js)) is the one place that
  writes `BEGIN`/`COMMIT`/`ROLLBACK`.
- `resolveSsl()` ([line 32](../../backend/src/db/pool.js)) maps `PGSSLMODE` to pg's `ssl` option.
  It refuses `verify-full` without a CA, rather than silently downgrading.

Postgres listens on `localhost` only on the box, so `PGSSLMODE=disable` is correct there. The
connection never leaves the machine.

Schema lives in [backend/migrations/](../../backend/migrations/), numbered with gaps
(`0001`, `0002`, `0010` … `0070`) so a parallel wave can slot a migration in between. The full
table design is in [01-data-model.md](../architecture/01-data-model.md).

---

## 4. Config: one validated, frozen view of the environment

```mermaid
flowchart LR
    ENV[".env at repo root<br/>gitignored"]
    SHELL["Real shell env<br/>pm2 --update-env"]
    LOAD["loadEnv.js<br/>process.loadEnvFile"]
    PE["process.env<br/>strings only"]
    CFG["env.js<br/>config - frozen"]
    APP["server.js, routes,<br/>lib/session.js"]
    VITE["vite.config.js<br/>envDir ../"]

    ENV --> LOAD --> PE
    SHELL --> PE
    PE --> CFG --> APP
    ENV --> VITE
```

- [loadEnv.js](../../backend/src/config/loadEnv.js) reads `<repo root>/.env` into `process.env`.
  It runs as the first import in `server.js`.
- [env.js](../../backend/src/config/env.js) converts strings to typed values, validates them, and
  exports a frozen `config` object. Nothing else reads `process.env` directly. The documented
  exceptions are the repository selector (to avoid an import cycle) and `pool.js`.
- `secretWithDevFallback('JWT_ACCESS_SECRET')` generates a random secret per process in dev, and
  **throws in production** ([env.js:60](../../backend/src/config/env.js)). A fresh clone boots
  with zero setup, and a misconfigured production box refuses to start.
- `cookie.secure` defaults to `isProduction` ([env.js:124](../../backend/src/config/env.js)).

**Pattern: fail fast at boot.** A missing secret becomes a crash with a clear message at deploy
time, not an `undefined` at 3am. Variable names are listed in
[07-deployment-and-ops.md §6](07-deployment-and-ops.md#6-environment-variables-names-only).

---

## 5. A request end to end: refreshing a session

This flow touches every layer. It also shows why the refresh token must be **single-use**.

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser - api.ts
    participant V as Vercel edge
    participant E as Express - server.js
    participant R as routes/auth.js
    participant UR as userRepository facade
    participant P as userRepository.pg.js
    participant DB as PostgreSQL

    B->>V: POST /api/auth/refresh with cookie
    V->>E: HTTP :5000, same request
    E->>E: cors check, cookieParser
    E->>R: router match /api/auth
    R->>R: sha256 of cookie value
    R->>UR: rotateRefreshToken old, new, expiry
    UR->>P: same call, pg selected at boot
    P->>DB: one SQL statement - spend old, insert new
    DB-->>P: userId or no row
    alt token valid and unspent
        P-->>R: userId
        R-->>B: 200 new access JWT + Set-Cookie
    else replayed or expired
        P-->>R: null
        R-->>B: 401 - errorHandler JSON
    end
```

The details:

- The database stores only a **SHA-256 hash** of the refresh token. The raw value exists only in
  the HTTP-only cookie.
- `rotateRefreshToken` spends the old token and issues its successor **in one SQL statement**.
  Two tabs refreshing at once cannot both win, and a crash cannot leave the user with neither
  token valid.
- On the client, [api.ts](../../frontend/src/lib/api.ts) makes the 401-then-refresh-then-retry
  **single-flight**: concurrent 401s share one refresh call. CI proves it with `check:api`.

The decision record is
[2026-09-09-pg-user-repository-and-refresh-token-atomicity.md](../decisions/2026-09-09-pg-user-repository-and-refresh-token-atomicity.md).

---

## 6. Frontend shape

```mermaid
flowchart TB
    MAIN["main.tsx"] --> APPX["App.tsx<br/>router + Suspense"]
    APPX --> SHELL["AppShell<br/>nav, layout"]
    APPX -->|"lazy()"| PAGES["pages/*<br/>Login, Feed, Profile ..."]
    APPX -->|"lazy()"| FEAT["features/*<br/>meeting, messages,<br/>notifications, sessions"]
    PAGES --> LIB["lib/*Api.ts"]
    FEAT --> LIB
    LIB --> API["lib/api.ts<br/>fetch, credentials include,<br/>401 refresh-retry"]
    API -->|"relative /api/*"| OUT["Vite proxy in dev<br/>Vercel rewrite in prod"]
```

- **Lazy routes.** [App.tsx](../../frontend/src/App.tsx) wraps every page in `lazy(() => import(...))`.
  A visitor to `/login` never downloads the meeting room code.
- **Vendor chunk split.** [vite.config.js](../../frontend/vite.config.js) splits `vendor-react`
  (line 75) and `vendor-router` (line 83) into their own chunks. Library code changes rarely, so
  the browser keeps its cached copy across app deploys.
- **Same-origin calls.** The app always calls relative `/api/...`. In dev, Vite proxies it to
  `localhost:5000` (line 147), and `/socket.io` with `ws: true` (line 162). In prod, the
  [vercel.json](../../frontend/vercel.json) rewrite forwards it. Because the browser sees one
  origin, `SameSite=Lax` cookies work with no CORS preflight dance.
- **Feature folders.** [frontend/src/features/](../../frontend/src/features/) groups each domain
  (feed, meeting, messages, notifications, offerings, profile, sessions) with its own components
  and types. The API client per domain lives in [frontend/src/lib/](../../frontend/src/lib/).

Guide chapters 02–06 cover the frontend, auth and each feature in depth.

---

## 7. Realtime, and the topology gap

Socket.IO attaches to the same `http.Server` as the API
([meetingSocket.js](../../backend/src/realtime/meetingSocket.js)). It works locally through the
Vite proxy. **In production it is blocked**, for two reasons:

1. An `https://` page cannot open a cleartext `ws://` socket to the box.
2. Vercel rewrites do not proxy WebSocket upgrades.

The same root cause makes the Vercel-to-box leg plain HTTP. Passwords, refresh cookies and bearer
tokens cross the public internet in the clear on that leg. The fix is decided: buy a domain
(Route 53), put Caddy with automatic TLS in front of Express, and close port 5000. The domain
purchase is still pending. The current and target topologies are drawn in
[07-deployment-and-ops.md §2](07-deployment-and-ops.md#2-topology-today-vs-target).

| Concern | Today | After the TLS work |
|---|---|---|
| Browser to Vercel | TLS 1.3 + HSTS | unchanged |
| Vercel to API | **HTTP :5000, cleartext** | HTTPS :443 via Caddy |
| WebSockets in prod | impossible | browser to `wss://` API domain directly |
| Port 5000 | open to the internet | closed, Express binds behind Caddy |

---

## 8. Stale docs to read with care

These older docs are useful history but contradict today's code:

| Doc | Stale claim | Reality on 2026-12-01 |
|---|---|---|
| [server.js header, lines 53–82](../../backend/src/server.js) | "No real database yet", and production runs the in-memory store | pg repositories and migrations exist, and the deploy runs `migrate:up`. Verify the box's `NODE_ENV` and `USER_REPOSITORY` before you rely on either claim. |
| [hosting ADR](../decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md) | "Express 4 backend" | Express 5 |
| [docs/code/03-backend.md](../code/03-backend.md) | `dotenv` dependency and `dotenv.config()` | `process.loadEnvFile`, with no dotenv |
| [docs/code/07-ci-and-security.md](../code/07-ci-and-security.md) | backend deps include `dotenv`, and no `.env.example` exists | both false: see [backend/.env.example](../../backend/.env.example) |
| [docs/deployment/README.md](../deployment/README.md) | "Database decided: RDS PostgreSQL … still not provisioned" | PostgreSQL 19 runs on the Lightsail box |
| [TLS ADR](../decisions/2026-09-09-tls-between-vercel-and-lightsail.md) | Status "proposed" | Decided: domain + Caddy. The domain purchase is pending. |
| [docs/02-technology-stack.md](../02-technology-stack.md) | §16–§22 still use MongoDB vocabulary ("collections") | Postgres tables. The doc flags this itself. |

---

## Related

- [07-deployment-and-ops.md](07-deployment-and-ops.md): how this system is deployed and run.
- [01-data-model.md](../architecture/01-data-model.md): every table and index.
- [16-production-hardening-plan.md](../deployment/16-production-hardening-plan.md): the audit
  behind the ops rules.
- [docs/decisions/](../decisions/): one ADR per decision.

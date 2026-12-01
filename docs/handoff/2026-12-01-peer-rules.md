# Peer rules — wave 2026-12-01 (port 1on1_sb pages + backend to 1on1)

Orchestrator: `1on1-a3`. Read this before touching any file. The orchestrator
owns this file; peers never edit it — ask the orch to change it.

## Goal of the wave
Port the `1on1_sb` product into `1on1` in **user-flow order**:
1. Auth reaches production (Postgres on Lightsail, OAuth callback page, route guard).
2. Logged-in landing: app shell + Dashboard + Profile (read path, follow).
3. Later waves: Feed/Search, Offerings/Sessions/Bookings, Notifications,
   Meeting (WebRTC/WebSocket), AI panel (blocked — see below).

## Source-of-truth rules
- `1on1_sb` (`C:\Users\tejam\OneDrive\myproj\1on1_sb`, also
  github.com/MallamTeja/1on1_sb) is the **UI source of truth only**. Its Java
  backend is a **spec to read**, never code to carry over. No Java, no Spring
  idioms (`@NotBlank`, STOMP, JPA, `/oauth2/authorization/google`) in `1on1`.
- Frontend: copy `.tsx`/`.css` **byte-for-byte** from `1on1_sb/frontend/src`,
  verify with md5, then change only what Node/React-18 forces (API paths, types).
  Record every intentional diff in your report.
- No clean-room process: Teja owns both repos.
- Backend: Node + Express 4 ESM, `pg` (pure JS — never `pg-native`), migrations
  with `node-pg-migrate`, one `pgm.sql()` literal per file. Tests `node:test` +
  `node:assert`, run as `node --test "tests/**/*.test.js"`. pnpm only.
- **Comment every code line** with *why* (house style in `1on1/CLAUDE.md`).
- Schema names follow `docs/architecture/01-data-model.md`; amend the doc in the
  same parcel if you add a table/column.

## Write ownership — no file has two owners

| Path | Owner |
|---|---|
| `backend/src/repositories/userRepository*.js` | peer 1 (c7) |
| `backend/migrations/0001_*`–`0009_*` | peer 1 (c7) |
| `backend/src/routes/auth.js`, `googleAuth.js`, `backend/src/lib/session.js` | peer 1 (c7) |
| `backend/tests/` auth, refresh, security, userRepository*, helpers/ | peer 1 (c7) |
| `backend/.env.example`, `backend/package.json` | peer 1 (c7) |
| `frontend/src/pages/Login.tsx`, `Register.tsx`, `OAuthCallback.tsx`, `oauthCallback.css` | peer 1 (c7) |
| `frontend/src/lib/auth.tsx`, `frontend/src/lib/api.ts`, `frontend/src/lib/types.ts` | peer 1 (c7) |
| `frontend/src/components/RequireAuth.tsx` | peer 1 (c7) |
| `scripts/setup-lightsail-server.sh`, `.github/workflows/**`, root `.env` | peer 1 (c7) |
| `frontend/src/App.tsx`, `frontend/src/main.tsx` | peer 2 (9c) |
| `backend/src/server.js` | peer 2 (9c) |
| `frontend/src/components/AppShell.tsx`, `Icons.tsx`, `ErrorBoundary.tsx` | peer 2 (9c) |
| `frontend/src/pages/Dashboard.tsx`, `dashboard.css`, `Profile.tsx`, `profile.css` | peer 2 (9c) |
| `frontend/src/features/profile/**` | peer 2 (9c) |
| `frontend/src/lib/usersApi.ts` (new), `frontend/src/lib/useResource.ts` (new) | peer 2 (9c) |
| `frontend/src/components/appShell.css`, `errorBoundary.css` (new) | peer 2 (9c) |
| `frontend/src/index.css` — **append-only** token block at end of `:root` (`--space-*`, `--gutter`, `--measure`, `--tap`, values from `1on1_sb`); no other edits | peer 2 (9c) |
| `backend/src/routes/users.js` (new), `backend/src/repositories/profileRepository*.js` (new) | peer 2 (9c) |
| `backend/migrations/0010_*` and up | peer 2 (9c) |
| `backend/tests/users*.test.js` (new) | peer 2 (9c) |
| `docs/architecture/01-data-model.md` | peer 2 (9c) — peer 1 sends amendments to the orch |
| `CLAUDE.md`, memory, this file, `docs/handoff/` (except your own report) | orchestrator |
| `pnpm-lock.yaml` | ask the orch first — single writer at a time |

## Wave 2 (assigned 2026-12-01 ~19:50) — ownership additions
Wave 1 is committed and pushed (`f2b20f1..db404e1`) and deployed to Lightsail
(migrations 0001/0002/0010 applied, `USER_REPOSITORY=pg`, password rotated).

| Path | Owner |
|---|---|
| `package.json` (root), `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc`, `.nvmrc`, `frontend/package.json`, `backend/package.json`, `frontend/vite.config.*`, `frontend/tsconfig*.json`, `frontend/eslint.config.*` | peer 1 (c7) — dependency upgrade |
| Compat fixes the upgrade forces in files peer 1 already owns | peer 1 (c7) |
| Compat fixes in **peer 2's** files | peer 2 (9c), on request routed through the orch |
| `frontend/src/pages/Search.tsx`, `search.css`, `frontend/src/features/search/**` (new) | peer 2 (9c) |
| `backend/src/routes/users.js` search endpoint, `backend/migrations/0011_*`–`0019_*` | peer 2 (9c) |
| `backend/tests/search*.test.js` (new) | peer 2 (9c) |
| `backend/src/repositories/userRepository.memory.js` — **wave 2 only, append-only**: one `listUsers()` export; peer 1 does not edit this file this wave | peer 2 (9c) |
| Decision: `GET /api/users/search` **requires auth** (deliberate override of `1on1_sb`, which was public — blocks anonymous user enumeration) | — |

### Wave 3 — peer 2 (9c): Feed
| Path | Owner |
|---|---|
| `frontend/src/pages/Feed.tsx`, `feed.css`, `frontend/src/features/feed/**`, `frontend/src/lib/feedApi.ts` (new) | peer 2 (9c) |
| `backend/src/routes/feed.js`, `posts.js` (new), `backend/src/repositories/postRepository*.js` (new) | peer 2 (9c) |
| `backend/migrations/0020_*`–`0029_*`, `backend/tests/feed*.test.js`, `posts*.test.js` (new) | peer 2 (9c) |

Upgrade targets (verified on the public registries 2026-12-01): Node **26 LTS**
(26.14.0), PostgreSQL **19** (box upgrade is a prod step — runbook only), pnpm
12.25.1, express 5.3.0, react/react-dom 19.3.1, react-router-dom 7.18.7, vite
8.4.0, @vitejs/plugin-react 6.3.0, typescript 7.0.2, eslint 10.16.0,
typescript-eslint 8.74.0, pg 8.23.1, jose 6.2.19, @types/node 26.

## Cross-peer contracts (decided by the orch)
- **OAuth route wiring:** peer 1 builds `OAuthCallback.tsx` and `RequireAuth.tsx`;
  peer 2 adds them to `App.tsx` as `/oauth2/callback` (public) and as the guard
  wrapping every logged-in route. Peer 1 states the exact export names in its report.
- **Types:** peer 2 needs new types → put them in `frontend/src/lib/usersApi.ts`,
  not `types.ts`. Import `User`/auth types from `types.ts` read-only.
- **Auth in backend routes:** peer 2 reuses the existing auth middleware read-only
  (whatever `routes/auth.js` exports); if it is not exported, ask the orch.
- **`updateUser`:** peer 1 adds `updateUser(changes: Partial<UserResponse>): void`
  to the context in `lib/auth.tsx` (merges into the in-memory user, no network
  call). Peer 2 calls it from Profile after a successful `PATCH /api/users/me`.
- **Profile edit verb is `PATCH /api/users/me`** (per the `1on1_sb` spec), not PUT.
- **DB access:** peer 2 imports the existing pool read-only; does not edit
  `userRepository*.js`. A user lookup peer 2 needs → ask the orch.

## Hard bans
`git add -A`, `git commit`, `git push`, `git stash`, `git checkout -- <file>`
outside your partition, `npm install`, deleting files you did not create,
`--force`, touching the other peer's files. **Peers do not commit** — the orch
re-runs gates and commits.

## Reporting
Write `docs/handoff/2026-12-01-peer-<N>-report.md` (files changed, intentional
diffs vs `1on1_sb`, gate output, open questions), then send the orch ≤8 lines.
No acks, no progress pings. Stop and report on: destructive step, out-of-partition
need, 3 failed fix attempts on the same gate.

## Blocked / parked
- **AI panel**: provider DECIDED 2026-12-01 — Gemini as an external API, called
  from the backend only (see `1on1/CLAUDE.md`). Still a later wave; keep it hidden.

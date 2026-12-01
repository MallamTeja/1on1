# Peer 2 (9c) report: logged-in landing (app shell, Dashboard, Profile + follow)

Wave 2026-12-01. Orchestrator: `1on1-a3`. Nothing is staged or committed. The orch commits.

## Gates (re-run these; don't trust this file)

| Gate | Command | Result |
|---|---|---|
| Backend tests | `cd backend && node --test "tests/**/*.test.js"` | **124 pass / 0 fail** (111 baseline + 13 new in `users.test.js`). The pg suite is skipped because `TEST_DATABASE_URL` is unset, the same as baseline. |
| Typecheck | `pnpm --filter 1on1-frontend run typecheck` | exit 0. Passes once peer 1's `updateUser` landed in `lib/auth.tsx`. |
| Lint | `pnpm --filter 1on1-frontend run lint` | exit 0 (`--max-warnings 0`) |
| Build | `pnpm --filter 1on1-frontend run build` | exit 0. JS 491 kB / 133 kB gzip. |
| Browser | headless Chrome via CDP, using a zero-dependency driver with Node 24's global `WebSocket` (scratchpad `shoot.mjs`) | Signed in as a fresh user: `/dashboard` and `/profile` render. On `/user/<other>`, clicking Follow shows **1 follower / "Following" after reload**. Signed out, `/dashboard` redirects to `/login`. |

The `--screenshot` recipe in memory cannot sign in, because it has no cookie step. The CDP driver registers through the page's own `fetch`, so the HTTP-only refresh cookie lands the normal way. It runs against `vite` (:3000) plus `node src/server.js` with `USER_REPOSITORY=memory` (:5000).

## Pending migrations (apply to Lightsail yourself; I did not)

- `backend/migrations/0010_follow.js` creates:
  - the `follow` table (composite PK `pk_follow`, `ck_follow_not_self`, `ix_follow_reverse`)
  - the `follow_counts_sync()` function and the `trg_follow_counts` trigger
- Depends only on `app_user` (0002).
- **Not run against any Postgres.** The pg repository and the trigger SQL have no automated coverage until `TEST_DATABASE_URL` exists. Run `pnpm --filter 1on1-backend migrate:test`, then the suite with `USER_REPOSITORY=pg`, before applying to prod.

## Files

**New (backend)**
- `src/routes/users.js` mounts:
  - `GET /me`, `PATCH /me`
  - `GET /:id` (auth optional)
  - `POST /:id/follow`, `DELETE /:id/follow`
- `src/repositories/profileRepository.js` is the selector facade. It keys off the **same** `activeRepository` as `userRepository.js`, so pg profiles can never be paired with memory users.
- `src/repositories/profileRepository.memory.js`:
  - reads users through the facade's `findById`
  - keeps profile edits as an overlay
  - stores follow edges in a Set; counters are computed from it
- `src/repositories/profileRepository.pg.js`: SQL. Counters are left to the trigger.
- `migrations/0010_follow.js`
- `tests/users.test.js` (13 tests) covers:
  - me / `:id` / anonymous / invalid token treated as anonymous
  - 400 on a bad UUID, 404 on an unknown id
  - follow 201 then 200, plus counters
  - unfollow 204 (including repeat and ghost)
  - self-follow 400
  - 401 on every protected verb
  - PATCH edit, clear and validation

**Edited (backend)**
- `src/server.js`: one import plus `app.use('/api/users', usersRouter)`.

**Frontend: new files**
- `src/lib/usersApi.ts`:
  - a private `request()` with exported `get`/`post`/`patch`/`del`
  - `logout`, `fetchProfile`, `followUser`, `unfollowUser`
  - the profile types, `safeHttpUrl`, `initialsOf`

**Frontend: edited**
- `App.tsx`:
  - `ErrorBoundary key={pathname}`
  - `/oauth2/callback` (public)
  - a `RequireAuth` layout route over `/dashboard`, `/profile`, `/profile/:id` and `/user/:id`
- `index.css`: one appended `:root` token block (`--space-1…16`, `--gutter`, `--measure`, `--tap`), as granted.

**Docs**
- `docs/architecture/01-data-model.md`: §6 note on the trigger.

## Port record (md5 vs `1on1_sb/frontend/src`)

**Identical (9):**
- `components/Icons.tsx`. The only diff vs the old target was the added `IconLogout`.
- `components/appShell.css`, `components/ErrorBoundary.tsx`, `components/errorBoundary.css`
- `pages/dashboard.css`, `pages/profile.css`
- `lib/useResource.ts`
- `features/profile/types.ts`, `features/profile/ReviewsSection.tsx`

**Intentional diffs (6):**

| File | Change | Why |
|---|---|---|
| `components/AppShell.tsx` | AiPanel and its button removed | AI parked |
| | Unread-count fetch replaced by `unreadCount = 0` | Notifications wave |
| | Feed/Discover/Sessions/Notifications nav entries get no `to`, so they use the donor's own "Soon" placeholder | Without a route they would hit the catch-all and land on `/` |
| | Bell link removed, search input `disabled`, `/offerings` link turned into text | Same reason |
| | Imports moved to `usersApi` | |
| `pages/Dashboard.tsx` | Rewritten body: same layout and `.db-*` classes, each card shows its true empty state, plus one live "View your profile" action | Every donor panel (feed, composer, bookings, offerings, Discover chips) needs a later-wave endpoint. A header comment lists which wave each panel belongs to. |
| `pages/Profile.tsx` | Imports moved to `usersApi` | |
| | Offerings, BookingModal, "Book 1-on-1", ReviewsSection and CertificationsSection removed | Their endpoints are later waves |
| | Error card links to `/dashboard` instead of `/search` | `/search` has no route yet |
| `features/profile/ProfileEditForm.tsx` | Skills field and its diff logic removed; import moved | No skill tables, and the server answers 400 to `skills` |
| `features/profile/api.ts` | Imports from `usersApi` | |
| `features/profile/CertificationsSection.tsx` | `safeHttpUrl` imported from `usersApi` | |

CertificationsSection and ReviewsSection are ported but not rendered, so tree-shaking leaves them out of the bundle.

## API contract decisions (spec = 1on1_sb UserController / ProfileService / FollowService)

- **`PATCH /api/users/me`, not PUT.** The brief said PUT, but the donor UI calls PATCH and is ported verbatim.
- **Response shape:**
  - `followedByViewer` is `null` when the viewer is anonymous or viewing their own profile.
  - `self` is a boolean.
  - Email is never in a profile response.
- **Follow:**
  - `201` when a new edge is created, `200` when it already exists.
  - `400 "You cannot follow yourself"`.
  - `404 "User not found"`.
- **Unfollow:** always `204`, even when the target doesn't exist (donor parity).
- **Bad UUID:** `400` before any query runs, so pg never raises 22P02 → 500.
- **Empty rich-profile fields:** `skills/experience/education/projects/links` are `[]`, `coverUrl` is `null` and `metadata` is `{}`. Those tables don't exist yet (data-model §12, "add when the profile UI exists").
- **PATCH validation:**
  - `skills/links/metadata/coverUrl` are rejected with 400 "cannot be edited yet" rather than silently dropped.
  - `avatarUrl` must be http(s).
  - `timezone` is validated with `Intl.DateTimeFormat`.
  - Length limits match the VARCHAR sizes in 0002.
- **Optional-auth GET:** it reuses `requireAuth` and treats its 401 as anonymous, so `middleware/requireAuth.js` stays unedited.

## Open questions / follow-ups for the orch

1. **No 401 refresh-and-retry in `usersApi.request()`.** After the 15-minute access token expires, a profile call fails until reload. The retry has to share AuthProvider's single-flight refresh promise, so it belongs in `lib/api.ts` (peer 1). Suggested next step: peer 1 exports a generic sender with the retry, and `usersApi.ts` drops its copy. `logout` should also move to `api.ts`.
2. **Google sign-in never reaches `/oauth2/callback`.** `googleAuth.js:195` redirects to `config.frontendUrl`. The route is wired, but the round trip lands on `/`. That's peer 1's call (backend redirect target).
3. **Rich profile (skills, links, experience, education, projects, cover, metadata).** This needs migrations 0011+ (`skill`, `user_skill`, `user_link`, …) and the PATCH replace-set logic. Should it be its own parcel or ride the next wave?
4. **Memory double divergence.** A `fullName` edited through PATCH shows on profiles but not in `/api/auth/me` under `USER_REPOSITORY=memory`, because the overlay is invisible to the user store. pg reads one column, so production is unaffected. This is documented in `profileRepository.memory.js`.
5. **Frontend retro-comment debt.** The md5-identical donor files carry donor comment density, not the house 1-comment-per-line style. Every line I wrote is commented.

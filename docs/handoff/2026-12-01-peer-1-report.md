# Peer 1 (c7) report — auth feature, 2026-12-01

Scope: verify the uncommitted PG repository work, port the OAuth callback page
and route guard, add `updateUser` to AuthContext. No production changes made.
Nothing staged or committed.

## Gate results (all re-runnable)

| # | Gate | Result |
|---|---|---|
| 1a | `node --test "tests/**/*.test.js"` in-memory | **124/124 pass** (count includes peer 2's `users.test.js`) |
| 1b | same with `USER_REPOSITORY=pg` + `TEST_DATABASE_URL` → local test DB | **146 pass, 0 fail, 1 skip**; run twice back to back on the same DB, both green |
| 2 | node-pg-migrate up → down×3 (to empty) → up | clean. `0001_extensions`, `0002_identity`, and peer 2's `0010_follow` all reversible |
| 3 | `pnpm --filter 1on1-frontend run typecheck` / `build` | exit 0 / exit 0 |
| 4 | curl against the PG repo | register 201, login 200, bad password 401, refresh 200, refresh 200, replay of the old cookie 401 |

The DB check after gate 4 shows the rotation chain is right: one login family,
two rotations, each spent row's `replaced_by_id` pointing at its successor, and
exactly one live token.

### How the PG gates were run: a throwaway cluster, not the Postgres service
- The `postgresql-x64-18` service needs a password. No local credential exists
  for it: `pgpass.conf` holds only a Supabase entry. I did not search other
  repos for one. **I did not touch the service, `oneonone_dev`, or anything else on it.**
- Instead I ran `initdb` with the same PG 18.6 binaries into the session
  scratchpad, then `pg_ctl` started it on **port 55432**, listening on localhost
  only with trust auth. Database: `oneonone_1on1_test`.
- It is still running. Stop it with
  `pg_ctl -D <scratchpad>\pg18 stop` (the path is in the session's scratchpad).
  Deleting the folder removes it completely.
- **Trap found:** the repo-root `.env` sets `DATABASE_URL`/`TEST_DATABASE_URL` to
  `127.0.0.1:5432/oneonone_prod` and `/oneonone_test`. Those are tunnel-shaped
  URLs aimed at Lightsail. `migrate:test` and `test:pg` load `../.env` through
  `--env-file-if-exists`, so running either without explicit env overrides
  would target whatever is listening on 5432. I always set both variables
  explicitly. Node's `--env-file` and dotenv never overwrite a variable that is
  already set.

## Findings and fixes

1. **The live `/refresh` did not use the fused CTE**, which the contract in
   `1on1/CLAUDE.md` requires. `rotateRefreshToken()` existed in
   `userRepository.pg.js` but the facade deliberately did not export it. The
   route did `consumeRefreshToken()` and then `issueSession()` → `saveRefreshToken()`,
   so it ran two statements.
   - It was still replay-safe, because the consume is a single conditional UPDATE.
   - But every rotation started a new `family_id`, which leaves reuse detection
     nothing to revoke.
   - There was also a crash window between the two statements in which neither
     token was valid.

   **Fix:**
   - Added `rotateRefreshToken` to `userRepository.memory.js`. Its body has no
     `await`, so it is atomic on one thread.
   - Re-exported it from the facade, and rewrote the "deliberately not exported"
     comment to record the reversal.
   - Added `rotateSession(res, presented)` to `lib/session.js`.
   - `/refresh` now calls `rotateSession`.
   - `consumeRefreshToken` stays, for logout only.
2. **The PG tests were not rerun-safe.** `refreshRotation.test.js` and
   `userRepositoryPg.test.js` used fixed hashes such as `'a'.repeat(64)`, so the
   second run on a persistent DB failed with `23505 uq_refresh_token_hash`.
   **Fix:** a `freshHash()` helper that returns 32 random bytes as hex, which
   fits CHAR(64). The deliberate unknown-hash literal at `userRepositoryPg.test.js:321`
   is left as it is.
3. **Google success redirect:** it was `FRONTEND_URL`, and is now
   `FRONTEND_URL/oauth2/callback`. No token goes in the URL. `google.test.js:306`
   and `:327` were updated to match.
4. The pg repo SQL matches the contract: `revoked_at` (never `consumed_at`), the
   `AND revoked_at IS NULL` guard on every revoking UPDATE, and
   `app_user.verification_status` with a CHECK constraint (UNVERIFIED, PENDING,
   VERIFIED, REJECTED). `01-data-model.md` already documents
   `verification_status`, `family_id` and `replaced_by_id`, so I have no
   amendments to send.

## Files I changed (all in my partition, except one)

**Backend:**
- `src/repositories/userRepository.js`
- `src/repositories/userRepository.memory.js`
- `src/routes/auth.js`
- `src/routes/googleAuth.js`
- `tests/google.test.js`
- `tests/refreshRotation.test.js`
- `tests/userRepositoryPg.test.js`
- **`src/lib/session.js` is not in the ownership table.** I claimed it as auth
  code because it is "the single place a session is created". Please add it to
  peer 1's row, or tell me to move the function.

**Frontend:**
- `pages/OAuthCallback.tsx` (new)
- `pages/oauthCallback.css` (new)
- `components/RequireAuth.tsx` (new)
- `lib/auth.tsx` (adds `updateUser`)
- `lib/api.ts` (comment only)

`Login.tsx` already rendered all four `?error=` codes, so it needed no change.
`api.ts` had no TODO on `googleAuthorizeUrl()`; I corrected its comment to
describe the new redirect.

## Exports for peer 2 (App.tsx wiring)

- `frontend/src/pages/OAuthCallback.tsx`: **default** export `OAuthCallback`.
  - Route: `/oauth2/callback`, public.
  - It waits for AuthProvider's `loading`; it does not call refresh a second
    time, because the cookie is single-use.
  - On success it goes to `/dashboard`.
  - If there is no user, or the URL has `?error=`, it goes to `/login?error=<code>`.
- `frontend/src/components/RequireAuth.tsx`: **named** export `RequireAuth`.
  - It is a layout route that renders `<Outlet/>`. Use it as
    `<Route element={<RequireAuth/>}> …logged-in routes… </Route>`.
  - Unauthenticated users get `<Navigate to="/login" replace state={{from}}/>`.
- `useAuth().updateUser(changes: Partial<UserResponse>): void` merges changes
  into the in-memory user. It makes no network call. If no one is signed in, it
  does nothing.

## Intentional diffs vs `1on1_sb` (donor md5s were verified after the copy)

- `OAuthCallback.tsx` (`2d3b5bd91de2f209050dde9f2ae2a18c`):
  - Removed `takeReturnPath`, because 1on1's auth has no such function, and
    `restoreError`, because `useAuth()` exposes only user, loading, setSession
    and updateUser.
  - Removed the in-page failure card and the donor's six Spring-named reason
    codes. Errors are forwarded to `/login?error=`, because Login already has
    the wording for each code.
  - Dropped the `Link` import, which nothing uses after these removals.
- `oauthCallback.css` (`99bae560cd05f1df3ccc02c2cd5d3e2f`): removed `.oa-code`,
  which the removed failure card used, and added a `prefers-reduced-motion` rule.
- `RequireAuth.tsx` (`15c16ab62a2534cd5a4942a22b0ef4fe`): the redirect is now
  `state={{from}}` instead of `?next=`. The loading behaviour is unchanged: it
  shows a visually hidden status and never redirects early.
- Every code line in all three files now carries a comment saying why.

## Production steps that need Teja's approval (orch to request; I did none of them)

Do them in this order:

1. **Lightsail snapshot first.** The box has 0 snapshots and is the only copy of
   the production data. Take a manual instance snapshot and confirm it shows as
   `available` before step 3.
2. **Rotate the `oneonone_app` password: yes, required.** It sits in plaintext at
   `ba393d3:scripts/setup-lightsail-server.sh:58` in a public repo. Rewriting
   history does not un-leak it.
   - The working copy of the script now generates a random password (line 107)
     and runs `ALTER USER` (line 115). Re-running that block on the box, or a
     manual `ALTER USER oneonone_app WITH ENCRYPTED PASSWORD …`, rotates it.
   - After rotating, update `DATABASE_URL` in the box's `.env`, restart the app,
     and confirm `/api/health` and a login still work.
   - Also confirm that Postgres on the box is not reachable from the internet.
     Run `ss -ltnp | grep 5432`: it should bind `127.0.0.1` only. Then check
     that the Lightsail firewall has no 5432 rule. If the port was exposed, the
     leak was exploitable, not just embarrassing.
3. **Run the migrations on Lightsail:** `0001_extensions`, `0002_identity`, and
   `0010_follow` if peer 2's work ships in the same release.
   - Run them on the box with its own env (`pnpm --filter 1on1-backend migrate:up`).
   - `0001` creates extensions (`btree_gist`, `pg_trgm`, `unaccent`), so it needs
     a role allowed to create them; the earlier note said a superuser step is
     pending.
   - Check `pgmigrations` first, in case an earlier session ran any of them.
4. **Set `USER_REPOSITORY=pg` on the box**, or leave it unset with
   `NODE_ENV=production`. The memory store refuses to boot in production.
5. **Before Google goes live:** add `https://<api-domain>/api/auth/google/callback`
   to the Google console, and redeploy the frontend so that `/oauth2/callback`
   exists. It needs peer 2's App.tsx route; until then, the SPA catch-all
   falls back to `/`.

## Open questions and gaps

- `/dashboard` is not a route yet (peer 2). Until it is, Google sign-in lands
  on `/` through the catch-all.
- Login ignores `location.state.from` and always goes to `/`, so the
  `state.from` that RequireAuth passes does nothing yet. It also cannot survive
  the Google round trip, because that is a full page reload. Returning someone
  to the page they came from after Google sign-in would need a short-lived
  `sessionStorage` entry holding only the path. That is a separate parcel.
- If the API is down when OAuthCallback runs, the user lands on
  `/login?error=google_failed`, which blames Google. This is because `auth.tsx`
  does not tell a network error apart from a refused cookie.
- Reuse detection is still not implemented. When a token that has already
  been spent is presented again, the server answers 401 but does not revoke
  the rest of that family. The `family_id` lineage that detection needs now
  exists.

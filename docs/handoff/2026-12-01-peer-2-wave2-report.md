# Peer 2 (9c) wave 2 report: people search (Search page + `GET /api/users/search`)

Orchestrator: `1on1-a3`. Nothing is staged or committed.

## Gates (re-run them yourself)

| Gate | Command | Result |
|---|---|---|
| Backend, default (memory) | `cd backend && node --test "tests/**/*.test.js"` | **131 pass / 0 fail**: 124 from before this wave plus 7 new in `search.test.js`. Hermetic. |
| Backend, Postgres | `USER_REPOSITORY=pg DATABASE_URL=postgresql://postgres@localhost:55432/oneonone_1on1_test node --test tests/search.test.js tests/users.test.js` | **20 pass / 0 fail**. This is also the **first real-Postgres run of wave 1's** `profileRepository.pg.js` and `trg_follow_counts`; the counters move exactly once. |
| Index check | `EXPLAIN` with `enable_seqscan = off` on the cluster | `full_name ILIKE '%anan%'` gives a **Bitmap Index Scan on `ix_app_user_name_trgm`**. The `lower(full_name) LIKE` form gives `Seq Scan … Disabled: true`, meaning the index can't be used. |
| Typecheck / lint / build | `pnpm --filter 1on1-frontend run typecheck` / `lint` / `build` | All three exit 0, on peer 1's Vite 8.4.0. The build prints a chunk-size warning only (bundle over 500 kB). |
| Browser | headless Chrome via CDP (scratchpad `shoot-search.mjs`) | After signup I typed "anan" into the **real top-bar search box** and submitted. It went to `/search?q=anan`, showed "2 people" (Ananya Iyer and Ananya Rao), let me Follow from a card, and still showed `Following` after a reload. |

## Migrations

**None added, so nothing is pending for this wave.** Search uses objects that already exist:
- `pg_trgm` from 0001
- `ix_app_user_name_trgm` from 0002

`0011`–`0019` stay unused. Wave 1's `0010_follow` is already applied on both the cluster and prod. Its *down* step was not exercised: dropping `follow` while peer 1 might be testing on that shared cluster wasn't worth the risk.

## Postgres approach: ILIKE + pg_trgm GIN, not tsvector

- **The query is a name fragment** ("anan", "rao"), not words in running text.
  - pg_trgm indexes substrings, so `ILIKE '%anan%'` finds "Ananya".
  - tsvector matches whole lexemes, so "anan" would find nothing. It would also need a new column, an index and an update trigger.
- **The index already exists.** I proved it is used with the EXPLAIN in the gates table.
- **ILIKE must be on the bare column.** `lower(full_name)` can't use the index. 1on1_sb measured 53 ms with a seq scan versus 17 ms with the index at 100k rows, and my EXPLAIN reproduces it.
- **The WHERE clause only includes filters that were sent.** A static `$1 IS NULL OR …` could lose the index under a generic prepared plan.
- **Injection:**
  - All values are bound parameters, so there is no SQL injection.
  - `%`, `_` and `\` in user input are escaped, so `%` is a literal percent sign and not "match everything". Parameter binding alone doesn't stop that kind of pattern injection.
- **Deferred, noted:** `unaccent` (0001) is not applied. Wrapping the column in `unaccent()` would defeat the index. A fix needs an immutable unaccent wrapper plus an expression index, which means a migration. That is a later parcel.

## Endpoint contract: `GET /api/users/search`

- **Parameters:**
  - `q` (name substring, ≤100 chars)
  - `location` (substring, ≤120)
  - `provider=true|false`
  - `page` (0-based, ≤500)
  - `size` (default 20, **clamped to 1..50**)
- **Response:** `{ content: UserSummary[], page, size, totalElements, totalPages, hasNext }`.
  - `UserSummary` = `id, username, fullName, headline, avatarUrl, location, isProvider, ratingAvg, ratingCount, followedByViewer`. This is the donor's search-card shape, the same card data Profile shows, plus `followedByViewer`.
  - `totalElements` comes from a separate COUNT, so it stays correct on a page past the end.
- **Order:** `follower_count DESC, full_name ASC, id ASC`. That is the donor's relevance proxy plus `id`, so the order is total and no row can appear on two pages.
- **Who appears:** only `account_status = 'ACTIVE'` accounts (donor rule; suspended accounts stay reachable by direct link).
- **Errors (400):**
  - `skill` given: "Skill search is not available yet." There are no skill tables, and an empty page would wrongly read as "nobody knows React".
  - a repeated param (`?q=a&q=b`)
  - a non-integer, negative or over-deep `page`
  - a bad `provider` value
  - an over-long `q`
- **Differences from the donor:**
  - **Auth required (401).** 1on1_sb's search was public. You confirmed the change: it blocks anonymous enumeration of the user directory. Single profiles stay public through `GET /:id`.
  - Escaping LIKE metacharacters is new; the donor passed `%`/`_` straight through.
  - The page-depth cap is new.
- **Express 5 readiness:**
  - no bare `*` paths
  - every async handler is wrapped (Express 5 also catches these natively)
  - `req.query` is only read, never assigned (it is a getter in Express 5)

## Files

**Backend**
- `src/routes/users.js`: the `GET /search` handler, its query parsers and caps. It is registered before `/:id`.
- `src/repositories/profileRepository.pg.js`: `searchUsers` (plus `likeContains`).
- `src/repositories/profileRepository.memory.js`: `searchUsers`, with the same filters, order and shape as pg. It imports `listUsers`.
- `src/repositories/profileRepository.js`: the `searchUsers` export.
- `src/repositories/userRepository.memory.js`: **one appended export, `listUsers()`**, granted by the orch. It is commented and deliberately left off the facade and the pg side.
- `tests/search.test.js`: 7 tests covering 401, match plus card shape plus followedByViewer, no match, the size cap and paging, literal `_`/`%`/SQL-injection input, the location/provider filters, and bad params as 400.

**Frontend**
- `pages/Search.tsx` and `pages/search.css` are new (see the port record below).
- `lib/usersApi.ts`:
  - adds `searchPeople()` and `UserSummary`
  - its header now marks the 401 retry as **PENDING peer 1's export from `lib/api.ts`**, which isn't there yet (checked at report time)
- `App.tsx`: `/search` route inside `RequireAuth`.
- `components/AppShell.tsx`: the top-bar search box is enabled again, and the Discover nav links to `/search`.
- `pages/Profile.tsx`: the "Discover People" link to `/search` is back (the donor original).
- `pages/Dashboard.tsx`: the empty-feed copy links to Discover, and the header comment is updated.

## Port record (md5 vs `1on1_sb/frontend/src`)

- `pages/search.css`: **identical**. All 18 tokens it uses already exist in `index.css`.
- `pages/Search.tsx`: **intentional diffs**:
  1. Imports come from `usersApi` instead of `lib/api` and `lib/types`.
  2. The `QUICK_SEARCHES` chips are removed. Phrases like "React · 3+ years · free sessions" can never match a name substring, so they would always return "No one matched".
  3. The skill filter field and the `skill` key in `Filters` are removed (no skill tables; the server would answer 400).
  4. Copy now says "Find people by name and location" and "try part of the name", so the page only claims what search can do.

## Open questions

1. **401 retry.** `usersApi.request()` is still the local sender. I'll switch it over once peer 1 exports the shared refresh-and-retry from `lib/api.ts`. Until then, an access token older than 15 minutes shows as a 401 error on Search and Profile.
2. **Accent-insensitive search** (`unaccent` with an expression index) needs a migration. Should it go in the rich-profile parcel along with skill search?
3. **Bundle size.** Vite 8 warns about a chunk over 500 kB. `React.lazy` for the signed-in routes would cut the first-load size for the landing page. Peer 1 owns the Vite config, so which of us should take it?

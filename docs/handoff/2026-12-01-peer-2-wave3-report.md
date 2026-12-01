# Peer 2 (9c) wave 3 report: Feed (posts, likes, comments, timeline) + route splitting

Orchestrator: `1on1-a3`. Nothing is staged or committed. The orch commits.

## Gates (re-run them yourself)

| Gate | Command | Result |
|---|---|---|
| Hermetic backend | `cd backend && node --test "tests/**/*.test.js"` | **143 pass / 0 fail**. 12 tests are new: `feed.test.js` 5, `posts.test.js` 7, including 2 for the visibility/IDOR guard. |
| Migrations | my own PG 18 cluster: `initdb` into the session scratchpad, `:55433`, localhost-only, trust auth; `node node_modules/node-pg-migrate/bin/node-pg-migrate.js --migrations-dir migrations up` / `down` / `up`, with `DATABASE_URL` set explicitly | On an empty DB, 0001, 0002, 0010 and 0020 applied, then 0020 went **down, then up again, cleanly**. Earlier the same up/down/up passed on peer 1's :55432 before it was stopped. |
| Backend on Postgres | `USER_REPOSITORY=pg DATABASE_URL=…:55433/oneonone_1on1_test node --test tests/feed.test.js tests/posts.test.js tests/users.test.js tests/search.test.js` | **32 pass / 0 fail**. This exercises the triggers, the microsecond keyset cursor and the visibility predicate on real SQL. |
| Frontend | `pnpm --filter 1on1-frontend run typecheck` / `lint` / `build` | All exit 0 on the upgraded tree. **No chunk warning.** Entry is 48.7 kB, the Feed chunk 19.5 kB. |
| Browser | headless Chrome via CDP (scratchpad `shoot-feed.mjs`), backend on the **pg** cluster | Steps: B registers and posts; A registers and follows B; A clicks the Feed nav link. **B's post shows in A's `/feed`.** A clicks Like, reloads, and the button still reads `aria-pressed="true"` with count 1. |

My cluster is **stopped** (`pg_ctl stop`). Its data dir stays in my scratchpad, and nothing of it is in the repo.

## Pending migrations (prod is untouched)

- **`backend/migrations/0020_feed.js`** creates:
  - tables `post`, `comment`, `post_like`
  - indexes `ix_post_author`, `ix_post_feed`, `ix_comment_post`, `ix_comment_author`, `ix_comment_parent`, `ix_post_like_user`
  - trigger functions `post_like_count_sync()` and `comment_count_sync()`, with triggers `trg_post_like_count` and `trg_comment_count`

  It depends on `app_user` (0002). Apply it after 0010.

## Decisions (brief)

- **Keyset pagination, not OFFSET.**
  - OFFSET re-reads every skipped row, so the cost grows with depth.
  - A post published mid-scroll shifts every OFFSET boundary, so the reader sees a duplicate.
  - The `(published_at, id)` cursor is a range seek on `ix_post_author`, costs the same at any depth and is stable under inserts. The `id` tiebreak makes the order total.
  - The cursor holds `published_at` at **µs precision**, formatted by `to_char` in UTC. A millisecond JS `Date` would skip rows inside the same millisecond.
  - The cursor is opaque base64url and strictly validated. A forged one is a 400.
  - The test inserts a post between page 1 and page 2 and asserts exactly the original 7 posts, newest first, each once.
- **Like/comment counts are kept by triggers, not COUNT on read.**
  - A 20-post page would need two correlated aggregates per post on every render.
  - The doc already denormalises these counters and warns they drift unless updated in the same transaction. Triggers cover every write path; `trg_follow_counts` (0010) set the pattern.
  - `comment_count` counts live comments, so the trigger also fires on `UPDATE OF deleted_at`.
- **Visibility (the IDOR peer 1 found): fixed with one shared predicate.**
  - `VISIBLE_TO_VIEWER` in `postRepository.pg.js`, mirrored by `canSee()` in the memory double. The rules: own post always; PUBLIC for anyone; FOLLOWERS for followers; PRIVATE for the author only; never for deleted posts or DELETED authors.
  - The feed is that predicate AND "author is self or followed", so the two can't drift.
  - Routes load posts **only** through `findVisiblePost(id, viewer)`; the unscoped `findPost` no longer exists.
  - Read, like, comment, comment-list, comment-delete **and post-delete** all answer **404** for a post you can't see. I also routed delete through it, a step past the orch's suggestion: a 403 there would confirm a PRIVATE post exists.
  - `POST /api/posts` accepts `visibility` (default PUBLIC). An invalid value is a 400, never silently PUBLIC.
- **Text-only this wave.** `IMAGE` is a 400 ("Image posts are not available yet."). Blobs never go in Postgres, and S3 presigned upload is a later parcel. TEXT, LINK and CODE are created. Only the columns a type uses are stored; the donor stored stray `linkUrl`s on TEXT posts.
- **Comments use OFFSET page/size, capped at 50.** A single post's thread is small, it is read in order, and the ported drawer's "Show more" already speaks page numbers.
- **Comment delete is comment-author only.** The post's author gets 403 on other people's comments, as the brief says.
- **Express 5:** no bare `*` routes, async handlers wrapped, `req.query` only read. **React 19:** no new APIs; `lazy`/`Suspense` work on both 18 and 19.

## API contract (new vs 1on1_sb)

The donor had **no like endpoint, no `likedByViewer`, no comment delete**, plus an in-memory ranked feed paged with page/size. New here:
- `GET /api/feed?cursor&size` returns `{content, size, hasNext, nextCursor}`.
- `POST /api/posts/:id/like` returns 201 for a new like and 200 if already liked; `DELETE` returns 204. This is the follow idiom.
- `DELETE /api/posts/:id/comments/:commentId` returns 404, 403 or 204.
- `FeedPost` gains `likedByViewer` and drops `repostCount`/`bookmarkCount`, which had no feature behind them.

Kept from the donor:
- `POST/GET/DELETE /api/posts/:id`, comments list/create, error sentences ("Post not found", "You can only delete your own posts", per-type validation messages).
- 201 + `Location` on create.
- Soft delete, with a second delete returning 404.

## Files

**Backend (new)**
- `routes/feed.js`
- `routes/posts.js`
- `repositories/postRepository{,.pg,.memory}.js`, using the same `activeRepository` selector as profiles
- `migrations/0020_feed.js`
- `tests/feed.test.js`, `tests/posts.test.js`

**Backend (edited)**
- `server.js`: mounts `/api/feed` and `/api/posts`.

**Frontend (new)**
- `lib/feedApi.ts`: `FeedPost`, `FeedPage`, `PostType`, `fetchFeed`, `likePost`, `unlikePost`, `shortAge`.

**Frontend (edited)**
- `App.tsx`:
  - **React.lazy** for Dashboard, Profile, Search, Feed, Login, Register and OAuthCallback. Landing stays static because it is the first paint.
  - `Suspense` inside the ErrorBoundary, so a chunk that fails to load is caught.
  - a `DelayedFallback` that stays invisible for 300 ms, so fast loads never flash.
  - the `/feed` route inside `RequireAuth`.
- `components/AppShell.tsx`: the Feed nav entry is live.
- `lib/usersApi.ts`: `request()` is now a one-line call to peer 1's `apiRequest`, so the shared single-flight 401 refresh + retry applies. That closes the wave-1/2 open item.

**Docs**
- `docs/architecture/01-data-model.md` §6: notes on the triggers, the visibility predicate and the keyset.

## Port record (md5 vs `1on1_sb/frontend/src`): all 6 intentional

| File | Diff |
|---|---|
| `pages/Feed.tsx` | Imports moved to `feedApi`/`usersApi`. Like is now a real optimistic toggle (`aria-pressed`). Repost/bookmark figures removed. PollBlock and the IMAGE/VIDEO/POLL branches removed. "Show older posts" pages through `nextCursor`. Header notes updated. |
| `pages/feed.css` | Added `.fd-act[aria-pressed="true"]` (brick colour) and `.fd-act:disabled`. The donor rules are untouched, including now-unused poll/media rules, kept for the media parcel. |
| `features/feed/Composer.tsx` | IMAGE option, field and validation removed. Imports moved. Header comment rewritten. |
| `features/feed/types.ts` | `CreatablePostType` no longer includes IMAGE; `mediaUrl` dropped from the request; import path changed. |
| `features/feed/api.ts` | Imports come from `usersApi`/`feedApi`. |
| `features/feed/CommentsDrawer.tsx` | Imports `initialsOf`/`shortAge` from `usersApi`/`feedApi`. |

I skipped `media.ts` and `media.check.ts`: they are dead code in the donor and import a `safeReturnPath` that 1on1 doesn't have.

## Open questions

1. **The composer has no visibility picker.** The API accepts FOLLOWERS/PRIVATE, but the UI always posts PUBLIC. Should the picker be added in the media/composer parcel?
2. **Profile timeline.** `ix_post_author` is ready for "posts by user X", but Profile doesn't show posts yet. Is that a later small parcel?
3. **No notifications on like.** The donor service would have emitted `NEW_LIKE`, but the Notifications wave hasn't happened. Likes create none today.

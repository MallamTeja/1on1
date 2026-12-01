# 03 — Profiles, following, and people search

> How 1on1 shows a person's profile, lets you edit your own, keeps the follow graph and its counters correct, and finds people by name without leaking the directory.
> Every claim links to the line that makes it true. When code and comment disagree, this guide follows the code and says so.

**Read first:** [`backend/src/routes/users.js`](../../backend/src/routes/users.js) (341 lines). It is the whole HTTP surface for this chapter. Prerequisite: [02-auth.md](02-auth.md), for `requireAuth` and the Bearer token.

---

## 1. Endpoints

Mounted at `/api/users` ([server.js L355](../../backend/src/server.js#L355)). Route order matters: `/me` and `/search` are registered **before** `/:id`, so the router never parses `"me"` as an id ([users.js L92](../../backend/src/routes/users.js#L92)).

| Method | Path | Auth | Request | Success | Errors |
|---|---|---|---|---|---|
| GET | `/api/users/me` | **required** | none | 200 ProfileResponse, `self: true`, `followedByViewer: null` | 401, 404 if the account was deleted after the token was issued |
| PATCH | `/api/users/me` | **required** | partial `{ fullName?, headline?, bio?, location?, avatarUrl?, timezone?, isProvider? }` | 200 ProfileResponse | 400 validation, 401, 404 |
| GET | `/api/users/:id` | **optional** | none | 200 ProfileResponse with viewer context | 400 malformed UUID, 404 `User not found` |
| POST | `/api/users/:id/follow` | **required** | no body | **201** new edge, **200** already following, no body | 400 malformed id or **self-follow**, 401, 404 unknown target |
| DELETE | `/api/users/:id/follow` | **required** | no body | **204 always** | 400 malformed id, 401 |
| GET | `/api/users/search` | **required** | `?q&location&provider&page&size` | 200 `{ content, page, size, totalElements, totalPages, hasNext }` | 400 bad param, 401 |

Error bodies are `{ message }`, which is this repo's shape, not Spring's `ApiError`. [`api.ts`](../../frontend/src/lib/api.ts#L124) reads only `.message` ([users.js L18-19](../../backend/src/routes/users.js#L18)).

**Spec, not port.** The status codes and JSON keys match 1on1_sb's `UserController`/`ProfileService`, so the byte-for-byte-ported `Profile.tsx` works unchanged. The Java was *read*, not *copied* ([users.js L13-23](../../backend/src/routes/users.js#L13)). Two deliberate differences:

- **PATCH, not PUT.** The donor UI calls PATCH.
- **Rich-profile arrays come back empty**: `skills`, `experience`, `education`, `projects`, `links`. Their tables do not exist yet. "Empty is the truth, not placeholder data" ([users.js L77-83](../../backend/src/routes/users.js#L77)).

---

## 2. Profiles: read and edit

### `GET /api/users/:id`: public read with optional auth

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser (Profile.tsx)
    participant R as users.js
    participant A as requireAuth
    participant P as profileRepository
    B->>R: GET /api/users/:id (Bearer optional)
    R->>A: optionalAuth calls requireAuth with a next that ignores errors
    alt valid token
        A-->>R: req.user set from the token sub
    else missing or invalid token
        A-->>R: req.user stays undefined (anonymous, NOT 401)
    end
    R->>R: parseId, UUID regex or 400
    R->>P: findProfile(id)
    P-->>R: profile, or null if missing or DELETED
    alt null
        R-->>B: 404 User not found
    else viewer present and not self
        R->>P: isFollowing(viewer, id)
        P-->>R: true or false
        R-->>B: 200 followedByViewer true or false, self false
    else anonymous or self
        R-->>B: 200 followedByViewer null
    end
```

The design choices:

- **`optionalAuth` reuses `requireAuth`** ([users.js L63-66](../../backend/src/routes/users.js#L63)) and ignores its error. There stays **one definition of a valid token**. An invalid token degrades to anonymous instead of failing the request ([users.test.js L101](../../backend/tests/users.test.js#L101)). Why: a public profile link should open even with a stale tab.
- **UUIDs are validated before any query** ([L45-53](../../backend/src/routes/users.js#L45)). If a non-UUID string reaches a `uuid` column, Postgres raises `22P02`, which would surface as a 500 instead of the client error it really is.
- **`self` is computed from `viewerId === profile.id`** ([L71](../../backend/src/routes/users.js#L71)), never from anything the client sends.
- **`followedByViewer` has three values** ([L86](../../backend/src/routes/users.js#L86)): `true`/`false` for a signed-in viewer looking at someone else, and `null` for anonymous viewers or yourself. "Do I follow me?" has no meaningful answer, so the UI hides the button.
- **`isFollowing` runs only when its answer will be used** ([L299](../../backend/src/routes/users.js#L299)). That saves one query on anonymous and self views.
- **DELETED accounts read as missing** ([profileRepository.pg.js L57](../../backend/src/repositories/profileRepository.pg.js#L57)). SUSPENDED accounts stay readable by link but are hidden from search ([§5](#5-people-search)).

### `PATCH /api/users/me`: validated partial update

[`parseProfilePatch`](../../backend/src/routes/users.js#L131) turns the raw body into an **allowlisted** patch:

| Rule | Code | Why |
|---|---|---|
| Absent key means untouched. `""`, whitespace or `null` means clear to NULL. | [`optionalText` L112](../../backend/src/routes/users.js#L112) | Real PATCH semantics. A form can clear one field without re-sending every other field. |
| `fullName` blank gives 400, not a clear | [L146-155](../../backend/src/routes/users.js#L146) | The column is `NOT NULL`. A name is shown everywhere. |
| Length caps 120 / 200 / 120 / 2048 | [L157-161](../../backend/src/routes/users.js#L157) | They mirror the `VARCHAR` sizes from migration 0002. An over-long value would otherwise fail in Postgres with `22001` and become a 500. |
| `avatarUrl` must be `http(s)://` | [L164-166](../../backend/src/routes/users.js#L164) | It renders as `<img src>`. A `javascript:` or `data:` URL must never become stored, shared content. The frontend checks again in [`safeHttpUrl`](../../frontend/src/lib/usersApi.ts#L257). |
| `timezone` is validated by `Intl.DateTimeFormat` | [L173](../../backend/src/routes/users.js#L173) | The standard library already knows every IANA zone name. No hand-written list to maintain. |
| `skills`, `links`, `metadata`, `coverUrl` give 400 `cannot be edited yet` | [L109](../../backend/src/routes/users.js#L109), [L137-142](../../backend/src/routes/users.js#L137) | **Fail loudly.** Silently dropping edits the user typed would be worse. |

The repository **allowlists columns again** ([`UPDATABLE`, profileRepository.pg.js L68](../../backend/src/repositories/profileRepository.pg.js#L68)), so a column name is never built from request input. **Pattern:** *defence in depth*. The route validates values and the repository restricts columns. `updated_at = now()` is set by hand, because no trigger maintains it yet ([L86-87](../../backend/src/repositories/profileRepository.pg.js#L86)). Tested at [users.test.js L172](../../backend/tests/users.test.js#L172).

On the frontend, the PATCH response is the **whole new profile**, so [Profile.tsx L319-325](../../frontend/src/pages/Profile.tsx#L319) renders from it directly and calls `updateUser({ fullName })` so the shell's name updates too. This avoids a refresh that would rotate the single-use cookie ([02-auth.md §6](02-auth.md#updateuser-patch-the-shell-without-a-refresh)).

---

## 3. The follow graph

### Schema

[`0010_follow.js`](../../backend/migrations/0010_follow.js):

```mermaid
erDiagram
    app_user ||--o{ follow : "follower_id (is the follower)"
    app_user ||--o{ follow : "following_id (is followed)"
    app_user {
        uuid id PK
        varchar full_name "trigram GIN ix_app_user_name_trgm"
        varchar location
        boolean is_provider
        varchar account_status "search shows ACTIVE only"
        integer follower_count "maintained by trg_follow_counts"
        integer following_count "maintained by trg_follow_counts"
    }
    follow {
        uuid follower_id PK,FK "ON DELETE CASCADE"
        uuid following_id PK,FK "ON DELETE CASCADE"
        timestamptz created_at "orders followers newest first"
    }
```

- **Composite natural PK `(follower_id, following_id)`** ([L51](../../backend/migrations/0010_follow.js#L51)), changed from 1on1_sb's UUID id plus a unique pair. Nothing references a follow row by id, so the surrogate key cost 16 bytes per row and an extra index for no reader. The PK also makes a double follow **impossible**, not just guarded against. That is what allows `ON CONFLICT DO NOTHING`.
- **`ck_follow_not_self`** ([L54](../../backend/migrations/0010_follow.js#L54)) is the backstop. The API rejects self-follow first with a readable 400 ([users.js L314](../../backend/src/routes/users.js#L314)), so a client never sees a CHECK violation turned into a 500.
- **`ix_follow_reverse (following_id, created_at DESC)`** ([L59](../../backend/migrations/0010_follow.js#L59)) serves "who follows me". The PK already serves the forward direction.

### Following: idempotent, 201 or 200

```mermaid
flowchart TD
    A["POST /api/users/:id/follow"] --> B{"Bearer token valid?"}
    B -->|no| E401["401"]
    B -->|yes| C{"id is a UUID?"}
    C -->|no| E400a["400 wrong format"]
    C -->|yes| D{"id equals my id?"}
    D -->|yes| E400b["400 You cannot follow yourself"]
    D -->|no| F{"findProfile(id) exists?"}
    F -->|no| E404["404 User not found"]
    F -->|yes| G["INSERT INTO follow ... ON CONFLICT DO NOTHING"]
    G -->|"rowCount 1"| H["trigger bumps both counters<br/>notify NEW_FOLLOWER"]
    H --> R201["201 Created"]
    G -->|"rowCount 0"| R200["200 OK, nothing changed"]
```

```mermaid
sequenceDiagram
    autonumber
    participant UI as Search.tsx or Profile.tsx
    participant R as users.js
    participant P as profileRepository.pg
    participant PG as Postgres
    participant N as notify service
    UI->>UI: optimistic flip, Following and count +1
    UI->>R: POST /api/users/B/follow
    R->>P: follow(A, B)
    P->>PG: INSERT follow (A,B) ON CONFLICT DO NOTHING
    PG->>PG: AFTER INSERT trg_follow_counts, same transaction
    PG->>PG: UPDATE app_user follower_count+1 WHERE id=B
    PG->>PG: UPDATE app_user following_count+1 WHERE id=A
    PG-->>P: rowCount 1
    P-->>R: true
    R->>N: notify(recipient B, NEW_FOLLOWER, actor A)
    R-->>UI: 201
    Note over UI,R: Repeat follow gives rowCount 0, no trigger, no notification, 200
    alt request fails
        UI->>UI: revert the optimistic flip and count
    end
```

**Why 201 vs 200:** a client can tell "followed" apart from "already was" without a body ([users.js L322-324](../../backend/src/routes/users.js#L322)). **Why `ON CONFLICT DO NOTHING`:** it gives idempotency in **one statement**, with no read-then-write race ([profileRepository.pg.js L100-110](../../backend/src/repositories/profileRepository.pg.js#L100)). A skipped insert fires no trigger, so counters cannot double-count. **The notification fires only on `created`**, so a repeat follow does not ring the bell again ([users.js L321](../../backend/src/routes/users.js#L321)).

### Unfollowing: 204 always

[users.js L329-341](../../backend/src/routes/users.js#L329). There is **no existence check**, on purpose. Unfollowing someone you never followed, or a deleted account, already reaches the desired end state. That is what idempotent DELETE means: the outcome is identical however many times you call it. A malformed id is still a 400, because that is a client bug, not a no-op.

```mermaid
stateDiagram-v2
    state "Not following (no row)" as NotFollowing
    state "Following (row exists)" as Following
    [*] --> NotFollowing
    NotFollowing --> Following: POST follow, 201, counters +1
    Following --> Following: POST follow again, 200, no change
    Following --> NotFollowing: DELETE follow, 204, counters -1
    NotFollowing --> NotFollowing: DELETE follow again, 204, no change
    NotFollowing --> NotFollowing: POST follow on self, 400
```

Tested at [users.test.js L121](../../backend/tests/users.test.js#L121) (201 then 200, counters move once), [L137](../../backend/tests/users.test.js#L137) (204 repeated), and [L152](../../backend/tests/users.test.js#L152) (self-follow 400).

### `trg_follow_counts`: trigger vs COUNT-on-read

The counters live on `app_user` and are kept correct by an `AFTER INSERT OR DELETE … FOR EACH ROW` trigger ([0010 L68-92](../../backend/migrations/0010_follow.js#L68)). It runs **in the same transaction as the edge**, so a counter can never disagree with the rows it counts.

There are three ways to show "1,204 followers":

| Approach | Read cost | Write cost | Correctness |
|---|---|---|---|
| `SELECT count(*) FROM follow WHERE following_id = $1` on every render | One index range scan per profile and per search card. It grows with popularity, and a search page of 24 cards means 24 counts. | Zero | Always correct |
| App-level `UPDATE … +1` next to the INSERT (1on1_sb's `FollowService`) | O(1) column read | Two extra UPDATEs | Correct **only while every write path remembers**. A hand-run `DELETE` in psql, a cascade from a deleted account, or a new endpoint each drift it. |
| **DB trigger (current)** | O(1) column read | Two extra UPDATEs, inside the DB | Correct for **every** path, including cascades and psql. The invariant lives in the database. |

**Why the trigger wins here:** reads vastly outnumber follows in a social product. Search also **orders by `follower_count`** ([profileRepository.pg.js L209](../../backend/src/repositories/profileRepository.pg.js#L209)), which would be a subquery per row with COUNT-on-read. The trigger keeps the read cheap without trusting the app to remember.

**Costs to know, so they do not surprise you later:**

- **Hot-row contention.** Every new follower of a popular user updates the **same** `app_user` row, so concurrent follows of that person serialize on its row lock. That is fine at this scale. A celebrity-scale app would batch counter deltas or shard the counter.
- **Bloat.** Each follow writes new versions of two `app_user` rows. Autovacuum handles it, but it is real write amplification.
- **`GREATEST(count - 1, 0)`** ([L81-82](../../backend/migrations/0010_follow.js#L81)) is a floor, not a fix. A counter that was wrong before the trigger existed cannot go negative and break the UI.
- **`FOR EACH ROW`**, not `FOR EACH STATEMENT`, so a cascading bulk delete adjusts every affected counterpart.

**Pattern:** *denormalized counter maintained by trigger*, which moves an invariant from the app into the database. The in-memory double takes the other path on purpose. It **computes** counts by scanning its edge `Set` ([profileRepository.memory.js L18-21](../../backend/src/repositories/profileRepository.memory.js#L18), [L42-49](../../backend/src/repositories/profileRepository.memory.js#L42)). With a few hundred test rows that costs nothing, and a computed value cannot drift, which is the same property the trigger buys.

---

## 4. Frontend: optimistic follow buttons

Both [Profile.tsx L125-150](../../frontend/src/pages/Profile.tsx#L125) and [Search.tsx `PersonCard` L33-56](../../frontend/src/pages/Search.tsx#L33) use the same **optimistic UI** pattern:

1. Signed out? Go to `/login` instead of spending a round trip that can only return 401.
2. Flip `following` (and, on Profile, `followerCount`) **immediately**.
3. Call [`followUser`/`unfollowUser`](../../frontend/src/lib/usersApi.ts#L116). Both go through `apiRequest`, so they share the 401 refresh and single retry from chapter 02.
4. On error, **revert** to what the server still has.
5. **Disable the button while the request is in flight** ([Search.tsx L103-105](../../frontend/src/pages/Search.tsx#L103)). The server is idempotent, but two taps mid-flight could still race to opposite end states.

Optimistic UI is safe here **because the server is idempotent**. A retry or a duplicate cannot corrupt state. It can only arrive at the same answer.

`Profile` remounts per profile with `key={targetId}` ([Profile.tsx L58-67](../../frontend/src/pages/Profile.tsx#L58)), so a follow state from person A can never leak onto person B's page. The `active` flag in the fetch effect ([L89-123](../../frontend/src/pages/Profile.tsx#L89)) drops a late response after the user has navigated away.

---

## 5. People search

### The pipeline

```mermaid
flowchart TD
    A["GET /api/users/search?q&location&provider&page&size"] --> B{"Bearer token valid?"}
    B -->|no| X401["401, no anonymous directory"]
    B -->|yes| C["queryText: single string only, trimmed<br/>q max 100, location max 120"]
    C -->|"array, too long"| X400["400 with reason"]
    C --> D{"skill param sent?"}
    D -->|yes| X400s["400 Skill search is not available yet"]
    D -->|no| E{"provider is true, false or absent?"}
    E -->|other| X400
    E -->|ok| F{"page matches digits only and is 500 or less?"}
    F -->|no| X400
    F -->|yes| G["size = clamp(size, 1, 50), default 20"]
    G --> H["likeContains escapes backslash, percent, underscore"]
    H --> I["two parallel queries:<br/>page SELECT with LIMIT and OFFSET<br/>COUNT with same WHERE"]
    I --> J["200 PageResponse envelope"]
```

### Auth required: a deliberate change from 1on1_sb

In 1on1_sb, search was **public**. Here it sits behind `requireAuth` ([users.js L244-255](../../backend/src/routes/users.js#L244)). A public, pageable list of every account is an **enumeration endpoint**: a scraper walks `page=0,1,2…` and downloads the entire membership. The orch confirmed this on 2026-12-01. A **single** profile stays publicly readable through `GET /:id`, so sharing a link still works. Tested at [search.test.js L57](../../backend/tests/search.test.js#L57).

Requiring auth does not make scraping impossible. A scraper can register. It raises the cost and ties every page to an account you can rate-limit or ban. The **page cap of 500** ([L214](../../backend/src/routes/users.js#L214)) adds a second limit: at the maximum size of 50, one query can reach at most about 25,000 rows. Deep `OFFSET` also gets slower with depth, because Postgres reads and throws away every skipped row.

### Size clamp vs page refuse: two different policies, on purpose

| Param | Out of range | Why |
|---|---|---|
| `size` | **Clamped** to [1, 50] ([L274](../../backend/src/routes/users.js#L274)) | A client asking for "a lot" still gets a useful answer. `size=0` is clamped to 1 so `totalPages` never divides by zero. |
| `page` | **400** above 500 ([L272](../../backend/src/routes/users.js#L272)) | Silently clamping page 900 to 500 would return the *wrong* rows while claiming to answer. Refusing is honest. |
| any int | `^\d{1,6}$` or 400 ([L239](../../backend/src/routes/users.js#L239)) | `Number()` would accept `"1e3"`, `" 2"` and `"1.5"`. A regex accepts only what you mean. |
| `?q=a&q=b` | 400 ([L223](../../backend/src/routes/users.js#L223)) | Express gives you an array. Refuse it instead of guessing. |

[search.test.js L93](../../backend/tests/search.test.js#L93) checks the clamp (`size=500` returns `size: 50`) and paging with no overlap. [L153](../../backend/tests/search.test.js#L153) checks every 400.

### Matching: `ILIKE` on the trigram GIN index

[`searchUsers`, profileRepository.pg.js L166](../../backend/src/repositories/profileRepository.pg.js#L166) builds:

```sql
SELECT u.id, u.username, u.full_name, ...,
       CASE WHEN $3::uuid IS NULL THEN NULL
            ELSE EXISTS (SELECT 1 FROM follow f
                          WHERE f.follower_id = $3::uuid AND f.following_id = u.id)
       END AS followed_by_viewer
  FROM app_user u
 WHERE u.account_status = 'ACTIVE'
   AND u.full_name ILIKE $1          -- only when q was sent
   AND u.location  ILIKE $2          -- only when location was sent
 ORDER BY u.follower_count DESC, u.full_name ASC, u.id ASC
 LIMIT $4 OFFSET $5
```

(The `$n` numbers move depending on which filters are present. The code appends clauses and parameters together.)

- **Index:** `ix_app_user_name_trgm`, a GIN index with `gin_trgm_ops` on `full_name`, created in [0002 L177](../../backend/migrations/0002_identity.js#L177). `pg_trgm` itself is enabled in [0001 L54](../../backend/migrations/0001_extensions.js#L54). A B-tree cannot serve `'%anan%'`, because a leading wildcard leaves no prefix to descend on. A trigram index splits names into 3-character pieces and can.
- **`ILIKE` on the bare column**, never `lower(full_name) LIKE …`. The expression form cannot use that index. 1on1_sb measured Seq Scan at 53 ms vs Bitmap Index Scan at 17 ms over 100k rows ([L159-160](../../backend/src/repositories/profileRepository.pg.js#L159)).
- **Clauses are appended only when the filter is present** ([L172-179](../../backend/src/repositories/profileRepository.pg.js#L172)), instead of one static `($1 IS NULL OR full_name ILIKE $1)`. Under a generic prepared plan, that `OR` can stop the planner from using the trigram index.
- **`ORDER BY … , u.id`** makes the order **total**. Without a unique tie-breaker, two users with equal counts and names could swap between pages, and one person could appear twice or never.
- **A separate COUNT query runs in parallel** ([L196-215](../../backend/src/repositories/profileRepository.pg.js#L196)), not `count(*) OVER ()`. A window count over a page past the end has zero rows to ride on and would report 0 total.
- **Search shows `ACTIVE` only** ([L169](../../backend/src/repositories/profileRepository.pg.js#L169)). It is stricter than profile reads, so suspended accounts drop out of discovery.

Gotcha to know: trigram indexes need at least 3 characters to narrow anything. A `q` of 1-2 characters cannot use the index for filtering and is effectively a scan. That is fine at today's size. If it ever hurts, set a minimum query length on the client.

### Why `tsvector` was rejected

Full-text search (`to_tsvector` / `@@`) matches whole **lexemes**, meaning normalized words. People type **fragments** into a people search: "anan" for *Ananya*, "rao". `tsvector` would not match "anan" to "Ananya" at all. It would also need a new column or expression index and a language config that makes no sense for personal names ("Rao" is not an English word to stem). `pg_trgm` indexes **substrings**, which fits the question exactly, and its index already existed from 0002 ([profileRepository.pg.js L153-158](../../backend/src/repositories/profileRepository.pg.js#L153)). **Rule of thumb:** use `tsvector` for prose ("find posts about system design") and trigram for names and identifiers.

### LIKE metacharacter escaping: pattern injection

Parameter binding (`$1`) already stops **SQL injection**: the input can never become SQL syntax. It does **not** stop **pattern injection**. Inside a LIKE pattern, `%` means "any run of characters" and `_` means "any one character". Those are *data* to the binder but *operators* to LIKE.

[`likeContains`](../../backend/src/repositories/profileRepository.pg.js#L145):

```js
return `%${text.replace(/[\\%_]/g, '\\$&')}%`;
```

One regex pass puts a backslash in front of every `\`, `%` and `_`, then wraps the result in `%…%` for "contains". Backslash is Postgres's default LIKE escape character.

**Worked example.** Someone types `50%_off\`:

| Step | Value |
|---|---|
| Raw `q` (after trim) | `50%_off\` |
| Each `\`, `%`, `_` gets a `\` in front | `50\%\_off\\` |
| Wrapped for "contains" | `%50\%\_off\\%` |
| Bound as `$1` in `full_name ILIKE $1` | matches names containing the literal text `50%_off\` |
| **Without escaping** | `%50%_off\%`. Here `%` matches anything and `_` matches any one character, so "50 Shades Coffee" matches too. The trailing `\%` would also escape the closing wildcard. |

More cases, all from [search.test.js L115-134](../../backend/tests/search.test.js#L115):

| Input | Escaped pattern | Result |
|---|---|---|
| `A_b xyz` | `%A\_b xyz%` | Finds `A_b xyz` only, **not** `Axb xyz` |
| `%` | `%\%%` | Only names that contain a percent sign, **not** every row |
| `'; DROP TABLE app_user; --` | `%'; DROP TABLE app_user; --%` | 200, zero matches, and the table is still there |

The last row needs no escaping at all, because none of `\ % _` appear in it. Binding alone defuses it. The driver sends the value separately from the SQL text, so the quote never closes anything.

> **Test-coverage caveat (code vs doc).** In the default hermetic run, `search.test.js` uses the **in-memory** double. Its search does `fullName.toLowerCase().includes(needle)` ([profileRepository.memory.js L134-141](../../backend/src/repositories/profileRepository.memory.js#L134)). There is no pattern language there, so `%` is literal "for free", and **`likeContains` is not exercised.** The escaping is only proven when the suite runs with `USER_REPOSITORY=pg` and a database ([search.test.js L4-6](../../backend/tests/search.test.js#L4)). Run it that way after touching `likeContains`.
>
> **Small nuance.** The comment at [L146](../../backend/src/repositories/profileRepository.pg.js#L146) says "`\` first, or the escapes … would themselves be doubled". With a **single-pass** regex there is no "first": each original character is visited once, and inserted backslashes are never rescanned. The warning applies to the chained `.replace('\\',…).replace('%',…)` form, which is a good reason to keep the single regex.

### The frontend side

[`searchPeople`](../../frontend/src/lib/usersApi.ts#L92) trims `q` and `location` and omits empty values entirely, so "any" is the absence of a filter. It sends `provider=true` only when checked and never sends `skill`. [Search.tsx L145-155](../../frontend/src/pages/Search.tsx#L145) drives the request from the URL's `?q=` plus the **submitted** filters, not the live draft, so typing does not refetch on every keystroke. The page asks for 24 results and shows "Showing 24 of 46" when `hasNext` is true, so the cap is never silent.

---

## 6. The repository seam: memory or Postgres

```mermaid
flowchart TD
    ENV["USER_REPOSITORY and NODE_ENV"] --> UR["userRepository.js<br/>validates the value once, at import"]
    UR -->|"activeRepository = pg"| UPG["userRepository.pg.js"]
    UR -->|"activeRepository = memory"| UMEM["userRepository.memory.js<br/>throws at import if NODE_ENV=production"]
    UR -- "exports activeRepository" --> PR["profileRepository.js<br/>reads activeRepository, NOT its own env var"]
    PR -->|pg| PPG["profileRepository.pg.js<br/>SQL + trg_follow_counts"]
    PR -->|memory| PMEM["profileRepository.memory.js<br/>overlay Map + edge Set<br/>also refuses production"]
    ROUTE["routes/users.js"] --> PR
    PMEM -. "findById via facade" .-> UR
    PMEM -. "listUsers, memory only" .-> UMEM
    PPG -. "joins app_user rows written by" .-> UPG
```

[`profileRepository.js`](../../backend/src/repositories/profileRepository.js#L28) imports **`activeRepository` from `userRepository.js`** instead of reading a `PROFILE_REPOSITORY` variable of its own ([L10-17](../../backend/src/repositories/profileRepository.js#L10)). The two stores are not independent. "pg profiles over memory users" would fail every follow's foreign key, because those users exist only on the heap. **One switch makes that combination impossible to configure.** **Pattern:** *make invalid states unrepresentable*, applied to configuration.

`routes/users.js` imports only the facade ([users.js L33](../../backend/src/routes/users.js#L33)) and never learns which store is live. Like `userRepository.js`, it uses top-level `await import()`, so the memory double's production guard ([memory L171-174](../../backend/src/repositories/profileRepository.memory.js#L171)) fails the boot instead of the first request.

### Why the tests are hermetic

- With `USER_REPOSITORY` unset and `NODE_ENV` not `production`, the default is **memory**. A fresh clone runs `pnpm test` with **no database anywhere**.
- The tests spawn the real `src/server.js` and talk to it over **real HTTP** ([search.test.js L15-28](../../backend/tests/search.test.js#L15)). Routing, validation, auth and status codes are all genuinely exercised. Only storage is swapped.
- The store is shared across tests in one process, so each test **tags names with a random token** and searches only for that token ([search.test.js L32-36](../../backend/tests/search.test.js#L32)). Results from other tests cannot leak into an assertion.
- The same file runs against Postgres when the shell sets `USER_REPOSITORY=pg` and `DATABASE_URL`. The repository seam makes "same tests, two stores" possible.

The double's documented divergences ([memory L13-16](../../backend/src/repositories/profileRepository.memory.js#L13)):

- A `fullName` edited through the overlay does **not** reach `/api/auth/me`. In pg, both read one column.
- Every account counts as ACTIVE.
- Counters are computed, not stored.

None of these is a bug to "fix" in a test. They are what a double trades away.

**The trade-off of hermetic tests:** they are fast and need no setup, but they cannot catch SQL-only bugs: index use, `EvalPlanQual`, LIKE escaping, trigger behaviour. That is why `refreshRotation.test.js` and `userRepositoryPg.test.js` exist, and why the pg run of `search.test.js` matters ([§5 caveat](#like-metacharacter-escaping-pattern-injection)).

---

## 7. Quick reference

| Question | Where |
|---|---|
| What decides `followedByViewer`? | [users.js L86](../../backend/src/routes/users.js#L86), [L299](../../backend/src/routes/users.js#L299) |
| Who maintains follower counts? | [0010 `trg_follow_counts` L90](../../backend/migrations/0010_follow.js#L90) |
| Why is a repeat follow 200? | [profileRepository.pg.js L104-109](../../backend/src/repositories/profileRepository.pg.js#L104) |
| Where are LIKE metacharacters escaped? | [profileRepository.pg.js L145](../../backend/src/repositories/profileRepository.pg.js#L145) |
| Size and page limits? | [users.js L209-214](../../backend/src/routes/users.js#L209) |
| Which store is live? | [userRepository.js L78](../../backend/src/repositories/userRepository.js#L78), [profileRepository.js L32](../../backend/src/repositories/profileRepository.js#L32) |

**Patterns in this chapter:** optional auth by reusing the strict middleware · validate before the database to keep 4xx out of 5xx · allowlisted PATCH in two layers · natural composite key plus `ON CONFLICT DO NOTHING` for idempotency · idempotent DELETE · denormalized counter by trigger · optimistic UI backed by an idempotent server · auth-gated directory against enumeration · clamp vs refuse · pattern-injection escaping · trigram over full-text for fragments · total ordering for stable paging · one config switch for coupled stores.

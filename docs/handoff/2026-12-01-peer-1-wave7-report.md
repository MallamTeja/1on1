# Peer 1 (c7) report — wave 7: reviews, plus three security fixes (2026-12-01)

Reviews now work end to end. A party to a COMPLETED booking can review the other party once. The provider's profile shows the rating average and count. This wave also fixed three security holes in the booking flow, one of which I found myself, and applied the doc reconciliations and the CI `.npmrc` fix.

Nothing is staged or committed, and prod was not touched. My cluster, servers and browsers are stopped.

## Gates

| # | Gate | Result |
|---|---|---|
| 1 | Backend `node --test`, in memory | **208/208** (`--test-concurrency=2`, because the machine is CPU-starved) |
| 1 | Backend on pg: throwaway cluster `:55432`, fresh DB, explicit env | **227 pass, 0 fail, 0 cancelled, 1 skipped.** This includes peer 2's suites, so their `notify()` FK fixture is fixed. |
| 2 | Migrations on a fresh DB | Up all, then down 5 (`0070`→`0030`), then up again: clean. Filename order puts `0030` before `0050` (FK) before `0070` (FK), so the deploy's `migrate:up` order is correct. |
| 3 | Frontend typecheck / lint / build | All exit 0, with no chunk warning. `bookingView.check.ts` passes **20 cases**. |
| 4 | Headless Chrome, pg backend with the clock stub | API: the booking goes ACCEPTED, the server clock moves 1 min past the agreed start, then start and complete → **COMPLETED**. UI: the requester clicks 5★ and submits on `/sessions` and sees "Thanks — you rated 5★". The provider's profile header shows **"5.0 (1 review)"**. |

The earlier pg runs that showed "cancelled" were all server-boot timeouts (`server did not become ready within 15s`) caused by CPU contention. They passed once I capped concurrency, and none were logic failures.

## Reviews design

- **Table** (`0070_reviews.js`): `review` as in §8, with these constraints:
  - `ck_review_rating` (1–5)
  - `ck_review_not_self`
  - `ck_review_body_len` (2000 chars or fewer)
  - **`uq_review_once (booking_id, reviewer_id)`**. A duplicate review raises 23505, which the API returns as 409. Because the database enforces it, two submits racing at once are also caught.
- **Rules the API enforces**:
  - Only a party to the booking may review; anyone else gets **403**.
  - The booking must be COMPLETED; otherwise **409**.
  - The rating must be valid; otherwise **400**.
  - The reviewee is always the other party, derived on the server and never taken from the client.
  - A missing request is never treated as a silent no-op.
- **No editing, by decision.** A review is a record of a finished session. Editing would need an update branch in the trigger, a time-window rule and an "edited" marker, and nobody has asked for it.
- **The aggregate is kept by a trigger** (`trg_review_rating`). It recomputes `app_user.rating_avg` and `rating_count` from the user's public reviews.
  - **Why a trigger:** those columns are read on every profile, every user card and by search, while reviews are written at most twice per session. A trigger also covers every way a review row can change, including a manual `psql` fix.
  - **Why recompute, not +1:** `like_count` in `0020` uses an increment, which is exact for a count. An average updated incrementally drifts and cannot repair itself, so this trigger recomputes. I corrected the 0070 header comment, which wrongly said likes had no counter.
- **Notification: skipped, deliberately.** 1on1_sb's `NotificationType` has no review type, and peer 2's `ck_notification_type` accepts only donor names. Reusing `SESSION_COMPLETED` would mislabel the inbox. **Proposal for peer 2:** add `NEW_REVIEW` to the type list and the CHECK; the `notify()` call is then one line in `reviews.js`.
- **Routes** (mounted in a `peer1:wave7` block in `server.js`):
  - `POST /api/bookings/:id/reviews` — leave a review.
  - `GET /api/bookings/:id/reviews` — parties only; drives the "Leave a review" button.
  - `GET /api/users/:userId/reviews` — public; the donor PageResponse plus `ratingAvg` and `ratingCount`.
- **Routing change:** `bookingsRouter`'s `POST /bookings/:id/:action` now passes unknown actions to the next router instead of answering 404. Without that it would swallow `/reviews`.

## Security fixes (all tested)

1. **Cancellation-fee bypass through reschedule** (orch finding). `reschedule` was writing the *unconfirmed* proposal into `scheduled_*`. A requester could propose a date a year away and then cancel at the far-ahead fee.
   - **Fix:** the proposal now lives in new `proposed_start_at`, `proposed_end_at` and `proposed_by` columns, so `scheduled_*` always holds the **agreed** time. `confirm-reschedule` copies the proposal into `scheduled_*`. That UPDATE moves the booking into ACCEPTED, so **the same exclusion constraints check the new window**.
   - **New `reject-reschedule`:** the other party declines, or the proposer withdraws. The proposal is cleared, the agreed time stands, and the history row records "declined" or "withdrawn".
   - **Validation:** a proposed time must be a slot the server is currently offering, the same rule a booking request follows. Anything else gets 409.
   - **New CHECKs:** `ck_booking_proposal` (all-or-nothing, valid window) and `ck_booking_rescheduled` (RESCHEDULED requires a proposal).
   - **`0030` edited in place.** That is safe because it has never been applied to prod.
2. **Self-accept, found while fixing #1.** REQUESTED→ACCEPTED and RESCHEDULED→ACCEPTED are both legal moves, and before this fix nothing tied the action name to the starting status. So a requester could call `confirm-reschedule` on a REQUESTED booking and accept it themselves. A provider could also `accept` over their own pending proposal.
   - **Fix:** `ACTIONS` now carry a `from` list. `accept` works only from REQUESTED; `confirm-reschedule` and `reject-reschedule` only from RESCHEDULED; `reschedule` only from ACCEPTED.
3. **Early start/complete** (peer 2 wave-9 finding).
   - **Fix:** `start` is allowed from `START_EARLY_JOIN_MINUTES` (10) before the agreed start. `complete` is allowed only after the agreed start.
   - **Either party may still complete, by decision.** With the time gate in place, completing early is impossible. Making completion provider-only would let a provider who never presses it block the requester's review forever.
   - The UI mirrors both gates in `bookingView.ts` (`START_EARLY_JOIN_MINUTES`, `NO_SHOW_GRACE_MINUTES`), so it never shows a button the server is sure to reject with 409.

**Tests:**
- Proposing a far date and then cancelling still pays the **20%** late-window fee.
- An off-grid or past proposed time gets 409.
- `confirm-reschedule` on a REQUESTED booking gets 409.
- `accept` over a pending proposal gets 409.
- Accepting a proposal moves `scheduled_*` and increments `rescheduleCount`.
- Declining or withdrawing keeps the agreed time.
- Starting 15 min early gets 409; starting 5 min early is allowed.
- Completing before the agreed start gets 409; after it, completion succeeds.

**Test plumbing.** Clock-driven tests run their own server with `tests/helpers/clockStub.js` loaded through the existing `preload` hook (test-only), driven by `serverClock()`, `jumpTo()` and `complete()` in `tests/helpers/sessions.js`. A jump only moves time forward, and it re-logs-in the affected users, because a jump expires older tokens.

## Pending-proposal question (FYI from the orch, confirmed)

While a proposal is pending, the proposed window is **not** reserved, just as a REQUESTED booking isn't. The old agreed window **stays** reserved, because RESCHEDULED is a live status. `confirm-reschedule` writes the proposal into `scheduled_*` in the same UPDATE that enters ACCEPTED, so `ex_booking_provider_no_overlap` and `ex_booking_requester_no_overlap` check it there. A conflicting confirm gets 23P01, which the API returns as 409.

## Frontend (worker, plus my gate mirror)

- **`lib/reviewsApi.ts` (new).** It uses usersApi `get`/`post`, so the 401 refresh-retry applies.
- **`/sessions`, COMPLETED booking:** the open detail shows **"Leave a review"**. It has 5 star radios (keyboard-operable, labelled), an optional text box of up to 2000 characters, and a "Thanks — you rated N★" confirmation. A review you already left is shown read-only.
- **`/sessions`, reschedule:**
  - **Proposal display:** a "Proposed new time" row, with a note saying who proposed it.
  - **Proposal buttons:** "Accept new time" / "Decline new time" for the other party, and "Withdraw proposal" for the proposer.
  - **Proposing:** the reschedule picker offers only server-generated slots.
- **Profile:** `ReviewsSection` is mounted. Its file is md5-identical to the donor; peer 2 had already ported it. The header rating comes from the profile API (`app_user` columns kept by the trigger). On another user's profile there is a **"Message"** link to `/messages/with/:id` (`data-testid=profile-message`), hidden on your own.
- **`bookingView.ts`:** the stale comments are fixed, and the no-show, start and complete gates are mirrored. The check matrix grew to 20 cases.
- **Test ids:** `review-star-1..5`, `review-submit`, `review-thanks`, `review-mine`, `booking-proposed-time`, `booking-action-reject-reschedule`, `booking-reschedule-slot`, `profile-message`.

## Docs (`01-data-model.md`)

- §6: the DM block is replaced with what `0060` actually shipped (peer 2's wave-6 amendment), and the scope table is updated.
- §8:
  - The refund reasons gain `PROVIDER_REJECTED`.
  - `review` gains `ck_review_body_len`, plus notes for `ix_review_reviewer` and `trg_review_rating`.
- §10: `notification` is marked as arrived.
- §11: the "single writer, no collision-proofing" claim is amended. Reserved migration-number blocks per owner now prevent collisions, and filename order is still apply order.
- §15: `notification`, from peer 2's wave-4 report; its entity CHECK includes `CONVERSATION`.
- §16: the reschedule-proposal columns, CHECKs and action `from` lists, and the `review` table with the reasoning for the trigger and for recomputing.
- §17: the `meeting` and `meeting_message` DDL from `0050`.

## CI fix (`.npmrc`)

- **Change:** `only-built-dependencies=["esbuild"]` is now `only-built-dependencies[]=esbuild`, with a comment explaining why. `pnpm/action-setup`'s bundled pnpm read the JSON-array form as a string.
- **The guard still works.** In an isolated scratch project with only this `.npmrc` and a `core-js` dependency (which has a postinstall script), both **pnpm 11.25.0 and 12.25.1** report `ERR_PNPM_IGNORED_BUILDS: core-js` — the postinstall is blocked.
- In the repo, `pnpm install --frozen-lockfile` is clean, and `.modules.yaml` shows `allowBuilds: { esbuild: true }` only.

## For the orch

1. **Peer 2 (`NEW_REVIEW`):** add the `NEW_REVIEW` notification type, as described in the Reviews design section.
2. **Peer 2 (memory mode):** `profileRepository.memory.js` hard-codes `ratingAvg: null` and `ratingCount: 0`, so in memory mode the profile header and user cards never show ratings. Pg is correct, via the trigger. My `GET /api/users/:id/reviews` returns correct aggregates in both modes. **Suggested one-line fix in peer 2's file:** let it read `ratingAvg` and `ratingCount` from the reviews repository.
3. **Wave 11 (auth hardening) is queued** and not started. That covers refresh-token reuse detection, the stale auth comments, and Login/Register skipping the extra refresh.
4. **Unknown directory:** there is an untracked `.playwright-mcp/` at the repo root that isn't mine. It should go into `.gitignore` or be removed before the commit.

# Peer 1 (c7) report — wave 4: the session core (2026-12-01)

The session loop now works end to end. A provider publishes an offering and sets weekly availability. A requester books one of the server-generated slots from the provider's Profile, and the booking is paid with a mock payment. After that, the provider or requester can accept, reject, reschedule, start, complete, report a no-show, or cancel the booking, and every cancellation refunds according to the policy. I staged and committed nothing, and I did not touch prod. My throwaway cluster is stopped.

## Gates

| # | Gate | Result |
|---|---|---|
| 1 | Backend `node --test`, memory | **200/200** on the final run. It includes the 32 new session tests. |
| 1 | Backend on pg, using the throwaway cluster (127.0.0.1:55432) with explicit URLs | **217 pass, 2 fail, 1 skip.** Every session test passes, including the parallel double-accept race and the no-show history row checked in SQL. The 2 failures are in peer 2's `notify()` suite; see "For the orch". |
| 2 | Migrations on a freshly dropped DB | Ran up, then down four times (0060 → 0050 → 0040 → 0030), then up again. All clean. |
| 3 | Frontend typecheck / lint / build | All exit 0. No chunk warning. `vendor-react` is the largest chunk at 425 kB. The new `OfferingsPage` (23 kB) and `SessionsPage` (21 kB) each get their own chunk. `bookingView.check.ts` passes its 12 cases. |
| 4 | Headless Chrome over CDP, with two users in two browser profiles | Provider creates and publishes an offering through the UI and saves availability through the UI. Requester books from the provider's Profile, and the mock-payment line is shown. Provider accepts on `/sessions`. **Both users see "Confirmed".** The API returns `ACCEPTED`, `payment PAID 499 MOCK`. |

**Load note:** two earlier runs of the full suite timed out at boot across every suite, at the same time as peer 2 was running its gates. The server boots fine on its own, and the re-runs were green. CPU contention from two peers running the whole suite at once is the only cause I found.

## Route paths (for peer 2's AppShell nav)

- **Frontend (both signed-in only):**
  - **`/offerings`**
  - **`/sessions`**, which accepts `?side=provider`, `?status=`, `?page=` and `?booking=<uuid>`
- **API — offerings and availability:**
  - `POST /api/offerings`
  - `PATCH /api/offerings/:id`
  - `POST /api/offerings/:id/{publish|pause|archive}`
  - `GET /api/offerings` (search), `GET /api/offerings/:id`, `GET /api/offerings/:id/slots?from&to`
  - `GET /api/users/:providerId/offerings`
  - `GET /api/availability/me`
  - `PUT /api/availability/me/rules`
  - `POST /api/availability/me/exceptions`, `DELETE /api/availability/me/exceptions/:id`
- **API — bookings:**
  - `POST /api/offerings/:offeringId/bookings`
  - `POST /api/bookings/:id/{accept|reject|reschedule|confirm-reschedule|start|complete|no-show|cancel}`
  - `GET /api/bookings/me?role=requester|provider&status&page&size`
  - `GET /api/bookings/:id`

## Design: who decides what

| Piece | File | What it owns |
|---|---|---|
| State machine and money maths | `backend/src/lib/sessionRules.js` (new) | `TRANSITIONS` is **the only transition table**; anything it doesn't list returns 409. Also holds `ACTIONS` (which side may trigger each action), `cancellationQuote`, `noShowQuote` and `NO_SHOW_GRACE_MINUTES`. |
| Slot generation | `backend/src/lib/slots.js` (new) | A pure function. Rules are wall-clock times in IANA zones, converted to UTC per date, so DST is handled. `BLOCKED` exceptions remove time and `EXTRA` exceptions add it. Live bookings, buffer and minimum notice are subtracted. There is no date library; it uses Intl. |
| Payment seam | `backend/src/services/payments.js` (new) | `charge()` and `refund({pending})`. Today both are mock, as the PRD §14 requires. Razorpay would replace this one file. |
| Race guarantee | Schema (`0030`) | `ex_booking_provider_no_overlap` and `ex_booking_requester_no_overlap` are GiST exclusion constraints. The loser gets `23P01`, which maps to 409. There is **no** app-level check. The memory double emulates the constraints by name. |
| Atomicity | `bookingRepository.pg.js` `transition()` | One transaction does a compare-and-set on status (`WHERE status = $from`), marks the chosen slot, writes `booking_status_history`, writes the cancellation, and writes the refund plus the payment update. If the compare-and-set finds zero rows, the API returns 409. |
| Notifications | `services/notify.js` (peer 2) | Called on REQUESTED, ACCEPTED, REJECTED, RESCHEDULED, CANCELLED and COMPLETED, with entityType `BOOKING`. |
| Meeting hook | `routes/bookings.js` `onBookingAccepted()` | Calls `createMeetingForBooking()` on every move into ACCEPTED (accept and confirm-reschedule). It is idempotent, and a failure there never fails the accept. `meetingId` is returned on the accept response, and `/sessions` shows "Join call" for ACCEPTED and IN_PROGRESS bookings. |

## Security fix — no-show refund bypass (raised by the orch, applied)

Before the fix, a requester on an ACCEPTED paid booking could `POST /no-show {noShowParty:"PROVIDER"}` before the session started and get an instant 100% refund. That was my miss. The fix has three parts:

1. **Grace window.** Reporting a no-show returns **409 until `scheduledStartAt + 15 min`** (`NO_SHOW_GRACE_MINUTES`).
2. **Party comes from the caller.** The absent party is the caller's counterparty, derived from their role. A body that names the caller themselves gets **400**. The UI already sent the counterparty, so it needed no change.
3. **Refund is a claim, not a payout.** The refund is recorded as a `refund` row with status **PENDING**; the payment is **not** touched. It appears as `payment.pendingRefundAmount`. The named seam `noShowEvidence(booking, party)` returns `'UNVERIFIED'` today. Once meeting attendance is recorded, it can return `'CONFIRMED'`, and only then does the refund settle.

**Tests:**
- Reporting before the grace window returns 409, and the booking and payment are unchanged.
- A self-report returns 400.
- A counterparty report after the grace window gives `NO_SHOW` with a `PENDING` refund of 999. The payment stays `PAID`, with 0 refunded.
- Under pg, the history row `ACCEPTED→NO_SHOW` (REQUESTER, "No-show by PROVIDER") and the PENDING refund row are asserted in SQL.
- How the server clock is moved: a **test-only** `--import` preload (`tests/helpers/clockStub.js`) shifts `Date.now()`, using the same `preload` hook as `googleStub.js`. Production code is unchanged.

## Gaps filled, beyond the donor

- **Availability (new).** Weekly rules plus exceptions, with an overlap check that returns 409. A booking request must name only slots the generator offers at that moment, which follows PRD §12's "select from available times".
- **Cancel (new).** Either party can cancel from REQUESTED, ACCEPTED, RESCHEDULED or IN_PROGRESS. The refund follows the booking's frozen policy:

  | Who cancels, and when | Refund |
  |---|---|
  | Requester, 3 h or more before | 90% |
  | Requester, 1–3 h before | 80% |
  | Requester, under 1 h before | 50% |
  | Provider, any time | 100% |
  | Anyone, while still REQUESTED | 100% |
  | Free booking | Nothing moves |

  Tests check fee + refund = paid on every band.
- **Reject** refunds a paid request in full. The refund reason is `PROVIDER_REJECTED`.
- **Mock payment.** A `payment` row marked PAID is created with the booking, in the same transaction. Free bookings get a PAID row of 0.
- **`isProvider`.** Publishing an offering sets `isProvider` through peer 2's `profileRepository.updateProfile` facade. This is a read-only use of their export; I did not edit their file. Profile's Book button depends on this flag.

## Known gaps (deliberate, each marked in code)

- **GROUP offerings** can be created but return **409 on booking**. The provider-overlap constraint would block a second participant, and a seat model (one shared booking, `seats_taken` under `FOR UPDATE`) still has to be built.
- **`start`** has no time-window check, which matches the donor. **`reschedule`** only enforces minimum notice; it doesn't check availability.
- **UserSummary cards** cause an N+1 per page: at most 2 profile reads per booking per request, cached per request. This is marked with a `ponytail:` comment, along with the upgrade path.
- **Settling PENDING no-show refunds** waits on the attendance evidence seam.

## Data model (`docs/architecture/01-data-model.md`, mine this wave)

- §7: the booking DDL is marked up with added and removed columns.
- §10: the cancellation engine is **un-cut**, and its "add the table and the FK together" item is marked done.
- New **§14**: records every departure from the plan, covering the cancellation engine, `booking_preferred_slot`, the removed `meeting_room_code`, PENDING refunds, the GROUP gap, slot generation, and the new FK indexes.

## Pending migrations (none applied to prod; for the orch and Teja)

- **`0030_sessions.js`** is mine. I edited it in place after a local apply, to drop `meeting_room_code`. That is safe only because it has never been applied anywhere but my throwaway DB. **Apply it to prod before `0040`, `0050` and `0060`** if those depend on `session_booking`; `0050` has an FK to it.
- On prod, check that `btree_gist` exists. It comes from `0001`, which is already applied, and the `timerange` type depends on it.

## Files

**Backend, mine:**
- `migrations/0030_sessions.js`
- `src/routes/offerings.js`, `src/routes/bookings.js`
- `src/repositories/offeringRepository{,.memory,.pg}.js`, `src/repositories/bookingRepository{,.memory,.pg}.js`
- `tests/offerings.test.js`, `tests/bookings.test.js`
- `tests/helpers/sessions.js`, `tests/helpers/clockStub.js`

**Backend, not in the ownership table, claimed as part of the feature (please ratify):**
- `src/lib/slots.js`
- `src/lib/sessionRules.js`
- `src/services/payments.js`

**Shared files, inside delimited blocks:**
- `src/server.js`: one `peer1:wave4` block holding the imports and mounts.
- `frontend/src/App.tsx`: **two** regions marked `peer1:wave4`, (1 of 2) lazy pages and (2 of 2) routes. One region was not possible, because `lazy()` declarations must sit at module scope and `<Route>` elements must sit inside the JSX.

**Frontend:**
- `lib/sessionsApi.ts`
- `features/offerings/**`, `features/sessions/**`
- `components/BookingModal.tsx`, `components/bookingModal.css`
- `pages/Profile.tsx`
- `vite.config.js`: the `/socket.io` ws proxy

**Donor md5s, verified before editing:**

| File | md5 |
|---|---|
| OfferingsPage.tsx | `4706ca6f…` |
| SessionsPage.tsx | `a9c6ed91…` |
| BookingActions.tsx | `01f2db27…` |
| bookingView.ts | `481e53c8…` |
| BookingModal.tsx | `9af2f108…` |
| bookingModal.css | `c7fddcf9…` |
| sessions.css | `c5d36044…` (copied unchanged) |

The worker's full md5 list is in the session.

**Intentional UI diffs vs the donor:**
- BookingModal picks from server-generated slots (up to 3, ranked) instead of free date and time inputs, and shows times in the viewer's timezone plus a mock-payment line.
- A Cancel action with a confirm step, followed by a refund row.
- An Availability section on `/offerings`.
- Profile lists the owner's published offerings and has a "Request session" button.
- A "Join call" link on `/sessions`.

**Comment rule:** every line I wrote or adapted carries a WHY comment. Lines copied from the donor and left untouched were **not** retro-commented. Some of them still mention Java or Spring; they are comments only. Retro-commenting them belongs to the frontend comment-debt parcel listed in CLAUDE.md.

## For the orch

1. **Peer 2's pg test bug.** `notifications.notify.test.js` "stores a notification…" and "dedupes…" fail on pg even when run alone. The cause is `notification_recipient_id_fkey`: the tests notify random recipient UUIDs that have no `app_user` row. This is a fixture bug in their partition; memory mode cannot catch it.
2. **Gate collision.** Peer 2's gate run hit my `:5000` through my Vite `:3000` and wrote rows into my test DB. Peers should use separate dev ports.
3. **Ratify ownership** of the three backend files listed above.

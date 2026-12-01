# Razorpay: dashboard data points vs API-obtainable data points

**Question this file answers:** if the Razorpay merchant dashboard shows *N* data points, how
many of those can `1on1`'s Node/Express backend actually fetch through the API to render in
its own internal admin dashboard — and which ones can it never get?

**Written:** 2026-09-09 by the orchestrating session. **Status:** §1–§3 and §6–§7 are final.
The count tables in §4–§5 are marked `PENDING` until sibling files 05, 05b, 06, 06b and 07
land; they are being written by parallel workers right now. Read `00-index.md` §0 for the
live file-by-file status.

---

## 1. Why a naive "50 vs 30" comparison is the wrong shape

The obvious framing — "the dashboard has 50 things, the API gives 30, so we lose 20" —
breaks down on contact with Razorpay's actual architecture, for three reasons.

**a) The dashboard is not one surface, it is three.** A merchant "sees" data in three
different places with different coverage:

| Surface | What it is | How our backend would consume it |
|---|---|---|
| **On-screen UI** | list columns, detail panels, home widgets, settings | not consumable — no API behind most of it |
| **Downloadable reports** | CSV / XLS / XLSX exports, schedulable to email | not consumable programmatically (email/SFTP delivery only) |
| **API + webhooks** | REST endpoints and pushed events | the only surface we can build on |

Counting "dashboard data points" without saying which of the three you mean produces a
number that cannot be acted on. This file counts all three separately.

**b) The API is a *superset* on most entities, not a subset.** For payments, orders, refunds
and disputes the API returns fields the UI never displays — `notes`, `acquirer_data.*`,
`error_source`, `error_step`, `error_reason`, and every `expand[]`-able sub-entity. So on
those entities the delta runs the *other* way: the API is richer than the screen. The
dashboard's advantage is concentrated in exactly two categories (see §3).

**c) Direction matters more than count.** For an integration, "can I read this field" and
"can I cause this to happen" are different questions. The API's decisive advantage is that it
can *write*: create an order, capture, refund, transfer, close a QR. No amount of dashboard
data points substitutes for that. The count tables below therefore separate **read data
points** from **write actions**.

## 2. Counting rules (so the number is reproducible, not a vibe)

Every sibling file applies the same definitions. Without these the total is meaningless
because two researchers would count differently.

- **A data point = one distinct field, attribute, metric or setting** attached to an entity.
  `payment.card.last4` is one. `payment.card` is not a data point, it is a container.
- **Nested objects are flattened** with dot-notation and each leaf counts once.
  `payment.acquirer_data.rrn` and `payment.acquirer_data.utr` are two.
- **Screens, tabs and buttons are NOT data points.** Actions (Capture, Refund, Cancel,
  Notify, Download) are counted in a separate column because they matter for integration
  parity but are not data.
- **Filters are NOT data points**, they are query capability. Counted separately.
- **The same field on two surfaces counts once per surface.** `payment.fee` visible in the UI
  *and* returned by the API is one dashboard data point and one API data point, and it is
  scored `covered`, not double-counted in the total.
- **Every dashboard row carries an `API equivalent` column** holding either the exact API
  field path or the literal `dashboard-only` / `report-only`. The headline delta is then a
  mechanical filter over that column, not a judgement call.

## 3. The structural answer — where the gap actually lives

This holds regardless of the final arithmetic, because it follows from what kind of thing
each item is. Evidence: sibling files 01–04, already on disk.

**Category A — API-only (we can get it, the UI does not show it).** Free-form `notes`
key-values, `expand[]` sub-entities, `error_source` / `error_step` / `error_reason`,
`acquirer_data.*` bank references, and unbounded historical pagination. The reports UI caps a
download at a 95-day window; `GET /v1/payments?from=&to=&count=&skip=` has no such cap.

**Category B — parity (both surfaces, ~all transactional entities).** Payments, Orders,
Refunds, Settlements, Disputes, Customers, Payment Links, Invoices, Subscriptions, Smart
Collect, QR Codes, Route Transfers. Every list screen has a matching
`GET /v1/<resource>` with `from` / `to` / `count` / `skip`. This is the bulk of the count and
it is why a well-built internal dashboard can replace day-to-day dashboard use.

**Category C — dashboard-only, structural.** Two clusters, and both are *permanent* gaps
rather than documentation holes:
1. **Analytics aggregates** — Home widgets (Account Overview, Top Insights, Payment Method
   Split), the Success Rate tab, failure-reason breakdowns, period-over-period comparisons.
   Razorpay publishes no analytics API. We would recompute these ourselves from raw
   payment rows, which is the correct approach anyway since we hold the rows.
2. **Account and organisation configuration** — team users, roles and the permission matrix,
   checkout branding, payment-method toggles, notification settings, KYC/activation state,
   API-key management, webhook configuration. These are deliberately not merchant-API
   surface; they are console-only by design.

**Category D — report-only (suspected, being verified).** Fee / tax / GST / MDR breakdown and
bank UTR at line-item level in the Settlement Reconciliation export. The API twin is
`GET /v1/settlements/recon/combined`, and whether its item fields match the report's columns
one-for-one is the single open question in this whole study. File 06b is verifying it. **If a
fee-or-tax column exists in the report with no API field, that is the headline finding** and
it directly affects whether `1on1` can compute mentor payouts and its own GST position
without a human downloading a CSV every month.

## 4. Count table — dashboard side `PENDING`

Filled from sibling files as they land. Columns: data points visible on that surface, how
many have an API equivalent, how many do not.

| Surface / screen group | Data points | With API equivalent | Dashboard-only | Source file |
|---|---|---|---|---|
| Home + Transactions + Settlements + Customers + Account & Settings | pending | pending | pending | 05 |
| Payment Products screens | pending | pending | pending | 05b |
| Transaction-family reports | pending | pending | pending | 06 |
| Settlement / recon / tax reports | pending | pending | pending | 06b |
| **TOTAL** | pending | pending | pending | |

## 5. Count table — API side (partial, from files already on disk)

Verified counts as of 14:45 on 2026-09-09. Resources marked `pending` have their endpoints
tabulated but not yet their entity fields, so the field total below is a **floor, not a
final number**.

| Resource family | Endpoints | Entity fields | Source |
|---|---|---|---|
| Orders | 7 | 19 | 01 |
| Payments | 14 | 62 | 01 |
| Refunds | 9 | 16 | 01 |
| Payment Downtime + Payment Methods | 3 | pending | 01 |
| Customers | 4 | 15 | 02 |
| Payment Links | 7 | 42 | 02 |
| Invoices | 9 | 87 | 02 |
| Items | 5 | 16 | 02 |
| Subscriptions | 12 | 25 | 02 |
| Tokens / Plans / Add-ons / Pages / Buttons | ~6 | pending | 02 |
| Settlements (regular + instant + recon) | 6 | 35 | 03 |
| Disputes | 4 | 30 | 03 |
| Documents | 3 | pending | 03 |
| Route (accounts, stakeholders, transfers, reversals) | 22 | pending | 03 |
| Smart Collect | 10 | pending | 03 |
| QR Codes | 8 | pending | 03 |
| RazorpayX / recurring / partner | pending | pending | 07 |
| **Floor total so far** | **~129** | **~347** | |

**Webhooks (file 04):** 37 events verified across 8 entity families, with ~15 more expected
once the 404'd payload pages are recovered. Webhooks are a third read surface: they carry the
same entity payloads but arrive on state change, so they are the only way to keep an internal
dashboard live without polling.

## 6. What `1on1` actually needs — the integration shortlist

This is the part of the question that matters for building. Of everything catalogued, a
session-booking marketplace needs a small, specific subset. Ordered by whether you can ship
without it.

### Must have — the payment loop cannot work without these

| Need | API surface | Why |
|---|---|---|
| Create a payable intent per booking | `POST /v1/orders` | The order is the server-side amount authority. Never trust a client-sent amount. |
| Verify the payment really happened | HMAC-SHA256 signature check on `razorpay_order_id \| razorpay_payment_id` | Client-side success callbacks are forgeable. This check is the security boundary of the whole integration. |
| Learn about state changes | webhooks `payment.captured`, `payment.failed`, `order.paid`, `refund.processed` + `X-Razorpay-Signature` | Polling loses events; the client can close its browser mid-payment. |
| Refund a cancelled session | `POST /v1/payments/:id/refund`, `refund.status` | Cancellation policy is a product requirement, so refunds are core, not optional. |
| Reconcile what actually hit the bank | `GET /v1/settlements`, `settlement.utr`, `GET /v1/settlements/recon/combined` | Payment captured ≠ money received. Fee and tax are deducted before settlement. |

### Must have for the marketplace model specifically

| Need | API surface | Why |
|---|---|---|
| Pay mentors their share | Route: Linked Accounts + `POST /v1/payments/:id/transfers` | `1on1` collects on a mentor's behalf, so it is splitting other people's money. This is the feature that decides the gateway choice, per the peer session's note. |
| Onboard a mentor as a payee | Route Accounts v2 + Stakeholders + product configuration | A payee cannot be paid before KYC. This is a whole onboarding flow, not a field. |
| Hold funds until a session completes | `transfer.on_hold`, `transfer.on_hold_until` | The escrow-shaped behaviour a booking marketplace needs: capture at booking, release after the session. |

### Should have

Payment method / card network / last4 / bank / VPA for support and receipts; `error_code` /
`error_description` / `error_reason` for a useful failure message; `notes` to carry our own
`booking_id` and `mentor_id` on every Razorpay object, which is the cheapest possible
reconciliation key and costs nothing to add at creation time.

### Do not build

Analytics dashboards fed by Razorpay. We will hold every payment row in Postgres, so
computing success rate and revenue over our own data is both cheaper and more accurate than
scraping numbers that Razorpay does not expose by API anyway. Category C is not a gap to work
around; it is work we should not duplicate.

### Standing blocker (not a Razorpay issue)

`1on1` has no provisioned database — hosting was settled on 2026-09-08 (Lightsail + Vercel)
but Postgres is not up. Payments demand durable, auditable persistence: a webhook that arrives
and lands in an in-memory store is a lost payment record. **The in-memory seam that is
acceptable for auth is not acceptable here.** Order of work: provision Postgres → migrations
for a payments schema → then integrate. See
`docs/decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md`.

## 7. Commercial context (from peer session `1on1-87`, do not re-derive)

Recorded here because a data-point comparison invites the wrong conclusion on cost.

- Rack rate is **2% + 18% GST** on the fee; custom pricing only above ₹5,00,000/month.
- **The "UPI is free" trap.** Zero MDR on BHIM-UPI and RuPay debit is statutory (Section 10A,
  Payment and Settlement Systems Act 2007, since Jan 2020), but Razorpay charges **2% on UPI
  as a platform fee** — legally distinct, identically expensive. If a dashboard or report doc
  shows "UPI: 0% MDR", it does not mean UPI is free for us.
- Merchants activated on/after 1 Jul 2026 get 0% platform fee for 90 days or ₹5L, whichever
  comes first.
- Full pricing table and the Razorpay-vs-Cashfree-vs-PayU-vs-Easebuzz shortlist:
  `docs/research/2026-09-09-payments-razorpay-vs-paymatrix.md` (owned by `1on1-87`).

## 8. Sources

Field-level citations live in the sibling files; each carries its own Sources section with
every URL fetched. This file cites those files rather than duplicating their URL lists, so
there is exactly one home for each fact.

- `00-index.md` — status, write-ownership, the 404 list, resume procedure
- `01`–`04` — API and webhook surface (on disk)
- `05`, `05b`, `06`, `06b`, `07` — dashboard screens, report columns, remaining APIs (in flight)
- `docs/research/2026-09-09-payments-razorpay-vs-paymatrix.md` — commercial side (peer-owned)

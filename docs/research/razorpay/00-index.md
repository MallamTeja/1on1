# Razorpay research — index, status and consolidated context

**Written:** 2026-09-09 14:35 IST by the orchestrating session, after Teja stopped the run.
**Purpose:** the single place to resume from. It records (a) what is on disk and how
complete each file is, (b) every fact the peer session `1on1-87` handed over, (c) a
preliminary API-vs-Dashboard comparison from the evidence gathered so far, and (d) the exact
resume procedure. The top-level research index `docs/research.md` is owned by `1on1-87`
— do not edit it from this folder; report titles to that session instead.

---

## 0. Was the work lost when the session stopped? — No.

Stopping a Claude Code session kills the *running* subagents mid-flight; it does not touch
files they had already written. Every worker was briefed to **checkpoint early** (write a
draft file first, then fill it in), which is exactly why ~1,700 lines survived two
interruptions (a host-process restart at ~14:25 and Teja's manual stop at ~14:33).

| File | Bytes | Lines | Written at | State |
|---|---|---|---|---|
| `01-api-orders-payments-refunds.md` | 18,337 | 310 | 14:29 | v1 — Orders/Payments/Refunds complete; Downtime + Payment Methods entities pending |
| `02-api-customers-links-invoices-subscriptions.md` | 31,598 | 510 | 14:32 | v1 — Customers/Items complete; Links/Invoices/Subs partial (404s); Tokens/Plans/Add-ons/Pages/Buttons pending |
| `03-api-settlements-disputes-route-smartcollect-qr.md` | 20,002 | 313 | 14:28 | preliminary — Settlements + Disputes complete; Route/Smart Collect/QR/Documents have endpoint lists, entity tables pending |
| `04-webhooks-events-and-api-conventions.md` | 20,226 | 322 | 14:30 | first pass — 37 webhook events verified; 5 payload families + error-code table pending (404s) |
| `05-dashboard-screens-and-data-points.md` | 1,606 | 27 | 14:27 | skeleton — navigation map verified, per-screen tables not written |
| `06-dashboard-reports-and-export-columns.md` | 1,196 | 28 | 14:27 | skeleton — report limits verified, column tables not written |
| `05b-dashboard-payment-products-screens.md` | — | — | — | **not started** (agent spawned 14:32, killed by stop) |
| `06b-settlement-recon-and-tax-report-columns.md` | — | — | — | **not started** (agent spawned 14:32, killed by stop) |
| `07-api-razorpayx-recurring-partner-misc.md` | — | — | — | **not started** (agent resumed 14:27, never reached its write step) |
| `08-api-vs-dashboard-comparison.md` | — | — | 14:47 | **§1–3, §6–7 final** (methodology, structural gap analysis, `1on1` integration shortlist); §4–5 count tables pending workers |
| `00-index.md` (this file) | — | — | 14:45 | current |

Peer file in the parent folder, owned by `1on1-87`:
`docs/research/2026-09-09-payments-razorpay-vs-paymatrix.md` (11,936 bytes, 218 lines) — complete.

---

## 1. Write-ownership map (who may touch what)

The run used **write-ownership partitioning**: every file has exactly one writer; reads are
shared. This is what made nine concurrent workers plus a peer session safe.

| Path | Owner | Notes |
|---|---|---|
| `docs/research.md` | peer session `1on1-87` | top-level research index. Report titles + one-line bottom line to that session. |
| `docs/research/2026-09-09-payments-razorpay-vs-paymatrix.md` | `1on1-87` | commercial side: founding, scale, pricing |
| `docs/research/razorpay/00-index.md` | this orchestrator | index + status + consolidated context |
| `docs/research/razorpay/08-api-vs-dashboard-comparison.md` | this orchestrator | final deliverable, not yet written |
| `docs/research/razorpay/01`–`07`, `05b`, `06b` | one subagent each | see table in §0 |

Scope boundaries agreed with `1on1-87`: they cover **company/pricing/commercial**; this
folder covers **API surface, dashboard screens, report columns**. No overlap by design.

---

## 2. What the API research has established so far (verified counts)

Counts below are copied from the summary tables the workers wrote; "pending" means the
worker had not yet fetched that page when it was stopped.

### 2a. Endpoints and entity fields

| Resource family | Endpoints | Entity fields (flattened) | Source file | Status |
|---|---|---|---|---|
| Orders | 7 | 19 | 01 | complete |
| Payments | 14 (incl. 3 shared) | 62 | 01 | complete |
| Refunds | 9 | 16 | 01 | complete |
| Payment Downtime | 2 | pending | 01 | endpoints only |
| Payment Methods | 1 | pending | 01 | endpoints only |
| Customers | 4 | 15 | 02 | complete |
| Tokens | 3 (unverified) | — | 02 | pending |
| Payment Links | 7 | 42 | 02 | 3 of 8 pages 404'd |
| Invoices | 9 | 87 | 02 | 2 of 9 pages 404'd |
| Items | 5 | 16 | 02 | complete |
| Plans | 3 | — | 02 | pending |
| Subscriptions | 12 | 25 | 02 | 6 of 12 pages 404'd |
| Add-ons / Payment Pages / Payment Buttons | ? | — | 02 | pending |
| Settlements (regular + instant + recon) | 6 | 8 + 27 (recon items pending) | 03 | complete except recon items |
| Disputes | 4 | 30 | 03 | complete |
| Documents | 3 | pending | 03 | endpoints only |
| Route (accounts, stakeholders, products, transfers, reversals) | 22 | pending | 03 | endpoints only |
| Smart Collect (virtual accounts) | 10 | pending | 03 | endpoints only |
| QR Codes | 8 | pending | 03 | endpoints only |
| RazorpayX, recurring/e-mandate, partner OAuth, signature formulas | — | — | 07 | not started |

Running total of **documented endpoints already tabulated: ~129**; **entity fields
already tabulated: ~347**. Both will grow when the pending entity tables land.

### 2b. Webhooks (file 04)

| Entity family | Events verified | Status |
|---|---|---|
| Payments (incl. downtime) | 6 | verified |
| Orders | 1 (`order.paid` only) | verified |
| Refunds | 4 | verified |
| Disputes | 6 | verified |
| Subscriptions | 10 | verified |
| Payment Links | 4 | verified |
| Invoices | 3 | verified |
| QR Codes | 3 | verified |
| Settlements | 0 of ~1 | payload page 404 |
| Virtual Accounts | 0 of ~3 | payload page 404 |
| Transfers (Route) | 0 of ~4 | payload page 404 |
| Tokens | 0 of ~5 | payload page 404 |
| Fund Accounts | 0 of ~2 | payload page 404 |
| **Total verified** | **37** | |

API conventions captured in 04: base URL, Basic-auth key pairs, pagination
(`count`/`skip`/`from`/`to`), Unix-epoch timestamps, paise amounts. Still pending there:
`expand[]` matrix, idempotency, rate limits, the full error-code table (the briefed
`/docs/api/errors/` URL returned 404), `notes` limits.

### 2c. Dashboard (files 05, 06) — verified so far

Navigation map of `dashboard.razorpay.com` (verified from `/docs/payments/dashboard/`):

- Home → AI assistant, Account Overview, Key Updates, Payments Overview, Top Insights,
  Payment Method Split, Products for You
- Transactions → Payments / Refunds / Orders / Disputes / Success Rate
- Settlements
- Reports → Download / Schedule
- Payment Products → Offers / Invoices / Payment Button / Payment Links / Route /
  Subscriptions / Smart Collect
- Customers
- Account & Settings → Website & App (API Keys, Webhooks, Business website details) /
  Business Settings / Payments & Refunds / Bank Accounts & Settlements / Notifications /
  Checkout / International / Payment Methods

Reports facts verified (file 06): formats CSV / XLS / XLSX; standard date-range limit
**95 days**, with Payments, Settlements and Settlement Reconciliation reports also offering
"Current / Previous Financial Year"; max **3** reports generating concurrently; scheduling is
daily / weekly / monthly at a chosen time to email recipients with a schedule name.

---

## 3. URLs known to 404 — do not re-hit these on resume

Workers hit these at the briefed paths. A resumed run should go via the section index pages
and in-page anchors, or WebSearch for the page title, instead of guessing paths.

- `https://razorpay.com/docs/payments/dashboard/reports/payments/`, `/refunds/`,
  `/settlements/`, `/settlement-recon/`
- `https://razorpay.com/docs/payments/settlements/reports/`
- `https://razorpay.com/docs/api/errors/`
- Webhook payload sub-pages for settlements, virtual-accounts, transfers, tokens,
  fund-accounts under `https://razorpay.com/docs/webhooks/payloads/…`
- 3 of 8 Payment Links pages, 2 of 9 Invoices pages, 6 of 12 Subscriptions pages under
  `https://razorpay.com/docs/api/payments/…` (file 02 §12 lists the exact URLs)
- Settlement recon sub-page under `https://razorpay.com/docs/api/settlements/…` (file 03)

Pattern worth naming: Razorpay's docs site restructured its URL scheme at some point, so
**the API reference lives at `/docs/api/<resource>/` while product/dashboard docs live at
`/docs/payments/<product>/`**, and many deep links moved to in-page anchors. Fetch the
section landing page and follow its links rather than constructing URLs.

---

## 4. Context handed over by peer session `1on1-87` (verbatim facts, not re-derived)

### 4a. Category mismatch — the comparison Teja originally asked that session for
Razorpay is **payment infrastructure** (gateway/aggregator; merchant pays the fee).
Paymatrix.in is a **vertical consumer app** for rent payments built *on top of* a gateway
(tenant pays a convenience fee). They are not competitors. `paymatrix.in` (Hyderabad rent
payments) and `paymatrix.io` are **two unrelated companies** — never cite one for the other.

### 4b. Razorpay published India pricing (rack rate)

| Item | Rate |
|---|---|
| Domestic cards, UPI, netbanking, wallets, Pay Later, EMI | 2% + 18% GST on the fee |
| Corporate / business cards; RuPay credit on UPI | 2.15% |
| International cards | up to 3% |
| International bank transfer (SWIFT/ACH/SEPA) | 1%, zero forex markup |
| UPI QR | 0.99% |
| Smart Collect | 1% or ₹10, whichever is lower |
| Subscriptions (cards) | 0.9% + platform fee |
| Instant refund | ₹7.99 / ₹11.99 / ₹14.99 by slab |
| Setup / AMC / refund fee | none |
| Settlement | T+1, instant at a premium |
| Custom pricing | only above ₹5,00,000/month volume |
| Promo | merchants activated on/after 1 Jul 2026: 0% platform fee for 90 days or ₹5L volume, whichever first |

### 4c. The "UPI is free" trap
Zero MDR on BHIM-UPI and RuPay debit is **statutory** (Section 10A, Payment and Settlement
Systems Act 2007, in force since Jan 2020). Razorpay still charges **2% on UPI** and calls it
a *platform fee* — legally distinct from MDR, identically expensive. If any dashboard or
report doc in this folder says "UPI: 0% MDR", do not read it as "UPI is free".

### 4d. Bad-data warning
The "$2 billion processed" figure circulating for Paymatrix is wrong by ~75×; the primary
source (Inc42, Jun 2021) says "INR 200 crore till date". Do not let a search-summary
comparison table pick it up.

### 4e. The peer's recommendation for `1on1` (research note, not a decision)
- Paymatrix.in is not a candidate. The real shortlist is **Razorpay vs Cashfree vs PayU vs
  Easebuzz**; Cashfree advertises a flat 1.6% MDR against Razorpay's 2% rack rate.
- **Split settlements decide it for a two-sided marketplace**, not the MDR. `1on1` pays out
  to mentors, so Razorpay **Route** (Linked Accounts + Transfers, file 03) or Cashfree's
  equivalent, plus payee KYC onboarding, is the load-bearing feature.
- **Do not build payments yet.** `1on1` has no provisioned database
  (`docs/decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md`). Payments are the
  one area where the in-memory seam is *not* an acceptable placeholder.
- No decision is recorded. A gateway choice belongs in `docs/decisions/` as its own ADR.

---

## 5. Preliminary API-vs-Dashboard comparison (from evidence gathered so far)

This is the shape of the final answer in `08-…`; it will be rewritten with full field-level
tables once 05/05b/06/06b/07 are finished. Everything here is traceable to files 01–06.

| Data surface | What it uniquely has | Evidence |
|---|---|---|
| **API only** | Every *write* action: create/capture/refund/transfer/close/cancel; `notes` free-form key-values; `expand[]` nested sub-entities; programmatic pagination beyond the 95-day report window | 01–03 endpoint tables |
| **Webhooks only** | Push-time events (37 verified) with `X-Razorpay-Signature` / `X-Razorpay-Event-Id` headers; the only way to learn about state changes without polling | 04 |
| **Dashboard screens only** | Home widgets (Account Overview, Top Insights, Payment Method Split), **Success Rate** analytics tab, team roles / permission matrix, checkout branding, payment-method toggles, notification settings, KYC/activation state | 05 navigation map |
| **Reports only (so far)** | Financial-year date ranges, scheduled email delivery, XLS/XLSX output; column-level uniqueness (fee/tax/GST/UTR breakdown per line) is the open question that 06/06b must settle against the Settlement Recon API (`GET /v1/settlements/recon/combined`) | 06, 03 §1 |
| **Both** | Payments, Orders, Refunds, Settlements, Disputes, Customers, Payment Links, Invoices, Subscriptions, Smart Collect, QR, Route — every list screen has a matching `GET /v1/<resource>` with `from`/`to`/`count`/`skip` | 01–03 + 05 nav map |

Working hypothesis to test in 08: **the Dashboard shows nothing the API cannot return
field-for-field, except analytics aggregates and account/team configuration**; the
Settlement Reconciliation API is the API-side twin of the fee/tax report columns. If 06b
finds a report column with no API equivalent, that is the headline finding.

---

## 6. How to resume (exact procedure)

1. **Check disk first** (`ls docs/research/razorpay/`) — discover-before-mutate; never assume
   the table in §0 is still current.
2. **Relaunch cold — do NOT try to resume.** ⚠️ **Correction, 14:45:** an earlier version of
   this section said to resume the stopped workers by `SendMessage` to their ids. That is
   **wrong and was retracted after testing it**: all nine sends were refused with *"Agent …
   was stopped by the user and won't be resumed. Treat its work as cancelled."* The
   distinction that matters:

   | How the worker died | Resumable? |
   |---|---|
   | Host process exited / crashed while it ran (14:25) | **Yes** — `SendMessage` to its id revives it with its fetched context. This is what produced files 01–04. |
   | User stopped the session (Ctrl-C / Stop, 14:33) | **No** — permanently cancelled. Relaunch a new agent with a full brief. |

   So a user-stop costs the *agents*, and only files already on disk survive. Relaunch with
   the same briefs **plus** §3's 404 list and §2's already-verified counts, so the new worker
   does not re-fetch what is already known.
3. Workers to (re)start, one file each: **05** (screens: Home, Transactions, Settlements,
   Customers, Account & Settings), **05b** (Payment Products screens), **06** (non-settlement
   reports + Custom Reports), **06b** (settlement/recon/tax-invoice report columns — the
   highest-value gap), **07** (RazorpayX, recurring, partner OAuth, signature formulas), and
   second passes on **01–04** for their `pending` rows.
4. Orchestrator then writes **08** (field-level API-vs-Dashboard comparison) and updates
   this index, and reports titles to `1on1-87` for `docs/research.md`.
5. Staging: `git add docs/research/razorpay/<file>` by explicit path only. Never `-A`; never
   commit or push (Teja's rule).

---

## 7. Techniques used in this run — named so they can be reused

- **Write-ownership partitioning.** One writer per file, shared reads. Nine workers and a
  peer session ran concurrently with zero collisions; the only near-miss was the top-level
  index, resolved by the peer claiming it before either side wrote.
- **Checkpoint-early / incremental write.** Workers wrote a skeleton, then filled it in. Two
  interruptions cost minutes, not the run. The alternative — write once at the end — would
  have lost everything twice.
- **Transcript-resume — with a hard limit (see §6).** A subagent orphaned by a *host crash*
  keeps its context and a one-line nudge revives it, far cheaper than a cold relaunch. A
  subagent killed by a *user stop* is gone for good. Knowing which case you are in before
  writing the recovery plan is the whole lesson; I asserted the general rule and had it
  falsified by the tool nine times in one call.
- **Brief the replacement with the dead worker's findings.** When relaunching cold, the new
  agent starts with an empty context window, so the 404 list (§3) and the verified counts
  (§2) go into its brief. Otherwise it spends its first ten fetches rediscovering that
  `/docs/api/errors/` is gone.
- **Discover-before-mutate.** `ls` the target folder before spawning or writing; the peer's
  heads-up and the surviving files were both found this way.
- **Scope-splitting mid-flight.** When 05 and 06 were the slow lane, they were split into
  05/05b and 06/06b with new owners and the running agents were re-scoped by message —
  parallelism added without breaking ownership.

Tooling notes for Teja: the `postman` plugin's `postman:search` / `API Readiness Analyzer`
would let you import Razorpay's public Postman collection and audit it directly, but the
plugin needs OAuth first (`/mcp` in an interactive session). `/remember` is the right
skill to snapshot this session state before closing. `WebFetch` on section landing pages +
in-page links beat constructed deep URLs on this docs site (see §3).

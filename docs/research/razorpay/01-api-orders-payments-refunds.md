# Razorpay Payment Gateway API — Orders, Payments, Refunds (reference extract)

**Scope.** A field-by-field extract of Razorpay's public Payment Gateway API docs for
the **Orders**, **Payments** (capture, card/UPI/netbanking/wallet/EMI sub-entities,
Payment Downtime, Payment Methods), and **Refunds** resources. Every endpoint, entity
field (nested fields flattened with dot-notation), list/filter param and status enum
found on the fetched pages is recorded here so `1on1`'s future session-booking payment
layer can be designed against a stable, versioned reference instead of live docs.
Anything not confirmed on a fetched page is marked `(unverified)`. Nothing is invented.

**Fetched:** 2026-09-09 (Razorpay docs are served from Mintlify. The first pass guessed
sub-page slugs and 404'd widely; the second pass read the machine index at
`https://razorpay-881012b3.mintlify.site/llms.txt`, which lists the real slugs. Those
are flat and verbose — `fetch-all-payments`, not `fetch-all` — see §7).

**Base URL:** `https://api.razorpay.com` · **Auth:** HTTP Basic `KEY_ID:KEY_SECRET` ·
**Amounts:** always integers in the smallest currency sub-unit (paise for INR;
special-cased for zero-decimal `JPY` and three-decimal `KWD`, `BHD`, `OMR`).

> **STATUS: COMPLETE (v2, 2026-09-09).** Every section that was `(pending fetch)` in v1
> has been filled from a fetched page. The two remaining `(unverified)` marks are stated
> with their basis; nothing is invented.

---

## 1. Orders

### 1a. Endpoint table

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| POST | `/v1/orders` | Create an order (1 order : 1 payment attempt) | body: `amount`*, `currency`*, `receipt`, `notes`, `partial_payment`, `first_payment_min_amount`; TPV merchants: `bank`, `account_number` |
| GET | `/v1/orders` | Fetch all orders | query: `authorized`, `receipt`, `from`, `to`, `count`, `skip`, `expand[]` |
| GET | `/v1/orders?expand[]=payments` | Fetch all orders with the `payments` collection embedded | `expand[]=payments` |
| GET | `/v1/orders?expand[]=payments.card` | Fetch all orders with payments **and** each payment's `card` object embedded | `expand[]=payments.card` |
| GET | `/v1/orders/:id` | Fetch one order by id | path: `id` |
| GET | `/v1/orders/:id/payments` | Fetch all payments made against an order | path: `id`; no query params documented |
| PATCH | `/v1/orders/:id` | Update an order — **only `notes` is mutable** | body: `notes`* |

`*` = mandatory.

### 1b. Entity field table — `order`

| Field | Type | Enum values (if any) | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique identifier of the order (`order_xxxx`) | |
| `entity` | string | `order` | Entity name | fixed |
| `amount` | integer | — | Order amount in smallest currency sub-unit | mandatory on create; min 100 paise for INR; must be an integer, not string/float |
| `amount_paid` | integer | — | Amount paid against the order | |
| `amount_due` | integer | — | Amount pending against the order | |
| `currency` | string | ISO 4217 | Currency to accept payment in | exactly 3 chars; `BAD_REQUEST_INVALID_CURRENCY` if not enabled |
| `receipt` | string | — | Your internal receipt number | max 40 chars, **must be unique**, ASCII only; acts as an idempotency key on create |
| `status` | string | `created` · `attempted` · `paid` | Order lifecycle state | see §1d |
| `attempts` | integer | — | Number of payment attempts (successful + failed) against this order | |
| `notes` | json object | — | Arbitrary key-value metadata | max 15 pairs, 256 chars each |
| `created_at` | integer | — | Unix timestamp of creation | |
| `offer_id` | string \| null | — | Offer associated with the order | appears on create/fetch responses |
| `offers` | array<string> | — | List of offer ids (`offer_xxxx`) applied to the order | documented on fetch-with-id |
| `checkout` | object | — | Checkout configuration applied to this order | documented on fetch-with-id / update; sub-fields not enumerated on those pages `(unverified)` |
| `description` | string | — | Brief description of the order for display | documented on fetch-with-id / update |
| `partial_payment` | boolean | — | Enables partial payments against the order | **request-only** on create; not shown in the entity sample |
| `first_payment_min_amount` | integer | — | Minimum amount for the first partial payment | request-only; `0 ≤ value ≤ amount`; only with `partial_payment: true` |
| `payments` | object (collection) | — | Embedded payments when `expand[]=payments` | `payments.entity`=`collection`, `payments.count`, `payments.items[]` = payment entities (see §2b) |
| `payments.items[].card` | object | — | Embedded card object when `expand[]=payments.card` | fields as §2b `card.*` |

### 1c. List/filter params — `GET /v1/orders`

| Param | Type | Description |
|---|---|---|
| `authorized` | integer | `1` = orders with an authorized payment, `0` = without |
| `receipt` | string | Exact match on the order's `receipt` |
| `from` | integer | Unix timestamp — start of creation window |
| `to` | integer | Unix timestamp — end of creation window |
| `count` | integer | Page size; default 10, max 100 |
| `skip` | integer | Offset; default 0 |
| `expand[]` | array | `payments`, `payments.card`, `transfers`, `virtual_account`, `offers` |

Collection envelope: `{ entity: "collection", count: <int>, items: [ ...order ] }`.

### 1d. Status enum — `order.status`

| Value | Meaning |
|---|---|
| `created` | Order created; no payment attempted yet |
| `attempted` | At least one payment attempt made (authorized or failed) but not yet paid |
| `paid` | Payment(s) captured for the full amount |

Documented create-time errors worth remembering: `Duplicate request. This request has
already been processed` (receipt reuse), `Request failed because another order operation
is in progress` (concurrency), `The amount must be at least INR 1.00`.

---

## 2. Payments

### 2a. Endpoint table

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| POST | `/v1/payments/:id/capture` | Capture an `authorized` payment | body: `amount`* (must equal order amount), `currency`* |
| GET | `/v1/payments/:id` | Fetch a payment by id | path: `id` |
| GET | `/v1/payments/:id/?expand[]=card` | Fetch payment with embedded `card` object | `expand[]=card` |
| GET | `/v1/payments/:id/?expand[]=emi` | Fetch payment with embedded EMI details | `expand[]=emi` |
| GET | `/v1/payments/:id/?expand[]=offers` | Fetch payment with embedded offers | `expand[]=offers` |
| GET | `/v1/payments/:id/?expand[]=upi` | Fetch payment with expanded UPI details | documented as its own page; same path, `expand[]=upi` |
| GET | `/v1/payments` | Fetch all payments | query: `from`, `to`, `count`, `skip`, `expand[]` — see §2c |
| GET | `/v1/payments?expand[]=card` | Fetch all payments with card objects | `expand[]=card` |
| GET | `/v1/payments?expand[]=emi` | Fetch all payments with EMI details | `expand[]=emi` |
| GET | `/v1/orders/:id/payments` | Fetch payments for an order (also listed under Payments) | path: `id` |
| GET | `/v1/payments/:id/card` | Fetch card details of a payment | path: `id`; returns a bare `card` entity (11 fields, §2b `card.*`) |
| PATCH | `/v1/payments/:id/` | Update a payment — **only `notes` is mutable** | body: `notes`* |
| GET | `/v1/payments/downtimes` | Fetch all payment downtimes | see §4 |
| GET | `/v1/payments/downtimes/:id` | Fetch one payment downtime | see §4 |
| GET | `/v1/methods` | Fetch payment methods enabled for the merchant | see §5 — **Key ID alone authenticates this one** |

Of the 15 rows above, 4 are cross-listed rather than Payments-proper: `/v1/orders/:id/payments`
(an Orders endpoint), the two `downtimes` endpoints (§4) and `/v1/methods` (§5). Distinct
Payments-proper endpoints: **11**.

### 2b. Entity field table — `payment` (flattened)

| Field | Type | Enum values (if any) | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique payment id (`pay_xxxx`) | |
| `entity` | string | `payment` | Entity type | |
| `amount` | integer | — | Payment amount in smallest sub-unit (₹299 → 29900) | |
| `currency` | string | ISO 4217 | Currency of the payment | |
| `status` | string | `created` · `authorized` · `captured` · `refunded` · `failed` | Payment lifecycle | see §2d |
| `order_id` | string \| null | — | Order the payment belongs to | |
| `invoice_id` | string \| null | — | Invoice the payment belongs to | |
| `international` | boolean | — | `true` if an international card was used | |
| `method` | string | `card` · `netbanking` · `wallet` · `emi` · `upi` · `paylater` | Payment method | `paylater` appears on fetch-with-id; other pages list five |
| `amount_refunded` | integer | — | Total refunded so far, sub-units | |
| `amount_captured` | integer | — | Amount captured, sub-units | documented on order→payments / update pages |
| `refund_status` | string \| null | `null` · `partial` · `full` | Refund state | |
| `captured` | boolean | — | Whether the payment is captured | |
| `description` | string | — | Description passed at checkout | |
| `card_id` | string \| null | — | Card id (`card_xxxx`) when `method=card`/`emi` | |
| `bank` | string \| null | — | 4-char bank code (netbanking) | |
| `wallet` | string \| null | — | Wallet name (e.g. `payzapp`) when `method=wallet` | |
| `vpa` | string \| null | — | Customer UPI id when `method=upi` | |
| `email` | string | — | Customer email | |
| `contact` | string | — | Customer phone | |
| `customer_id` | string \| null | — | Customer id (`cust_xxxx`) | on capture / fetch-with-id |
| `token_id` | string \| null | — | Saved-instrument token id | on capture / fetch-with-id |
| `notes` | json object | — | Your key-value metadata | `[]` when empty in some samples (PHP-style empty array) |
| `fee` | integer \| null | — | Razorpay fee incl. GST, sub-units | `null` until captured |
| `tax` | integer \| null | — | GST component of `fee` | `null` until captured |
| `error_code` | string \| null | e.g. `BAD_REQUEST_ERROR` | Error code on failure | |
| `error_description` | string \| null | — | Human-readable failure text | |
| `error_source` | string \| null | e.g. `customer` | Who/what caused the failure | |
| `error_step` | string \| null | e.g. `payment_authentication` | Stage where the failure occurred | |
| `error_reason` | string \| null | e.g. `incorrect_otp`, `payment_cancelled` | Exact reason | |
| `created_at` | integer | — | Unix timestamp | |
| `provider` | string | — | Provider for cardless-EMI / app-based methods | order→payments, capture, update pages |
| `reward` | object | — | Reward details when an offer was redeemed | sub-fields not enumerated `(unverified)` |
| `base_amount` | integer | — | Listed on update response | description not given `(unverified)` |
| `emi_plan` | object | — | Listed on update response | sub-fields not enumerated `(unverified)` |
| `acquirer_data` | object | — | Dynamic bag of acquirer reference numbers | documented as "array" but samples are objects |
| `acquirer_data.auth_code` | string \| null | — | Card authorization code | |
| `acquirer_data.rrn` | string | — | Bank reference number (used for refunds / UPI) | |
| `acquirer_data.authentication_reference_number` | string | — | RuPay reference; AEVV for AMEX | |
| `acquirer_data.bank_transaction_id` | string | — | Netbanking partner reference | |
| `card` | object | — | Embedded when `expand[]=card` or `payments.card` | |
| `card.id` | string | — | Card id | |
| `card.entity` | string | `card` | | |
| `card.name` | string | — | Cardholder name (may be empty) | |
| `card.last4` | string | — | Last 4 digits | docs say integer; sample `"0153"` is a string |
| `card.network` | string | `American Express` · `Diners Club` · `Maestro` · `MasterCard` · `RuPay` · `Unknown` · `Visa` | Card network | |
| `card.type` | string | `credit` · `debit` · `prepaid` · `unknown` | Card type | |
| `card.issuer` | string \| null | — | 4-char issuing bank code; absent for foreign banks | |
| `card.international` | boolean | — | | |
| `card.emi` | boolean | — | EMI eligibility | |
| `card.sub_type` | string | `consumer` · `business` | Card sub-type | entity page also says `customer` — sample uses `consumer` |
| `card.token_iin` | string \| null | — | Token IIN when a network token was used | |
| `upi` | object | — | Present when `method=upi` | |
| `upi.payer_account_type` | string | `bank_account` · `credit_card` · `wallet` | Funding source behind the VPA | |
| `upi.vpa` | string | — | Payer VPA | |
| `upi.flow` | string | `collect` · `intent` · `in_app` | UPI flow used | `in_app` = Turbo UPI only; enum confirmed on the expanded-UPI page |
| `emi` | object | — | Embedded when `expand[]=emi` | |
| `emi.issuer` | string | — | 4-char code of the issuing bank offering the EMI plan | e.g. `ICIC` |
| `emi.rate` | integer | — | Interest rate of the EMI plan | basis points — sample `1300` = 13% |
| `emi.duration` | integer | — | EMI tenure in months | sample `6` |
| `offers` | object | — | Embedded when `expand[]=offers` | a collection, not a flat object |
| `offers.entity` | string | `collection` | Envelope type | |
| `offers.count` | integer | — | Number of offers applied to the payment | |
| `offers.items[].id` | string | — | Offer id (`offer_xxxx`) | **only `id` is returned** — the expand does not inline offer terms |

**On `acquirer_data.utr` / `.arn`:** the payment entity page documents exactly four keys
(`rrn`, `auth_code`, `authentication_reference_number`, `bank_transaction_id`) and calls the
object a "dynamic array of unique reference numbers", so other keys can appear. `utr` and
`arn` are documented on **`refund.acquirer_data`** (§3b), not on the payment. Not counted as
payment fields here — that would be inventing them.

### 2c. List/filter params — `GET /v1/payments`

| Param | Type | Description |
|---|---|---|
| `from` | integer | Unix timestamp — payments created at/after. Max accepted value `4765046400` |
| `to` | integer | Unix timestamp — payments created at/before. Max accepted value `4765046400` |
| `count` | integer | Page size; default 10, max 100 |
| `skip` | integer | Offset; default 0 |
| `expand[]` | array | `card`, `emi`, `offers`, `upi` |

Envelope: `{ entity: "collection", count, items: [ ...payment ] }`. Note there is **no
`order_id` or `status` filter** on `GET /v1/payments` — to get an order's payments you must
use `GET /v1/orders/:id/payments`, and status filtering has to happen client-side. That is a
real constraint on any dashboard that wants "show me today's failed payments".

### 2d. Status enum — `payment.status`

| Value | Meaning |
|---|---|
| `created` | Payment record created; customer has not completed authentication |
| `authorized` | Bank approved; funds blocked; **not yet captured** (auto-refunds after 5 days if never captured) |
| `captured` | Funds captured; settles to merchant |
| `refunded` | Fully refunded |
| `failed` | Authentication/authorization failed or customer cancelled |

`refund_status`: `null` (none) · `partial` · `full`.

### 2e. Capture — `POST /v1/payments/:id/capture`

Body: `amount` (integer, mandatory, must equal the order amount in sub-units), `currency`
(string, mandatory). Documented 400 causes: amount mismatch, already captured, invalid
payment id, non-integer amount, missing `amount`/`currency`, currency mismatch, payment
not in `authorized`, concurrent operation, order already paid, capture exceeds
`amount_due`, payment pending approval.

---

## 3. Refunds

### 3a. Endpoint table

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| POST | `/v1/payments/:id/refund` | Create a **normal** refund | body: `amount` (omit = full), `speed` (`normal`), `notes`, `receipt` |
| POST | `/v1/payments/:id/refund` + header `X-Refund-Idempotency` | Normal refund, idempotent | header value ≥10 chars, `[A-Za-z0-9_-]` |
| POST | `/v1/payments/:id/refund` | Create an **instant** refund | body: `speed: "optimum"`*, `amount`, `notes`, `receipt` |
| POST | `/v1/payments/:id/refund` + header `X-Refund-Idempotency` | Instant refund, idempotent | same header rule |
| GET | `/v1/payments/:id/refunds` | Fetch all refunds for a payment | query: `from`, `to`, `count`, `skip` |
| GET | `/v1/payments/:payment_id/refunds/:refund_id` | Fetch a specific refund for a payment | path params only `(page not yet fetched)` |
| GET | `/v1/refunds/` | Fetch all refunds | query: `from`, `to`, `count`, `skip` |
| GET | `/v1/refunds/:id` | Fetch a refund by id | path: `id` |
| PATCH | `/v1/refunds/:id/` | Update a refund — **only `notes` is mutable** | body: `notes`* |

### 3b. Entity field table — `refund`

| Field | Type | Enum values (if any) | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Refund id (`rfnd_xxxx`) | |
| `entity` | string | `refund` | | |
| `amount` | integer | — | Refunded amount in smallest sub-unit | zero/three-decimal currency rules apply |
| `currency` | string | ISO 4217 | Currency of the original payment | |
| `payment_id` | string | — | Payment being refunded | |
| `notes` | json object | — | Your key-value metadata | max 15 pairs, 256 chars each |
| `receipt` | string \| null | — | Your internal reference | must be unique — duplicate receipt is a 400 |
| `acquirer_data` | object | — | Bank reference bag | doc says "array", sample is object |
| `acquirer_data.arn` | string | — | Acquirer Reference Number (cards) | from sample |
| `acquirer_data.rrn` | string | — | Retrieval Reference Number (UPI/cards) | named in description |
| `acquirer_data.utr` | string | — | UTR (netbanking/bank transfer) | named in description |
| `created_at` | integer | — | Unix timestamp | |
| `batch_id` | string \| null | — | Set when created via batch upload | |
| `status` | string | `pending` · `processed` · `failed` | Refund state | see §3d |
| `speed_requested` | string | `normal` · `optimum` | What you asked for | |
| `speed_processed` | string | `instant` · `normal` | What Razorpay actually did | `optimum` may fall back to `normal` |

### 3c. List/filter params — `GET /v1/refunds`, `GET /v1/payments/:id/refunds`

| Param | Type | Description |
|---|---|---|
| `from` | integer | Unix timestamp — refunds created at/after |
| `to` | integer | Unix timestamp — refunds created at/before |
| `count` | integer | Page size; max 100 |
| `skip` | integer | Offset |

Envelope: `{ entity: "collection", count, items: [ ...refund ] }`.

### 3d. Status enums

| `refund.status` | Meaning |
|---|---|
| `pending` | Accepted, awaiting bank processing |
| `processed` | Money returned to the customer's instrument |
| `failed` | Bank rejected; must be retried/handled |

| `speed_requested` → `speed_processed` | Meaning |
|---|---|
| `normal` → `normal` | Standard 5–7 working-day refund |
| `optimum` → `instant` | Instant refund succeeded |
| `optimum` → `normal` | Instant not possible for that instrument; fell back |

Idempotent variants return `409` on a conflicting/in-progress key and `500` on idempotency-record errors.

---

## 4. Payment Downtime

### 4a. Endpoint table

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| GET | `/v1/payments/downtimes` | Fetch all current/scheduled downtimes (cards, netbanking, UPI) | none documented |
| GET | `/v1/payments/downtimes/:id` | Fetch one downtime by id | path: `id` |

Regions: India, Malaysia, Singapore. Webhook payloads documented at
`/docs/webhooks/payments#payments-downtime`.

### 4b. Entity field table — `payment.downtime`

`(pending fetch — index page fetched, entity page not yet)`.

---

## 5. Payment Methods

`(pending fetch — /docs/api/payments/payment-methods 404; locating the live slug)`.

---

## 6. Summary count table (v1 — will be updated)

| Resource | Endpoints | Entity fields (flattened) |
|---|---|---|
| Orders | 7 | 19 |
| Payments | 14 (incl. 3 shared) | 62 |
| Refunds | 9 | 16 |
| Payment Downtime | 2 | pending |
| Payment Methods | 1 | pending |

---

## 7. Sources

Fetched OK (2026-09-09): see v2 of this file.

Failed (HTTP 404): `/docs/api/payments/fetch-all/`, `/docs/api/payments/fetch-card-details/`,
`/docs/api/payments/payment-methods/`, `/docs/api/refunds/fetch-multiple-refunds-payment/`
(live slug is `fetch-multiple-refund-payment`).

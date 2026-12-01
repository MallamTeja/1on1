# Razorpay Payment Gateway — webhook event catalogue and API conventions

**Scope.** Every webhook event the Razorpay Payment Gateway documents, the payload envelope, the webhook-management API (if any), and the cross-cutting API conventions that the `1on1` Node/Express backend on Lightsail will consume. RazorpayX payouts events are out of scope except where they leak into shared pages.

**Fetched:** 2026-09-09 from `razorpay.com/docs`. Anything not read directly from a fetched page is marked `(unverified)`. Nothing is invented; gaps are named as gaps.

**Draft status:** FIRST WRITE. Several payload sub-pages returned HTTP 404 at the briefed URLs (see §8); the dependent sections are marked PENDING and are being filled in a second pass.

---

## 1. Webhook event catalogue

Legend for *Entity in payload*: the `contains[]` array names the top-level keys under `payload`. Each named key holds `{ "entity": { ... } }`.

### 1.1 Payments (`/docs/webhooks/payloads/payments/`) — verified

| Event name | Entity in payload (`contains[]`) | Fires when | Notes |
|---|---|---|---|
| `payment.authorized` | `payment` | Payment is authorised by the bank/network but not yet captured | `status: "authorized"`. Method-specific sub-object present (`card` / `bank` / `wallet` / `vpa`). Capture must follow (manual, or auto-capture configured on the order). |
| `payment.captured` | `payment` | Authorised funds are captured | `status: "captured"`, `captured: true`, `fee`, `tax`, `amount_transferred` populated. This is the "money is ours" signal for `1on1` bookings. |
| `payment.failed` | `payment` | Payment attempt fails | `status: "failed"` plus `error_code`, `error_description`, `error_source`, `error_step`, `error_reason` — same shape as the API error object (§5.7). |
| `payment.downtime.started` | `payment.downtime` | A payment-method downtime begins | Fields: `id`, `method`, `begin`, `end` (null while ongoing), `status: "started"`, `severity`, `instrument`, `scheduled`. |
| `payment.downtime.updated` | `payment.downtime` | Downtime details change (severity, instrument, ETA) | `status: "updated"`. |
| `payment.downtime.resolved` | `payment.downtime` | Downtime ends | `status: "resolved"`, `end` set to a Unix timestamp. |

The briefed URL `/docs/webhooks/payloads/downtime/` returned 404; the downtime events are documented on the payments payload page.

### 1.2 Orders (`/docs/webhooks/payloads/orders/`) — verified

| Event name | Entity in payload | Fires when | Notes |
|---|---|---|---|
| `order.paid` | `payment`, `order` | Checkout completes and the order's status becomes `paid` | Order entity carries `amount`, `amount_paid`, `amount_due`, `receipt`, `status`, `attempts`. The page's events table lists **only** this event. `order.notification.delivered` / `order.notification.failed` are **not** on this page `(unverified)`. |

### 1.3 Refunds (`/docs/webhooks/payloads/refunds/`) — verified

| Event name | Entity in payload | Fires when | Notes |
|---|---|---|---|
| `refund.created` | `refund`, `payment` | A refund is created | Refund entity: `id`, `amount`, `currency`, `payment_id`, `status`, `speed_requested`, `speed_processed`, `notes`, `created_at`, `acquirer_data`. |
| `refund.processed` | `refund`, `payment` | Refund is successfully processed | Terminal success state. |
| `refund.failed` | `refund`, `payment` | Razorpay cannot process the refund | Terminal failure state. |
| `refund.speed_changed` | `refund`, `payment` | Refund speed changes (e.g. instant falls back to normal) | Compare `speed_requested` vs `speed_processed`. |

### 1.4 Disputes (`/docs/webhooks/payloads/disputes/`) — verified

| Event name | Entity in payload | Fires when | Notes |
|---|---|---|---|
| `payment.dispute.created` | `payment`, `dispute` | Customer's issuing bank raises a dispute against a payment | Dispute entity: `id`, `payment_id`, `amount`, `currency`, `amount_deducted`, `reason_code`, `status`, `phase` (chargeback / fraud), `respond_by` (Unix deadline), `evidence`, `created_at`. |
| `payment.dispute.won` | `payment`, `dispute` | Merchant wins the dispute | |
| `payment.dispute.lost` | `payment`, `dispute` | Merchant loses the dispute | `amount_deducted` becomes meaningful. |
| `payment.dispute.closed` | `payment`, `dispute` | Dispute is closed | |
| `payment.dispute.under_review` | `payment`, `dispute` | Merchant contests and submits evidence | |
| `payment.dispute.action_required` | `payment`, `dispute` | Submitted evidence is insufficient, unreadable, or mismatched with the contested amount | Re-submit before `respond_by`. |

### 1.5 Subscriptions (`/docs/webhooks/payloads/subscriptions/`) — verified

| Event name | Entity in payload | Fires when | Notes |
|---|---|---|---|
| `subscription.authenticated` | `subscription` | First (authentication) payment succeeds on the subscription | `status`, `plan_id`, `customer_id`, `charge_at`, `total_count`, `paid_count`. |
| `subscription.activated` | `subscription`, `payment` (when applicable) | Moves to `active` from `authenticated` / `pending` / `halted` | `current_start`, `current_end`, `paid_count`, `remaining_count`. |
| `subscription.charged` | `subscription`, `payment` | A recurring charge succeeds | `invoice_id` on the subscription. |
| `subscription.completed` | `subscription`, `payment` | All invoices generated; moves to `completed` | `remaining_count: 0`. |
| `subscription.updated` | `subscription` | Subscription edited without a state change | `quantity`, `notes`, `total_count`, `remaining_count`. |
| `subscription.pending` | `subscription` | A charge fails (e.g. card declined); retry scheduled | `auth_attempts`, `charge_at` = retry time. |
| `subscription.halted` | `subscription` | All retries exhausted after `pending` | |
| `subscription.cancelled` | `subscription` | Subscription cancelled | `ended_at`, `remaining_count`. |
| `subscription.paused` | `subscription` | Subscription paused | `charge_at: null`, `pause_initiated_by`. |
| `subscription.resumed` | `subscription` | Resumed from `paused` | `status: "active"`, `charge_at` restored, `pause_initiated_by: null`. |

### 1.6 Payment Links (`/docs/webhooks/payloads/payment-links/`) — verified

| Event name | Entity in payload | Fires when | Notes |
|---|---|---|---|
| `payment_link.paid` | `payment_link`, `order`, `payment` | A Payment Link is paid | Standard and UPI Payment Links. |
| `payment_link.partially_paid` | `payment_link`, `order`, `payment` | Partial payment on a Standard Payment Link | Standard only (`accept_partial: true`). |
| `payment_link.cancelled` | `payment_link` | Merchant cancels the link | Standard and UPI. |
| `payment_link.expired` | `payment_link` | Link passes `expire_by` | Standard and UPI. |

Payment-link entity fields: `id`, `amount`, `amount_paid`, `status`, `currency`, `created_at`, `updated_at`, `short_url`, `description`, `customer{contact,email,name}`, `accept_partial`, `expire_by`, `callback_url`, `notify{email,sms,whatsapp}`, `upi_link`.

### 1.7 Invoices (`/docs/webhooks/payloads/invoices/`) — verified

| Event name | Entity in payload | Fires when | Notes |
|---|---|---|---|
| `invoice.paid` | `payment`, `order`, `invoice` | Invoice fully paid | |
| `invoice.partially_paid` | `payment`, `order`, `invoice` | Partial payment against an invoice | |
| `invoice.expired` | `invoice` | Invoice passes `expire_by` | Only entity is `invoice`. |

Invoice entity fields: `id`, `entity`, `receipt`, `invoice_number`, `customer_id`, `customer_details`, `status`, `amount`, `amount_paid`, `amount_due`, `currency`, `order_id`, `payment_id`, `issued_at`, `paid_at`, `expired_at`, `expire_by`, `partial_payment`, `description`, `terms`, `gross_amount`, `tax_amount`, `taxable_amount`.

### 1.8 QR Codes (`/docs/webhooks/payloads/qr-codes/`) — verified

| Event name | Entity in payload | Fires when | Notes |
|---|---|---|---|
| `qr_code.created` | `qr_code` | QR code created | |
| `qr_code.credited` | `payment`, `qr_code` | A payment is made via the QR code | |
| `qr_code.closed` | `qr_code` | QR code is **manually** closed | Does **not** fire on auto-expiry via `close_by`. |

QR-code entity fields: `id`, `entity`, `created_at`, `name`, `usage`, `type`, `image_url`, `payment_amount`, `status`, `description`, `fixed_amount`, `payments_amount_received`, `payments_count_received`, `notes`, `customer_id`, `close_by`, `closed_at`, `close_reason`, optional `tax_invoice`.

### 1.9 Settlements — PENDING SECOND PASS

Briefed URL `/docs/webhooks/payloads/settlements/` returned 404. Expected event `settlement.processed` `(unverified)`.

### 1.10 Virtual Accounts (Smart Collect) — PENDING SECOND PASS

Briefed URL `/docs/webhooks/payloads/virtual-accounts/` returned 404. Expected events `virtual_account.created`, `virtual_account.credited`, `virtual_account.closed` `(unverified)`.

### 1.11 Transfers (Route) — PENDING SECOND PASS

Briefed URL `/docs/webhooks/payloads/transfers/` returned 404. Expected events `transfer.processed`, `transfer.failed`, `transfer.reversed`, `transfer.settled` `(unverified)`.

### 1.12 Tokens (recurring / card tokenisation) — PENDING SECOND PASS

Briefed URL `/docs/webhooks/payloads/tokens/` returned 404. Expected events `token.confirmed`, `token.rejected`, `token.paused`, `token.cancelled`, `token.service_provider_activated` `(unverified)`.

### 1.13 Fund Accounts — PENDING SECOND PASS

Briefed URL `/docs/webhooks/payloads/fund-accounts/` returned 404. Expected events `fund_account.validation.completed`, `fund_account.validation.failed` `(unverified)`.

---

## 2. Webhook envelope fields

Assembled from the per-event payload examples on the payments/orders/refunds pages; the `/docs/webhooks/payloads/` index page does not spell the envelope out as a table.

| Field | Type | Meaning | Notes |
|---|---|---|---|
| `entity` | string | Always `"event"` | Distinguishes a webhook body from an API entity. |
| `account_id` | string | Razorpay merchant account id (`acc_...`) the event belongs to | Lets one endpoint serve several accounts (partner / sub-merchant setups). |
| `event` | string | Dot-separated event name, e.g. `payment.captured` | Switch on this. |
| `contains` | string[] | Top-level keys present under `payload` | e.g. `["payment","order"]` for `order.paid`. |
| `payload` | object | One key per name in `contains`; each is `{ "entity": { ... } }` | Inner object has the same shape the REST API returns for that resource. |
| `payload.<name>.entity` | object | Resource snapshot at the time the event fired | A snapshot, not a live read — re-fetch via API for authoritative state. |
| `created_at` | integer | Unix epoch seconds when the event was created | Not the delivery time; retries carry the original value. |

### 2.1 HTTP delivery contract (`/docs/webhooks/` + `/docs/webhooks/validate-test/`) — verified

| Item | Value |
|---|---|
| Method / body | HTTP `POST`, JSON body |
| Endpoint ports | Only **80** or **443** |
| Source IPs | Must be whitelisted on the receiving server — list at `/docs/security/whitelists#webhook-ips` |
| `X-Razorpay-Signature` | HMAC-SHA256 hex digest; key = webhook secret, message = **raw, unparsed request body** |
| `X-Razorpay-Event-Id` | Unique id per event — persist it and skip duplicates (idempotency key) |
| Ordering | **Not guaranteed** — "You may not always receive the webhooks in the order." Ignore events that arrive after a terminal state. |
| Secret rotation | Retries of older deliveries are still signed with the **old** secret — keep it valid during the overlap. |
| Test-mode OTP | `754081` when creating/editing webhooks in Test mode on the Dashboard |
| Blacklisted endpoint hosts | `localhost`, `ngrok.io`, `webhook.site`, `requestbin.com`, `metadata.google.internal` |
| Retry / timeout | Not stated on the pages fetched `(unverified)` — second pass checks `/docs/webhooks/best-practices/` |

Node SDK helper: `validateWebhookSignature(JSON.stringify(webhookBody), webhookSignature, webhookSecret)` — but the docs' own warning applies: pass the **raw** body string, not a re-serialised object, or the digest differs whenever key order or whitespace changes. In Express that means `express.raw({ type: "application/json" })` on the webhook route only, mounted before any `express.json()` parser.

---

## 3. Webhook management API

Briefed URL `/docs/api/webhooks/` returned **404**. Whether a merchant-level CRUD API exists (vs. Dashboard-only setup plus a partner/OAuth-scoped API) is `(unverified)` in this draft. Second pass tries the partner-webhooks paths.

---

## 4. Webhook setup surfaces (Dashboard) — verified

| Page | Purpose |
|---|---|
| `/docs/webhooks/setup-edit-payments/` | Create / edit Payment Gateway webhooks (URL, secret, alert email, event checkboxes) |
| `/docs/webhooks/setup-edit-payouts/` | Same for RazorpayX payouts — out of scope for `1on1` |
| `/docs/webhooks/validate-test/` | Signature validation + test procedure |
| `/docs/webhooks/best-practices/` | Operational guidance (not yet fetched) |

---

## 5. API conventions

### 5.1 Base URL and versioning (`/docs/api/`) — verified

| Item | Value |
|---|---|
| Primary base URL | `https://api.razorpay.com/v1/` |
| Secondary | `https://api.razorpay.com/v2/` — used by a subset of APIs (docs cite `/v2/accounts` for Route/Partners) |
| Versioning scheme | Path segment (`/v1`, `/v2`). No date-based or header-based versioning is documented. |
| Format | "completely RESTful", all responses JSON |
| Regions | India, Malaysia, Singapore, United States (docs site is region-switched; `1on1` uses India) |

### 5.2 Authentication (`/docs/api/authentication/`) — verified

| Item | Value |
|---|---|
| Scheme | HTTP **Basic** auth on every request |
| Header | `Authorization: Basic <base64("KEY_ID:KEY_SECRET")>` |
| Strictness | Scheme word must be exactly `Basic` — `BASIC`, `basic`, quoted tokens, or prefixed tokens fail |
| Test vs live | Separate key pairs generated on the Dashboard per mode: "Use the Live API Keys to accept live payments and the Test API Keys for test transactions." The `rzp_test_` / `rzp_live_` id prefixes are widely known but **not stated on this page** `(unverified)`. |
| Secret visibility | Only the Key Id is shown after generation; the secret is shown once |
| Rotation | Dashboard supports regenerating keys (linked, not detailed on this page) |
| OAuth (partners) | Not on this page `(unverified)` — second pass |

### 5.3 Pagination (`/docs/api/pagination/`) — verified

| Param | Type | Default | Meaning |
|---|---|---|---|
| `count` | integer | 10 | Number of entities to return. **Maximum not stated on this page** `(unverified — commonly 100)`. |
| `skip` | integer | 0 | Number of entities to skip (offset) |
| `from` | integer (Unix) | — | Only entities created **after** this timestamp |
| `to` | integer (Unix) | — | Only entities created **before** this timestamp |

Collection response shape:

| Field | Type | Meaning |
|---|---|---|
| `entity` | string | `"collection"` |
| `count` | integer | Number of items in this page |
| `items` | array | The entities |

There is no cursor / `next` token — pure offset pagination, so paging a live list can skip or repeat rows as new ones are inserted. For reconciliation jobs prefer a fixed `from`/`to` window plus `skip`.

### 5.4 `expand[]` — PENDING SECOND PASS

Not covered by the pages fetched so far `(unverified)`.

### 5.5 Idempotency — PENDING SECOND PASS

No `Idempotency-Key`-style request header was found on the pages fetched `(unverified)`. Webhook-side idempotency is via `X-Razorpay-Event-Id` (§2.1). For order creation the merchant-supplied `receipt` is the practical dedupe key.

### 5.6 Rate limits — PENDING SECOND PASS

Not covered on pages fetched `(unverified)`.

### 5.7 Error response schema — PENDING SECOND PASS (`/docs/api/errors/` returned 404)

Schema shape observed **indirectly** via the `payment.failed` webhook payload, which carries the same fields:

| Field | Meaning |
|---|---|
| `error.code` | Machine-readable class, e.g. `BAD_REQUEST_ERROR` |
| `error.description` | Human-readable message |
| `error.source` | Who caused it `(values unverified)` |
| `error.step` | Where in the flow it failed `(values unverified)` |
| `error.reason` | Fine-grained reason string `(values unverified)` |
| `error.metadata` | Object with contextual ids `(unverified)` |
| `error.field` | Request field that was invalid, for validation errors `(unverified)` |

Full error-code table: **deferred to second pass.**

### 5.8 Timestamps — verified (pagination page, payload examples)

All timestamps are **Unix epoch seconds** as integers (`created_at`, `from`, `to`, `respond_by`, `expire_by`, `issued_at`, ...). Store as `timestamptz` via `to_timestamp()` in Postgres; never as `text`.

### 5.9 Amount units — verified (`/docs/payments/payments/international-payments/`)

| Currency class | Rule | Example |
|---|---|---|
| Two-decimal (INR, USD, ...) | Amount in the smallest subunit (paise / cents) | INR 500.00 -> `50000`; USD 20 -> `2000` |
| Three-decimal (KWD, BHD, ...) | Amount x 1000 | 99.999 KD -> `99999` |
| Zero-decimal (JPY, ...) | Amount as-is | JPY 99 -> `99` |

For `1on1` (INR only at launch) every amount is **integer paise**; the DB column must be `integer`/`bigint`, never `numeric(...,2)`.

### 5.10 `notes` object — PENDING SECOND PASS

Limit (15 key-value pairs, 256 chars each) is `(unverified)` in this draft — it is stated on per-resource API pages, not on the pages fetched so far.

### 5.11 Currency support — verified

The full supported-currency table lives **inline in an accordion** on `/docs/payments/payments/international-payments/` (no separate URL). Headline claim: "more than 160+ foreign currencies". Settlement to Indian merchants is always **INR**.

### 5.12 Sandbox / test mode — verified (partial)

Test mode is a separate key pair and a Dashboard toggle; webhooks configured in Test mode need OTP `754081`. Test-card / forced-failure behaviour lives on a separate page `(unverified — second pass)`.

---

## 6. Summary count table (first-pass state)

| Entity family | Events verified | Status |
|---|---|---|
| Payments (incl. downtime) | 6 | verified |
| Orders | 1 | verified (only `order.paid` documented) |
| Refunds | 4 | verified |
| Disputes | 6 | verified |
| Subscriptions | 10 | verified |
| Payment Links | 4 | verified |
| Invoices | 3 | verified |
| QR Codes | 3 | verified |
| Settlements | 0 (expected 1) | 404 — pending |
| Virtual Accounts | 0 (expected 3) | 404 — pending |
| Transfers | 0 (expected 4) | 404 — pending |
| Tokens | 0 (expected ~5) | 404 — pending |
| Fund Accounts | 0 (expected 2) | 404 — pending |
| **Total verified** | **37** | |
| API error codes tabulated | 0 | `/docs/api/errors/` 404 — pending |

---

## 7. Sources

Fetched successfully (2026-09-09):

- https://razorpay.com/docs/webhooks/
- https://razorpay.com/docs/webhooks/payloads/
- https://razorpay.com/docs/webhooks/payloads/payments/
- https://razorpay.com/docs/webhooks/payloads/orders/
- https://razorpay.com/docs/webhooks/payloads/refunds/
- https://razorpay.com/docs/webhooks/payloads/disputes/
- https://razorpay.com/docs/webhooks/payloads/subscriptions/
- https://razorpay.com/docs/webhooks/payloads/payment-links/
- https://razorpay.com/docs/webhooks/payloads/invoices/
- https://razorpay.com/docs/webhooks/payloads/qr-codes/
- https://razorpay.com/docs/webhooks/validate-test/
- https://razorpay.com/docs/api/
- https://razorpay.com/docs/api/authentication/
- https://razorpay.com/docs/api/pagination/
- https://razorpay.com/docs/payments/payments/international-payments/

## 8. Pages that failed (HTTP 404 at briefed URL)

- https://razorpay.com/docs/webhooks/payloads/settlements/
- https://razorpay.com/docs/webhooks/payloads/virtual-accounts/
- https://razorpay.com/docs/webhooks/payloads/transfers/
- https://razorpay.com/docs/webhooks/payloads/tokens/
- https://razorpay.com/docs/webhooks/payloads/downtime/ (content found on the payments payload page instead)
- https://razorpay.com/docs/webhooks/payloads/fund-accounts/
- https://razorpay.com/docs/api/webhooks/
- https://razorpay.com/docs/api/errors/

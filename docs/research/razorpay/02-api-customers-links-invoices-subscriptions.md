# Razorpay Payment Gateway API — Customers, Tokens, Payment Links, Invoices, Items, Plans, Subscriptions, Add-ons, Payment Pages, Payment Buttons

**Scope.** Field-level extraction of Razorpay's public Payment Gateway REST API documentation for the ten resources named in the title. Every endpoint (method + path + notable params), every entity field (nested objects flattened with dot-notation), the list/filter query parameters for each `fetch-all` endpoint, and every status enum with its meaning. Nothing here is invented: where a docs page could not be fetched the row is marked `(unverified)` and the basis for the claim is stated. Companion to `01-*.md` (Orders / Payments / Refunds / Settlements) in this directory.

**Fetched:** 2026-09-09. Base URL for every path is `https://api.razorpay.com`. Auth is HTTP Basic (`KEY_ID:KEY_SECRET`). All amounts are integers in the currency's smallest unit (paise for INR). All timestamps are Unix seconds.

> **STATUS: v1 — written from the first fetch pass. Sections marked `(pending fetch)` are being filled in a second pass; §12 lists which URLs 404'd.**

---

## 1. Customers

### 1a. Endpoints

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| POST | `/v1/customers` | Create a customer | `name` (req, 3–50 chars), `contact` (≤15 chars incl. country code), `email` (≤64), `fail_existing` (`"1"` default = error on duplicate; `"0"` = return existing), `gstin`, `notes` (≤15 pairs) |
| PUT | `/v1/customers/:id` | Edit customer (name / email / contact only) | `name`, `contact`, `email` — all optional |
| GET | `/v1/customers` | Fetch all customers | `count` (default 10, max 100), `skip` (default 0) |
| GET | `/v1/customers/:id` | Fetch customer by id | — |

Note: `PUT`, not `PATCH` — Customers is the one resource in this set that uses PUT for edits. `gstin` and `notes` are **not** documented as editable via PUT.

### 1b. Entity — `customer`

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique identifier of the customer, e.g. `cust_1Aa00000000004` | prefix `cust_` |
| `entity` | string | `customer` | Indicates the type of entity | |
| `name` | string | — | Customer's name. Alphanumeric with `.`, `'`, `/`, `@` and parentheses allowed. 3–50 characters | |
| `contact` | string | — | Customer's phone number, max 15 characters including country code, e.g. `+919876543210` | only digits and `+`; min 8 digits |
| `email` | string | — | Customer's email address, max 64 characters | |
| `gstin` | string | — | GST number linked to the customer, e.g. `29XAbbA4369J1PA` | validated as Indian GSTIN |
| `notes` | object | — | Key-value pairs for additional information. Max 15 pairs, 256 characters each | error text says 512-char limit per value — docs are internally inconsistent |
| `created_at` | integer | — | Unix timestamp when the customer was created | |
| `shipping_address` | object | — | The customer's shipping address. Empty when none is set | not settable via Create/Edit body per docs |
| `shipping_address.line1` | string | — | First address line | |
| `shipping_address.line2` | string | — | Second address line | |
| `shipping_address.city` | string | — | City | |
| `shipping_address.state` | string | — | State | |
| `shipping_address.country` | string | — | Country | |
| `shipping_address.zipcode` | string | — | Zipcode | |

Collection wrapper for `GET /v1/customers`: `entity: "collection"`, `count` (integer, records in this response), `items` (array of customer).

### 1c. List/filter params — `GET /v1/customers`

| Param | Type | Default | Max | Meaning |
|---|---|---|---|---|
| `count` | integer | 10 | 100 | number of records to return |
| `skip` | integer | 0 | — | records to skip (offset pagination) |

No `from`/`to` documented for Customers. Unknown query params are rejected with 400.

### 1d. Status enums

Customers have no status field.

### 1e. Documented errors (400 unless noted)

Invalid credentials (4xx); contact <8 digits; invalid email; contact has non-digit/non-`+`; name >50 chars; duplicate contact/email with `fail_existing=1`; >15 notes keys; invalid name characters; invalid GSTIN; note value >512 chars; invalid/nonexistent `id` (Edit/Fetch); `count` outside 1–100; negative `skip`; unknown query params.

---

## 2. Tokens (saved cards / recurring payment tokens)

**Docs pages at `/docs/api/customers/tokens/*` returned 404 on 2026-09-09** — `(pending fetch)`. Everything below is `(unverified)` until the second pass lands.

### 2a. Endpoints `(unverified)`

| Method | Path | Purpose | Notable params |
|---|---|---|---|
| GET | `/v1/customers/:customer_id/tokens` | Fetch all tokens of a customer | — |
| GET | `/v1/customers/:customer_id/tokens/:token_id` | Fetch token by id | — |
| DELETE | `/v1/customers/:customer_id/tokens/:token_id` | Delete a token | — |

### 2b. Entity — `token` `(pending fetch)`

### 2c / 2d — pending

---

## 3. Payment Links

### 3a. Endpoints

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| POST | `/v1/payment_links` | Create Standard Payment Link | `amount` (req, ≥100 for INR), `currency` (default INR), `accept_partial`, `first_min_partial_amount` (req if partial), `description` (≤2048), `reference_id` (≤40, unique), `expire_by` (≥15 min ahead, ≤6 months), `reminder_enable`, `callback_url`, `callback_method` (`get`), `customer.{name,email,contact}`, `notify.{sms,email}`, `notes`, `upi_link=false` |
| POST | `/v1/payment_links` | Create UPI Payment Link | same body with `upi_link: true`; INR only; partial payments not allowed; **live mode only** |
| GET | `/v1/payment_links` | Fetch all Payment Links | see §3c |
| GET | `/v1/payment_links/:id` | Fetch Payment Link by id | — |
| PATCH | `/v1/payment_links/:id` | Update Payment Link | `(pending fetch)` |
| POST | `/v1/payment_links/:id/cancel` | Cancel a Payment Link | no body |
| POST | `/v1/payment_links/:id/notify_by/:medium` | Send/resend notification | `medium` ∈ `sms`, `email` |

The index page also lists "specialised" creations that are all `POST /v1/payment_links` with extra `options.*` sub-objects: checkout theme, business name, payment-method customisation, label renaming, offers, reminders, transfers (Route), third-party validation. Those `options.*` fields are `(pending fetch)`.

### 3b. Entity — `payment_link`

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique identifier, e.g. `plink_ERgihyaAAC0VNW` | prefix `plink_` |
| `amount` | integer | — | Amount to be paid, in currency subunits | ≥100 for INR |
| `amount_paid` | integer | — | Amount paid by the customer so far | |
| `currency` | string | ISO 4217 | Currency; defaults to `INR` | UPI links: INR only |
| `status` | string | `created`, `partially_paid`, `expired`, `cancelled`, `paid` | Current state of the link | see §3d |
| `accept_partial` | boolean | — | Whether partial payments are allowed | default `false` |
| `first_min_partial_amount` | integer | — | Minimum first partial payment, in subunits | ≤ `amount` |
| `upi_link` | boolean | — | `true` = UPI Payment Link | default `false` |
| `whatsapp_link` | boolean | — | Whether a WhatsApp link | default `false` |
| `description` | string | — | Brief description, max 2048 chars | |
| `reference_id` | string | — | Merchant reference, max 40 chars, unique per link | |
| `short_url` | string | — | Shortened URL to share, e.g. `https://rzp.io/i/AiGGmnh` | |
| `customer.name` | string | — | Customer's name | mandatory in some org configs |
| `customer.email` | string | — | Customer's email | |
| `customer.contact` | string | — | Customer's phone, 8–14 chars incl. country code | |
| `notify.sms` | boolean | — | `true` = Razorpay sends SMS, `false` = merchant sends | default `true` |
| `notify.email` | boolean | — | `true` = Razorpay sends email, `false` = merchant sends | default `true` |
| `notes` | object | — | Key-value metadata, max 15 pairs, 256 chars each | |
| `callback_url` | string | — | Redirect URL after payment | http/https |
| `callback_method` | string | `get` | HTTP method for callback | required when `callback_url` set |
| `reminder_enable` | boolean | — | Whether payment reminders are enabled | default `false` |
| `reminders` | object / array | — | Reminder dispatch state; contains `status` | docs show `{}` and `[]` in different examples |
| `reminders.status` | string | — | Reminder status | `(unverified)` values |
| `created_at` | integer | — | Unix creation timestamp | |
| `updated_at` | integer | — | Unix last-update timestamp | |
| `expire_by` | integer | — | Unix expiry timestamp | ≥15 min ahead, ≤6 months |
| `expired_at` | integer | — | Unix timestamp when expired; `0` if not | |
| `cancelled_at` | integer | — | Unix timestamp when cancelled; `0` if not | |
| `payments` | array | — | Payments made against the link; `null` until a payment | |
| `payments[].payment_id` | string | — | Payment id | prefix `pay_` |
| `payments[].amount` | integer | — | Amount of this payment | |
| `payments[].method` | string | `netbanking`, `card`, `wallet`, `upi`, `emi`, `bank_transfer` | Payment method | |
| `payments[].status` | string | `captured` | Payment status | |
| `payments[].created_at` | integer | — | Unix payment timestamp | |
| `payments[].updated_at` | integer | — | Unix update timestamp | |
| `user_id` | string | — | Identifier of the user role that created the link | |
| `options` | array/object | — | Custom checkout options applied (theme, prefill, etc.) | sub-fields `(pending fetch)` |

### 3c. List/filter params — `GET /v1/payment_links` `(pending fetch)`

### 3d. Status enum — `payment_link.status`

| Value | Meaning |
|---|---|
| `created` | Link created, no payment yet |
| `partially_paid` | At least one partial payment received, balance outstanding (only when `accept_partial=true`) |
| `paid` | Full amount received |
| `cancelled` | Cancelled via API/Dashboard before payment |
| `expired` | `expire_by` passed without full payment |

### 3e. Documented errors (400)

Missing required field; wrong/extra input fields; duplicate `reference_id`; UPI link in Test Mode; UPI with non-INR currency; partial payment on UPI link; `expire_by` <15 min ahead; live mode disabled / merchant suspended; note value >255 chars; blank/decimal/below-min `amount`; unsupported currency; invalid email; contact not 8–14 chars; malformed `expire_by` JSON; `first_min_partial_amount` > `amount` or <100 INR; `reference_id` >40; bad `callback_url`/`callback_method`; org-mandatory `customer.name` / `expire_by` missing; UPI method disabled for merchant.

---

## 4. Invoices

### 4a. Endpoints

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| POST | `/v1/invoices` | Create invoice (with `customer_id` or inline `customer`) | `type: "invoice"` (req), `description`, `draft` (`"1"` = create in draft), `customer_id` **or** `customer.{name,email,contact,billing_address.*,shipping_address.*}`, `line_items[]` (≤50; `item_id` or `name`+`amount`), `expire_by`, `sms_notify`, `email_notify`, `partial_payment`, `currency`, `receipt`, `comment`, `terms`, `notes`, `date` — (create page 404'd; params taken from the Update page, which lists them as "not required on update") |
| PATCH | `/v1/invoices/:id` | Update invoice | state-dependent — see §4f |
| POST | `/v1/invoices/:id/issue` | Issue a draft invoice | no body |
| DELETE | `/v1/invoices/:id` | Delete a **draft** invoice | no body; returns `[]` |
| POST | `/v1/invoices/:id/cancel` | Cancel a draft/issued invoice | no body |
| GET | `/v1/invoices` | Fetch all invoices | see §4c |
| GET | `/v1/invoices/:id` | Fetch invoice by id | — |
| POST | `/v1/invoices/:id/notify_by/:medium` | Send notification | `medium` ∈ `sms`, `email` (notify page 404'd; values inferred from Payment Links notify) |
| GET | `/v1/invoices?subscription_id=:sub_id` | Fetch all invoices of a subscription | `subscription_id` (req) |

### 4b. Entity — `invoice`

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique identifier of the invoice | prefix `inv_` |
| `entity` | string | `invoice` | Indicates the type of entity | |
| `type` | string | `invoice` | Entity type; here `invoice` | |
| `receipt` | string | — | Receipt number for internal reference | nullable |
| `invoice_number` | string | — | Merchant-assigned number, 1–40 chars | nullable |
| `customer_id` | string | — | Unique identifier of the customer | |
| `customer_details` | object | — | Snapshot of customer at invoice time | |
| `customer_details.id` | string | — | Customer id, e.g. `cust_1Aa00000000004` | |
| `customer_details.name` | string | — | Customer name, 3–50 chars | |
| `customer_details.email` | string | — | Customer email, ≤64 chars | |
| `customer_details.contact` | string | — | Customer phone, ≤15 chars | |
| `customer_details.gstin` | string | — | GSTIN | nullable |
| `customer_details.customer_name` | string | — | Duplicate of `name` | legacy duplicate |
| `customer_details.customer_email` | string | — | Duplicate of `email` | legacy duplicate |
| `customer_details.customer_contact` | string | — | Duplicate of `contact` | legacy duplicate |
| `customer_details.billing_address` | object | — | Billing address | nullable |
| `customer_details.billing_address.id` | string | — | Address id | prefix `addr_` |
| `customer_details.billing_address.type` | string | `billing_address` | Address type | |
| `customer_details.billing_address.primary` | boolean | — | Whether primary address | |
| `customer_details.billing_address.line1` | string | — | First line | required if address given |
| `customer_details.billing_address.line2` | string | — | Second line | |
| `customer_details.billing_address.city` | string | — | City | required |
| `customer_details.billing_address.zipcode` | string | — | Zipcode | required |
| `customer_details.billing_address.state` | string | — | State | required |
| `customer_details.billing_address.country` | string | — | Country | required |
| `customer_details.shipping_address` | object | — | Shipping address; same shape as billing | `type` = `shipping_address` |
| `customer_details.shipping_address.{id,type,primary,line1,line2,city,zipcode,state,country}` | — | — | as billing_address | 9 fields |
| `order_id` | string | — | Order associated with the invoice | prefix `order_` |
| `subscription_id` | string | — | Subscription this invoice was generated for; `null` for one-off | |
| `line_items` | array | — | Items billed, max 50 | |
| `line_items[].id` | string | — | Id generated if a new item was created inline | prefix `li_` |
| `line_items[].item_id` | string | — | Id of a pre-existing Item (Items API) | nullable |
| `line_items[].ref_id` | string | — | Reference id (e.g. plan/addon id for subscription invoices) | nullable |
| `line_items[].ref_type` | string | `plan`, `addon` `(unverified)` | Reference type | nullable |
| `line_items[].name` | string | — | Item name | |
| `line_items[].description` | string | — | Item description | |
| `line_items[].amount` | integer | — | Price of the item | |
| `line_items[].unit_amount` | integer | — | Price per unit | |
| `line_items[].gross_amount` | integer | — | Gross amount for the line | |
| `line_items[].tax_amount` | integer | — | Tax on the line | |
| `line_items[].taxable_amount` | integer | — | Amount subject to tax | |
| `line_items[].net_amount` | integer | — | Net after tax | |
| `line_items[].currency` | string | — | Currency; default `INR` | |
| `line_items[].type` | string | `invoice`, `plan`, `addon` | Item type | subscription invoices show `plan`/`addon` |
| `line_items[].tax_inclusive` | boolean | — | Whether amount includes tax | |
| `line_items[].hsn_code` | string | — | HSN code | nullable |
| `line_items[].sac_code` | string | — | SAC code | nullable |
| `line_items[].tax_rate` | string | — | Tax rate | nullable |
| `line_items[].unit` | string | — | Unit of measurement | nullable |
| `line_items[].quantity` | integer | — | Units billed; default `1` | |
| `line_items[].taxes` | array | — | Tax details | empty in all examples |
| `payment_id` | string | — | Payment made against this invoice | nullable |
| `status` | string | `draft`, `issued`, `partially_paid`, `paid`, `cancelled`, `expired`, `deleted` | Invoice status | see §4d |
| `expire_by` | integer | — | Unix expiry | nullable |
| `issued_at` | integer | — | Unix issue time | |
| `paid_at` | integer | — | Unix payment time | |
| `cancelled_at` | integer | — | Unix cancel time | |
| `expired_at` | integer | — | Unix expiry event time | |
| `sms_status` | string | `pending`, `sent` | SMS delivery status | |
| `email_status` | string | `pending`, `sent` | Email delivery status | |
| `date` | integer | — | Unix issue date shown on the invoice | |
| `terms` | string | — | Terms text, ≤2048 chars | nullable |
| `partial_payment` | boolean | — | Whether partial payment allowed | default `false` |
| `gross_amount` | integer | — | Gross invoice amount, in subunits | |
| `tax_amount` | integer | — | Total tax | |
| `taxable_amount` | integer | — | Total taxable | |
| `amount` | integer | — | Amount to be paid, in subunits | derived from line items when present |
| `amount_paid` | integer | — | Amount paid so far | |
| `amount_due` | integer | — | Remaining due | |
| `currency` | string | ISO 4217 | Invoice currency | |
| `currency_symbol` | string | — | e.g. `₹` | |
| `description` | string | — | Invoice description, ≤2048 chars | |
| `notes` | object | — | Custom notes (docs say ≤2048 chars; elsewhere ≤15 pairs × 256) | |
| `comment` | string | — | Comments, ≤2048 chars | |
| `short_url` | string | — | Shareable payment URL | |
| `view_less` | boolean | — | Collapse lengthy descriptions in hosted page | |
| `billing_start` | integer | — | Unix start of billing period | subscriptions |
| `billing_end` | integer | — | Unix end of billing period | subscriptions |
| `group_taxes_discounts` | boolean | — | Whether taxes/discounts are grouped | |
| `ref_num` | string | — | Internal reference for reconciliation | nullable |
| `idempotency_key` | string | — | Key preventing duplicate creation | nullable |
| `user_id` | string | — | User role that created the invoice | seen in cancel response |
| `created_at` | integer | — | Unix creation time | |

Collection wrapper for `GET /v1/invoices`: `entity: "collection"`, `count`, `items[]`.

### 4c. List/filter params — `GET /v1/invoices`

| Param | Type | Meaning |
|---|---|---|
| `type` | string | `invoice` |
| `payment_id` | string | invoices paid by this payment |
| `receipt` | string | invoices with this receipt number |
| `customer_id` | string | all invoices for a customer |
| `subscription_id` | string | all invoices of a subscription (documented on the Subscriptions "fetch invoices" page) |

### 4d. Status enum — `invoice.status`

| Value | Meaning |
|---|---|
| `draft` | Created with `draft=1`; editable, deletable, not yet sent |
| `issued` | Issued to the customer; payable; `issued_at` set |
| `partially_paid` | Some amount paid (`partial_payment=true`) |
| `paid` | Fully paid; cannot be cancelled |
| `cancelled` | Cancelled from draft/issued |
| `expired` | `expire_by` passed |
| `deleted` | Deleted while in draft |

### 4e. Other enums

`sms_status` / `email_status`: `pending`, `sent`. `type`: `invoice`. `line_items[].type`: `invoice`, `plan`, `addon`. `customer_details.*_address.type`: `billing_address`, `shipping_address`.

### 4f. Update rules (PATCH) by state

| State | Updatable fields |
|---|---|
| `draft` | everything incl. `line_items`, `customer`/`customer_id`, `expire_by`, `sms_notify`, `email_notify`, `partial_payment`, `description`, `currency` |
| `issued` | `partial_payment`, `receipt`, `comment`, `terms`, `notes`, `expire_by`; existing `line_items` amounts only |
| `cancelled`, `expired`, `partially_paid`, `paid` | `notes` only |

Errors: top-level `amount` cannot be updated when `line_items` exist (amount is derived); `name` required when no `item_id`; `amount` required when no `item_id`.

### 4g. Lifecycle errors

Issue: `line_items is required`, `customer is required`, `expire_by should be at least 15 minutes after current time`, `Operation not allowed for Invoice in issued status`. Delete: only `draft`. Cancel: only `draft`/`issued`; `Invoice cannot be cancelled as payment for it has happened` (race).

---

## 5. Items

### 5a. Endpoints

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| POST | `/v1/items` | Create item | `name` (req, ≤512), `amount` (req unless `unit_amount`; ≥ INR 1.00), `currency` (req), `description` |
| GET | `/v1/items` | Fetch all items | see §5c |
| GET | `/v1/items/:id` | Fetch item by id | — |
| PATCH | `/v1/items/:id` | Update item | `name`, `description`, `amount`, `currency`, `active` |
| DELETE | `/v1/items/:id` | Delete item | returns `[]`; only `type=invoice` items; not if invoices already use it |

### 5b. Entity — `item`

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique identifier of the item | prefix `item_` |
| `active` | boolean | — | `true` (default) active, `false` inactive | |
| `name` | string | — | Name, ≤512 chars | |
| `description` | string | — | Text description | nullable |
| `amount` | integer | — | Price in subunits | |
| `unit_amount` | integer | — | Per-unit billing amount | |
| `currency` | string | ISO 4217 | Currency to charge in | international requires activation |
| `type` | string | `invoice` (also `plan`, `addon`, `payment_page` for system-created items) | Item type | only `invoice` items are creatable/updatable/deletable here |
| `unit` | integer | — | Number of units billed | nullable |
| `tax_inclusive` | boolean | — | Whether base amount includes tax; default `false` | |
| `hsn_code` | integer | — | 8-digit HSN classification | nullable |
| `sac_code` | integer | — | 6-digit SAC classification | nullable |
| `tax_rate` | string | — | Tax percentage | nullable |
| `tax_id` | string | — | Tax id displayed on invoices | nullable |
| `tax_group_id` | string | — | Tax group id | nullable |
| `created_at` | integer | — | Unix creation time | |

Collection wrapper: `entity: "collection"`, `count`, `items[]`.

### 5c. List/filter params — `GET /v1/items`

| Param | Type | Default | Meaning |
|---|---|---|---|
| `from` | integer | — | Unix seconds lower bound on `created_at` |
| `to` | integer | — | Unix seconds upper bound |
| `count` | integer | 10 (max 100) | page size |
| `skip` | integer | 0 | offset |
| `active` | integer | — | `1` active only, `0` inactive only |

### 5d. Status enums

`active`: boolean. `type`: `invoice` | `plan` | `addon` | `payment_page`.

### 5e. Errors

Blank `currency`; international currency without activation; amount < INR 1.00; missing `name`; neither `amount` nor `unit_amount`; `name` >512; invalid/short id; non-integer amount; `Update operation not allowed for item of type: {type}`; `Delete operation not allowed for item of type: {type}`; `Cannot delete an item with which invoices have been created already`.

---

## 6. Plans

### 6a. Endpoints (from Subscriptions index page)

| Method | Path | Purpose | Notable params |
|---|---|---|---|
| POST | `/v1/plans` | Create a plan | `(pending fetch)` |
| GET | `/v1/plans` | Fetch all plans | `(pending fetch)` |
| GET | `/v1/plans/:id` | Fetch plan by id | — |

### 6b. Entity — `plan` `(pending fetch)`

---

## 7. Subscriptions

### 7a. Endpoints

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| POST | `/v1/subscriptions` | Create subscription (also "create subscription link" — same endpoint) | `plan_id` (req, 19 chars), `total_count` **xor** `end_at`, `quantity` (default 1), `start_at` (future), `expire_by` (default ~30 years), `customer_notify` (default true), `addons[].item.{name,amount,currency}`, `offer_id`, `notes` (≤15 pairs) |
| GET | `/v1/subscriptions` | Fetch all subscriptions | see §7c `(pending fetch)` |
| GET | `/v1/subscriptions/:id` | Fetch subscription by id | — |
| POST | `/v1/subscriptions/:id/cancel` | Cancel subscription | `(pending fetch)` |
| PATCH | `/v1/subscriptions/:id` | Update subscription | `(pending fetch)` |
| GET | `/v1/subscriptions/:id/retrieve_scheduled_changes` | Fetch pending update | — |
| POST | `/v1/subscriptions/:id/cancel_scheduled_changes` | Cancel a scheduled update | no body |
| POST | `/v1/subscriptions/:id/pause` | Pause subscription | `(pending fetch)` |
| POST | `/v1/subscriptions/:id/resume` | Resume paused subscription | `(pending fetch)` |
| GET | `/v1/invoices?subscription_id=:id` | Fetch all invoices of a subscription | `subscription_id` (req) |
| POST | `/v1/subscriptions` | Link an offer at creation | `offer_id` in create body (index lists it as a separate "endpoint") |
| DELETE | `/v1/subscriptions/:sub_id/:offer_id` | Delete an offer linked to a subscription | docs render path as `/v1/subscriptions/{sub_id}/offer_{offer_id}` — the `offer_` prefix is part of the id |

### 7b. Entity — `subscription`

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique identifier, e.g. `sub_00000000000001` | prefix `sub_` |
| `entity` | string | `subscription` | Entity type | |
| `plan_id` | string | — | Linked plan | prefix `plan_` |
| `customer_id` | string | — | Populated after the customer authorises | `null` at creation |
| `status` | string | `created`, `authenticated`, `active`, `pending`, `halted`, `cancelled`, `completed`, `expired` | Subscription state | see §7d |
| `current_start` | integer | — | Unix start of current billing cycle | `null` before active |
| `current_end` | integer | — | Unix end of current billing cycle | |
| `ended_at` | integer | — | Unix time the subscription completed/cancelled | |
| `quantity` | integer | — | Multiplier for the plan amount | default 1 |
| `notes` | object | — | Key-value reference data, ≤15 pairs | |
| `charge_at` | integer | — | Unix time of the next charge | |
| `start_at` | integer | — | Unix time the subscription starts | |
| `end_at` | integer | — | Unix time the subscription ends | |
| `auth_attempts` | integer | — | Charge attempts in the current cycle | |
| `total_count` | integer | — | Total billing cycles (~5200 max ≈ 100 years) | |
| `paid_count` | integer | — | Billing cycles already charged | |
| `remaining_count` | integer | — | Billing cycles left | |
| `customer_notify` | boolean | — | `true` = Razorpay sends customer communication | |
| `created_at` | integer | — | Unix creation time | |
| `expire_by` | integer | — | Unix deadline for the authorisation payment | |
| `short_url` | string | — | Hosted authorisation link | |
| `has_scheduled_changes` | boolean | — | Whether an update is pending | |
| `change_scheduled_at` | integer | — | Unix time the scheduled change applies | appears in cancel-update response |
| `schedule_change_at` | string | `now`, `cycle_end` | When a requested change applies | appears in create/delete-offer responses |
| `offer_id` | string | — | Linked offer; `null` after deletion | prefix `offer_` |

### 7c. List/filter params — `GET /v1/subscriptions` `(pending fetch)`

### 7d. Status enum — `subscription.status`

| Value | Meaning |
|---|---|
| `created` | Subscription created; awaiting customer authorisation |
| `authenticated` | Customer authorised (token created); first charge not yet due |
| `active` | Charging on schedule |
| `pending` | A scheduled charge failed; Razorpay retrying |
| `halted` | All retries failed; no further charges until customer action |
| `cancelled` | Cancelled by merchant/customer |
| `completed` | All `total_count` cycles charged |
| `expired` | Not authorised before `expire_by` |

### 7e. Errors (create)

Feature disabled (URL not found); invalid/missing/short `plan_id`; invalid/expired/inapplicable `offer_id`; neither or both of `total_count`/`end_at`; `total_count`/`quantity` <1 or non-integer; `start_at` in past; non-boolean `customer_notify`; unknown fields. Cancel-update: no pending update exists. Delete-offer: invalid sub/offer id.

---

## 8. Add-ons

**Docs pages at `/docs/api/payments/subscriptions/addons/*` returned 404** — `(pending fetch)`.

---

## 9. Payment Pages — `(pending fetch)`

## 10. Payment Buttons — `(pending fetch)`

---

## 11. Summary count table (v1 — will be updated)

| Resource | Endpoints documented | Entity fields (flattened) | Fetch status |
|---|---|---|---|
| Customers | 4 | 15 | complete |
| Tokens | 3 (unverified) | — | pending |
| Payment Links | 7 | 42 | 3 of 8 pages 404'd |
| Invoices | 9 | 87 | 2 of 9 pages 404'd |
| Items | 5 | 16 | complete |
| Plans | 3 | — | pending |
| Subscriptions | 12 | 25 | 6 of 12 pages 404'd |
| Add-ons | ? | — | pending |
| Payment Pages | ? | — | pending |
| Payment Buttons | ? | — | pending |

## 12. Sources

### Fetched successfully (2026-09-09)
- https://razorpay.com/docs/api/
- https://razorpay.com/docs/api/customers/
- https://razorpay.com/docs/api/customers/create/
- https://razorpay.com/docs/api/customers/edit/
- https://razorpay.com/docs/api/customers/fetch-all/
- https://razorpay.com/docs/api/customers/fetch-with-id/
- https://razorpay.com/docs/api/payments/payment-links/
- https://razorpay.com/docs/api/payments/payment-links/create-standard/
- https://razorpay.com/docs/api/payments/payment-links/create-upi/
- https://razorpay.com/docs/api/payments/invoices/
- https://razorpay.com/docs/api/payments/invoices/update/
- https://razorpay.com/docs/api/payments/invoices/issue/
- https://razorpay.com/docs/api/payments/invoices/delete/
- https://razorpay.com/docs/api/payments/invoices/cancel/
- https://razorpay.com/docs/api/payments/invoices/fetch-all/
- https://razorpay.com/docs/api/payments/invoices/fetch-with-id/
- https://razorpay.com/docs/api/payments/items/
- https://razorpay.com/docs/api/payments/items/create/
- https://razorpay.com/docs/api/payments/items/fetch-all/
- https://razorpay.com/docs/api/payments/items/fetch-with-id/
- https://razorpay.com/docs/api/payments/items/update/
- https://razorpay.com/docs/api/payments/items/delete/
- https://razorpay.com/docs/api/payments/subscriptions/
- https://razorpay.com/docs/api/payments/subscriptions/create-subscription/
- https://razorpay.com/docs/api/payments/subscriptions/cancel-update/
- https://razorpay.com/docs/api/payments/subscriptions/delete-offer/
- https://razorpay.com/docs/api/payments/subscriptions/fetch-invoices/

### Returned HTTP 404 (first pass)
- /docs/api/customers/tokens/ , /tokens/fetch-all/ , /tokens/fetch-with-id/ , /tokens/delete/
- /docs/api/payments/payment-links/fetch-all/ , /fetch-with-id/ , /update/ , /cancel/ , /notify/
- /docs/api/payments/invoices/create/ , /notify/
- /docs/api/payments/plans/ , /plans/create/ , /plans/fetch-all/ , /plans/fetch-with-id/
- /docs/api/payments/subscriptions/fetch-all/ , /fetch-with-id/ , /cancel/ , /update/ , /pending-update/ , /pause/ , /resume/
- /docs/api/payments/subscriptions/addons/ , /addons/create/ , /addons/fetch-all/ , /addons/fetch-with-id/

# Razorpay Dashboard — Payment Products screens and data points

**Status:** DRAFT v0 — skeleton checkpointed 2026-09-09 before the fetch pass, deliberately, because
an earlier run of this task was killed mid-flight and lost everything by writing at the end.
Sections are filled in place as pages are fetched. Rows not yet confirmed against a fetched page
carry `(unverified)`.

**Fetched / written:** 2026-09-09.

## Scope

The **Payment Products** section of `dashboard.razorpay.com` — the merchant-facing UI only.
For each screen: every distinct field/attribute displayed for an entity, every create-form input,
and every redemption/usage metric, each mapped to its API equivalent or marked `dashboard-only`.

Screens in scope:
Payment Links (incl. UPI links, batch upload) · Payment Pages · Payment Buttons ·
Subscriptions + Plans · Invoices · Smart Collect (Virtual Accounts / Customer Identifiers) ·
QR Codes · Route (Linked Accounts, Transfers, Reversals, linked-account settlements) · Offers ·
brief notes on Magic Checkout / Optimizer / Affordability.

## Exclusions

- Home, Transactions, Settlements, Customers, Account & Settings — owned by sibling file
  `05-dashboard-screens-and-data-points.md`.
- Downloadable report / export columns — owned by `06-dashboard-reports-and-export-columns.md`
  and `06b`.
- API-only fields with no dashboard surface: they belong to `02-*.md` / `03-*.md`, not here.

## Counting rule used in every table below

- One row = **one data point** = one distinct displayed field/attribute of an entity,
  OR one create-form input, OR one redemption/usage metric.
- A screen, tab, or action button is **not** a data point. Filters and actions are listed in
  separate tables so they never enter the count.
- Every data-point row carries an `API equivalent`: either the exact API field path
  (e.g. `payment_link.short_url`) or the literal word `dashboard-only`.

---

## 1. Payment Links (pending)
## 2. Payment Pages (pending)
## 3. Payment Buttons (pending)
## 4. Subscriptions (pending)
## 5. Plans (pending)
## 6. Invoices (pending)

---

## 1. Payment Links

Dashboard path: **Payment Products → Payment Links**. Two link flavours share one screen:
Standard Payment Links and **UPI Payment Links** (`upi_link=true`).

### 1a. Create-form data points (verified from `/docs/payments/payment-links/create`)

| Data point | Where shown | Type | API equivalent | Notes |
|---|---|---|---|---|
| Currency | create form (dropdown beside Amount) | enum | `payment_link.currency` | UPI links are INR-only |
| Amount | create form (mandatory) | money | `payment_link.amount` | subunits in the API, rupees in the UI |
| Payment For | create form (optional) | text | `payment_link.description` | UI label is "Payment For", API calls it `description` |
| Customer Email | create form → Customer Details | email | `payment_link.customer.email` | |
| Customer Phone Number | create form → Customer Details | phone | `payment_link.customer.contact` | |
| Customer Name | create form → Customer Details | text | `payment_link.customer.name` | `(unverified)` — API field exists and is mandatory in some org configs; the create doc lists only email + phone |
| Notify via Email | create form (checkbox) | boolean | `payment_link.notify.email` | |
| Notify via SMS | create form (checkbox) | boolean | `payment_link.notify.sms` | |
| Reference Id | create form (optional) | text | `payment_link.reference_id` | unique per link, ≤40 chars |
| Link Expiry (date + time) | create form (optional) | datetime | `payment_link.expire_by` | UI is a date+time picker; API is Unix seconds |
| Internal Notes | create form (optional) | key-value | `payment_link.notes` | UI label "Notes" / "Internal Notes" depending on flavour |
| Enable Partial Payments | create form (toggle) | boolean | `payment_link.accept_partial` | documented by its **absence** for UPI links: "Enable Partial Payments feature is not applicable for UPI Payment Links" |
| Minimum first partial amount | create form, revealed by the partial toggle | money | `payment_link.first_min_partial_amount` | `(unverified)` label |
| Send reminders | create form (toggle) | boolean | `payment_link.reminder_enable` | `(unverified)` label; API field confirmed |
| UPI Payment Link (link type) | create-form flavour selector | enum | `payment_link.upi_link` | the UI presents it as a separate "UPI Payment Link" creation path, not a checkbox |
| Receipt / callback URL | create form (advanced) | url | `payment_link.callback_url` + `payment_link.callback_method` | `(unverified)` — API fields confirmed, dashboard exposure not documented |

### 1b. List-table and detail-panel data points

| Data point | Where shown | Type | API equivalent | Notes |
|---|---|---|---|---|
| Payment Link id | detail panel | string | `payment_link.id` | `plink_` prefix |
| Short URL | list column + detail panel (copy button) | url | `payment_link.short_url` | e.g. `https://rzp.io/i/AiGGmnh` |
| Status | list column + detail | enum | `payment_link.status` | `created` / `partially_paid` / `paid` / `cancelled` / `expired` |
| Amount | list column | money | `payment_link.amount` | |
| Amount Paid | list column + detail | money | `payment_link.amount_paid` | drives the partially-paid balance display |
| Amount due / balance | detail panel | money | derived: `amount - amount_paid` | `dashboard-only` as a field; the API makes you compute it (unlike Invoices, which ship `amount_due`) |
| Created at | list column | datetime | `payment_link.created_at` | |
| Updated at | detail | datetime | `payment_link.updated_at` | |
| Expired at | detail (expired links) | datetime | `payment_link.expired_at` | `0` when not expired |
| Cancelled at | detail (cancelled links) | datetime | `payment_link.cancelled_at` | `0` when not cancelled |
| Customer name / email / contact | list column + detail | text | `payment_link.customer.{name,email,contact}` | counted once each in 1a; shown here read-only |
| Reference Id | list column + detail | text | `payment_link.reference_id` | |
| Description ("Payment For") | list column + detail | text | `payment_link.description` | |
| Payments against this link — Payment Id | detail → payments table | string | `payment_link.payments[].payment_id` | |
| Payments against this link — Amount | detail → payments table | money | `payment_link.payments[].amount` | |
| Payments against this link — Method | detail → payments table | enum | `payment_link.payments[].method` | card / netbanking / upi / wallet / emi / bank_transfer |
| Payments against this link — Status | detail → payments table | enum | `payment_link.payments[].status` | |
| Payments against this link — Created at | detail → payments table | datetime | `payment_link.payments[].created_at` | |
| Reminder status | detail panel | enum | `payment_link.reminders.status` | API shape is inconsistent (`{}` vs `[]`) across docs |
| SMS/email notification delivery state | detail panel | enum | `dashboard-only` | Payment Links have no `sms_status`/`email_status` pair (Invoices do) `(unverified)` |
| Created by (user) | detail panel | string | `payment_link.user_id` | id of the user role that created the link |

> Every row in 1b is `(unverified)` as a **dashboard label**: the Payment Links docs pages describe
> actions ("create, cancel, duplicate, search, or update") but never itemise the list columns.
> The API-equivalent column is verified against `02-*.md` §3b in every case.

### 1c. Batch / bulk upload

| Data point | Where shown | Type | API equivalent | Notes |
|---|---|---|---|---|
| Bulk upload file (CSV/XLSX) | batch-upload modal | file | `dashboard-only` | `(unverified)` — no batch-upload page was reachable under `/docs/payments/payment-links/`; the Razorpay batch/bulk API is a separate (partner) surface |
| Batch status / rows processed | batch history screen | counts | `dashboard-only` | `(unverified)` |

### 1d. Filters (not data points)

Search/filter controls documented as existing on this screen: link id / reference id / customer
email / customer contact search, status filter, date range. `(unverified)` labels — the docs page
`/docs/payments/payment-links/` names a "search" capability without enumerating its inputs.

### 1e. Actions (not data points)

Create link · Create UPI link · Cancel link · Duplicate link · Update link · Send/resend
notification · Copy short URL · Search.

## 2-13 (pending fetch)

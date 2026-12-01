# Razorpay data-point census — 07: RazorpayX, Recurring Payments, Partner OAuth & API miscellany

**Date:** 2026-09-09
**Status:** DRAFT IN PROGRESS — being filled incrementally.

## Scope

This file counts the data points exposed by the Razorpay **API surfaces that no
sibling census file owns**:

- **Part 1 — RazorpayX** (business banking): Contacts, Fund Accounts, Fund
  Account Validation, Payouts (+ status enums, `status_details`), Payout Links,
  Composite Payouts, Transactions (account statement), Balance.
- **Part 2 — Payment Gateway miscellany**: recurring payments (e-mandate, UPI
  AutoPay, card recurring) incl. registration link, recurring charge and tokens;
  **signature verification formulas**; Offers API; partner OAuth token endpoints.

**Not in this file** (owned elsewhere): Orders/Payments/Refunds (01);
Customers/Payment Links/Invoices/Subscriptions/Items/Plans (02);
Settlements/Disputes/Route/Smart Collect/QR (03); the webhook event catalogue and
generic API conventions (04); dashboard and report surfaces (05/05b/06/06b).

---

## READ THIS FIRST — RazorpayX is a SEPARATE PRODUCT LINE

> **RazorpayX is not part of the Payment Gateway.** It is a distinct business
> banking product with its own onboarding, its own activation, its own KYC and
> its own current account. **Having a live Payment Gateway account does NOT give
> you RazorpayX**, and none of the endpoints in Part 1 will authenticate or
> return data on a PG-only account.
>
> Practical consequences for a Node/Express internal dashboard:
> - Payouts move money **out** of a RazorpayX current account. PG settlements
>   (file 03) move money out of the PG balance. They are different ledgers.
> - The `X-Payout-Idempotency` header, the `account_number` request field and
>   the "Transactions" account-statement API exist **only** on RazorpayX.
> - RazorpayX API access is gated behind a dashboard toggle plus separate API
>   keys in some plans; treat every Part 1 field as **renderable only if
>   RazorpayX is activated**.
> - Do not design a single "balance" widget over both products — Part 1 Balance
>   is a bank balance; the PG balance is a payment-aggregator float.

---

<!-- Sections filled in below as research completes. -->
# PART 1 — RazorpayX (business banking)

All RazorpayX endpoints sit on `https://api.razorpay.com` and use the same HTTP
Basic auth (`key_id:key_secret`) as the PG, but the **keys and the account are
separate**. Availability is India / Malaysia / Singapore unless stated.

## 1.1 Contacts

A Contact is the person or business you pay. It is the parent of Fund Accounts.

### Endpoints

| Method | Path | Purpose | Notable params |
|---|---|---|---|
| POST | `/v1/contacts` | Create a Contact | `name` (req), `email`, `contact`, `type`, `reference_id`, `notes` |
| PATCH | `/v1/contacts/:id` | Update Contact details | any of the create fields |
| GET | `/v1/contacts` | Fetch all Contacts | filters `name`, `email`, `contact`, `reference_id`, `active`, `type`, `from`, `to`, `count`, `skip` *(unverified — filter list not shown on the index page)* |
| GET | `/v1/contacts/:id` | Fetch one Contact | — |
| PATCH | `/v1/contacts/:id` | Activate / deactivate a Contact | `active` (boolean) |

Create and update share `PATCH /v1/contacts/:id`; activation is the same
endpoint carrying only `active`. Five documented operations over four distinct
method+path pairs — counted as 5 below, since each is a separate integration.

### Contact entity fields

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique Contact id, e.g. `cont_00000000000001` | |
| `entity` | string | `contact` | Always the literal `contact` | |
| `name` | string | — | Contact's name, 3–50 chars | Allowed `a-z A-Z 0-9 space ' - _ / ( ) .`; cannot end in a special char except `.` |
| `contact` | string | — | Phone number | |
| `email` | string | — | Email address | |
| `type` | string | `vendor`, `customer`, `employee`, `self` (+ custom) | Classification, max 40 chars | **Custom types can only be created on the Dashboard**, not via API — a dashboard-only capability an internal UI cannot replicate |
| `reference_id` | string | — | Your own reference, max 40 chars | |
| `batch_id` | string | — | Set only when created via bulk upload | `null` for API-created contacts |
| `active` | boolean | `true`, `false` | Active state; `true` is the default | |
| `notes` | object | — | Up to 15 key-value pairs, 256 chars each | |
| `created_at` | integer | — | Unix timestamp | |

**11 entity fields.**

## 1.2 Fund Accounts

A Fund Account is the *destination* attached to a Contact. Its shape depends on
`account_type`, so the field count is per-variant.

### Endpoints

| Method | Path | Purpose | Notable params |
|---|---|---|---|
| POST | `/v1/fund_accounts` | Create a `bank_account` Fund Account | `contact_id`, `account_type=bank_account`, `bank_account{name,ifsc,account_number}` |
| POST | `/v1/fund_accounts` | Create a `vpa` Fund Account | `contact_id`, `account_type=vpa`, `vpa{address}` |
| GET | `/v1/fund_accounts` | Fetch all Fund Accounts | `contact_id` filter |
| GET | `/v1/fund_accounts/:id` | Fetch one Fund Account | — |
| PATCH | `/v1/fund_accounts/:id` | Activate / deactivate | `active` (boolean) |

Only `bank_account` and `vpa` have documented **create** endpoints. `card` and
`wallet` exist as payout destinations but are **not created through this API** —
card payouts take tokenised card details on the composite call, and Amazon Pay
wallet payouts are created compositely from the contact's phone number. Treat
`card` / `wallet` as read-shapes only (see 1.6).

### Fund Account entity — common fields

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | e.g. `fa_00000000000001` | |
| `entity` | string | `fund_account` | | |
| `contact_id` | string | — | Owning Contact | |
| `account_type` | string | `bank_account`, `vpa`, `card`, `wallet` | Which sub-object is populated | |
| `active` | boolean | `true`, `false` | | |
| `batch_id` | string | — | Set if bulk-uploaded | |
| `created_at` | integer | — | Unix timestamp | |

**7 common fields.**

### `bank_account` variant

| Field | Type | Description | Notes |
|---|---|---|---|
| `bank_account.name` | string | Account holder's name, 3–120 chars | |
| `bank_account.ifsc` | string | Beneficiary IFSC, exactly 11 chars | |
| `bank_account.bank_name` | string | Bank name, e.g. `HDFC Bank` | Response-only — you send the IFSC, Razorpay derives the name |
| `bank_account.account_number` | string | 5–35 chars, `a-z A-Z 0-9` | |
| `bank_account.notes` | array | Notes on the bank-account object | Documented as an **array**, not an object, unlike every other `notes` in the API — mirror it as-is |

**5 fields** → a `bank_account` Fund Account carries **12** fields.

### `vpa` variant

| Field | Type | Description | Notes |
|---|---|---|---|
| `vpa.address` | string | The UPI VPA, e.g. `gauravkumar@exampleupi` | |
| `vpa.username` | string | Part before `@` | *(unverified)* response-only split |
| `vpa.handle` | string | Part after `@` | *(unverified)* response-only split |

**3 fields** → a `vpa` Fund Account carries **10** fields.

## 1.3 Payouts

A payout moves money from your RazorpayX current account to a Contact's Fund
Account. This is the richest RazorpayX entity.

### Endpoints

| Method | Path | Purpose | Notable params |
|---|---|---|---|
| POST | `/v1/payouts` | Create a payout to a bank account | `account_number`, `fund_account_id`, `amount`, `currency`, `mode`, `purpose`, `queue_if_low_balance`, `reference_id`, `narration`, `notes` |
| POST | `/v1/payouts` | Create a payout to a VPA | same body with `mode=UPI` |
| GET | `/v1/payouts?account_number={acct}` | Fetch all payouts | `account_number` is **mandatory** on the list call |
| GET | `/v1/payouts/:id` | Fetch a payout by id | — |
| PATCH | `/v1/payouts/:id/cancel` | Cancel a **queued** payout | Only valid while `status=queued` |

Idempotency: payout creation accepts an **`X-Payout-Idempotency`** request
header so a retried POST cannot double-pay. This header is RazorpayX-only.

### Payout entity fields

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | e.g. `pout_00000000000001` | |
| `entity` | string | `payout` | | |
| `fund_account_id` | string | — | Destination Fund Account | |
| `amount` | integer | — | Paise; **minimum 100** (₹1) | Excludes fees and tax, which are debited separately |
| `currency` | string | `INR` | | |
| `notes` | object | — | ≤15 pairs, 256 chars each | |
| `fees` | integer | — | Payout fee, in paise | **Only returned once the payout starts processing** — absent/0 while queued |
| `tax` | integer | — | Tax on the fee, in paise | Same timing caveat as `fees` |
| `status` | string | see 1.3.1 | Lifecycle state | 9 documented values |
| `utr` | string | — | Bank Unique Transaction Reference | `null` until processed; this is what the payee's statement shows |
| `mode` | string | `NEFT`, `RTGS`, `IMPS`, `UPI`, `card`, `amazonpay` | Transfer rail | **Case-sensitive**: bank rails uppercase, card/wallet lowercase |
| `purpose` | string | `refund`, `cashback`, `payout`, `salary`, `utility bill`, `vendor bill` (+ custom) | Classification | Custom purposes are **Dashboard-only** |
| `reference_id` | string | — | Your reference, max 40 chars | |
| `debit_account_number` | string | — | The source current account actually debited | |
| `narration` | string | — | Bank-statement text, max 30 chars | Only `a-z A-Z 0-9 space`; **only the first 9 characters are guaranteed to survive** on the beneficiary statement — put the meaningful part first |
| `batch_id` | string | — | Set if bulk-uploaded | |
| `fee_type` | string | e.g. `free_payout` | Which fee bucket applied | Reflects free-payout allowance consumption |
| `status_details` | object | — | Why the payout is in its current status | |
| `status_details.description` | string | — | Human-readable explanation | Safe to surface verbatim in a dashboard |
| `status_details.source` | string | `gateway`, `beneficiary_bank`, `business`, `internal` | Who caused it | The best triage field: `business` = your problem, `beneficiary_bank` = the payee's |
| `status_details.reason` | string | see 1.3.2 | Machine-readable reason code | 36 documented codes |
| `created_at` | integer | — | Unix timestamp | |

**22 entity fields** (19 top-level + 3 flattened `status_details`).

`queued_at`, `reversed_at`, `scheduled_at` and `failure_reason` appear in some
payout payloads and webhook bodies but were **not** on the fetched create-payout
field table — *(unverified)*, do not build a schema column on them.

### 1.3.1 Payout `status` enum — 9 values

| Status | Meaning | Terminal? |
|---|---|---|
| `pending` | Awaiting approval, when the Approval Workflow feature is on | No |
| `queued` | Insufficient balance; held rather than failed (needs `queue_if_low_balance=true`) | No |
| `scheduled` | Waiting for its scheduled date/time | No |
| `processing` | With Razorpay or the partner bank | No |
| `processed` | Successfully credited to the beneficiary's bank | **Yes** |
| `reversed` | Attempt failed; funds credited back to your account | **Yes** |
| `cancelled` | Manually cancelled by a user (only reachable from `queued`) | **Yes** |
| `rejected` | Rejected in the approval workflow, or not approved before its scheduled time | **Yes** |
| `failed` | Failed by the current-account partner bank | **Yes** |

Dashboard design note: `processed` is the only success terminal. `reversed` and
`failed` differ in *where the money is* — both need a retry, but `reversed`
means funds have already returned. Do not collapse them into one error badge.

### 1.3.2 `status_details.reason` — 36 documented codes

**With `failed` / `reversed`:**

| Reason | Source | Description |
|---|---|---|
| `bank_account_closed` | `beneficiary_bank` | Beneficiary account is closed |
| `bank_account_frozen` | `beneficiary_bank` | Beneficiary account is frozen |
| `bank_account_invalid` | `beneficiary_bank` | Invalid beneficiary account details |
| `beneficiary_account_dormant` | `beneficiary_bank` | Beneficiary account is dormant |
| `beneficiary_bank_failure` | `beneficiary_bank` | Technical issue at the beneficiary bank |
| `beneficiary_bank_offline` | `beneficiary_bank` | Beneficiary bank systems offline |
| `beneficiary_bank_rejected` | `beneficiary_bank` | Rejected by the beneficiary bank |
| `beneficiary_bank_technical_error` | `beneficiary_bank` | Technical issue at the beneficiary bank |
| `beneficiary_psp_offline` | `beneficiary_bank` | Beneficiary UPI PSP systems offline |
| `imps_not_allowed` | `beneficiary_bank` | IMPS not enabled on the beneficiary account |
| `invalid_ifsc_code` | `beneficiary_bank` | IFSC code is invalid |
| `npci_beneficiary_timeout` | `beneficiary_bank` | Temporary NPCI-to-beneficiary-bank issue |
| `transaction_limit_exceeded` | `beneficiary_bank` | Amount exceeds the beneficiary account's limit |
| `amount_limit_exhausted_neft` | `business` | Your account's NEFT 24x7 limit is exhausted |
| `beneficiary_account_invalid` | `business` | Invalid beneficiary account number |
| `beneficiary_vpa_invalid` | `business` | UPI VPA validation failed |
| `insufficient_funds` | `business` | Insufficient funds in your account |
| `invalid_beneficiary` | `business` | Customer account does not exist with the wallet provider |
| `gateway_down` | `gateway` | Partner bank is facing technical issues |
| `gateway_technical_error` | `gateway` | Temporary technical issue at the partner bank |
| `gateway_timeout` | `gateway` | Timed out at the partner bank |
| `server_error` | `internal` | Contact support |
| `server_error_temporary` | `internal` | Temporary technical issue |

**With `processing`:**

| Reason | Source | Description |
|---|---|---|
| `beneficiary_bank_confirmation_pending` | `beneficiary_bank` | Credit confirmation pending |
| `bank_window_closed` | `gateway` | The rail's window for the day is closed |
| `payout_bank_processing` | `gateway` | Being processed by the partner bank |
| `amount_limit_exhausted` | `business` | That mode's 24x7 limit for your account is exhausted |
| `partner_bank_pending` | `internal` | Being processed by our partner bank |

**With `processed`:** `payout_processed` (`beneficiary_bank`) — money credited.

**With `pending`:** `pending_approval` (`business`) — awaiting approver(s).

**With `queued`:**

| Reason | Source | Description |
|---|---|---|
| `gateway_degraded` | `gateway` | Partner bank systems are down |
| `beneficiary_bank_down` | `gateway` | Beneficiary bank systems not working |
| `low_balance` | `business` | Insufficient balance in your account |
| `syncing_balance` | `gateway` | Balance is being synced with the bank |
| `fee_recovery_pending` | `business` | A pending fee-recovery payout is blocking this one |

Two traps worth encoding in a dashboard: `bank_window_closed` and
`amount_limit_exhausted` sit under **`processing`**, not failure — a naive
"any reason code means broken" rule raises false alarms. And
`fee_recovery_pending` stalls *every* payout until you fund a fee-recovery
debit; that is an account-wide condition, not a per-payout one.

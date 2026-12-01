# Razorpay Settlement, Recon, Adjustment and Tax-Invoice Reports — Column-by-Column vs API

> **Status: DRAFT / IN PROGRESS.** Checkpointed 2026-09-09 after the first fetch batch so the
> work survives a host restart. Rows still being filled in are marked `(pending)`.

**Date:** 2026-09-09

## Scope

The money-movement half of the Razorpay merchant dashboard's report catalogue, column by column,
each column mapped either to an exact Razorpay API field path or marked `report-only`:

1. Settlements report
2. Settlement Reconciliation ("combined") report
3. Razorpay's Tax Invoice / GST invoice to the merchant (the monthly fee invoice)
4. Account balance / statement export, if one exists
5. Adjustments report, if one exists
6. Instant / on-demand settlements report, if one exists

Plus the item-level field list of `GET /v1/settlements/recon/combined`, which is the API twin of
the recon report and therefore the pivot of the whole report-vs-API comparison.

## Exclusions

- All other reports — payments, refunds, orders, disputes, per-product reports, custom reports.
  Those belong to sibling file `06-…`.
- Dashboard on-screen (non-export) fields — sibling files `05-…` / `05b-…`.
- Non-settlement API entities — sibling file
  `03-api-settlements-disputes-route-smartcollect-qr.md`.

(pending — body under construction)

---

## A. The settlement-recon API item fields — `GET /v1/settlements/recon/combined`

Recovered 2026-09-09 from `https://razorpay.com/docs/api/settlements/fetch-recon/`. This is the
API twin of the dashboard's Settlement Reconciliation report and the pivot of the whole
report-vs-API comparison. **27 item-level fields.** All paths below are rooted at
`settlement_recon.items[]` (the wrapper is `entity: "collection"`, `count`, `items[]`).

| Field | Type | Description (verbatim / close paraphrase) |
|---|---|---|
| `entity_id` | string | "The unique identifier of the transaction that has been settled" — a `pay_…`, `rfnd_…`, `trf_…` or `adj_…` id depending on `type` |
| `type` | string | Transaction type: `payment`, `refund`, `transfer`, `adjustment` |
| `debit` | integer | "The amount, in currency subunits, that has been debited from your account" |
| `credit` | integer | "The amount, in currency subunits, that has been credited to your account" |
| `amount` | integer | "The total amount, in currency subunits, debited or credited from your account" |
| `currency` | string | "The 3-letter ISO currency code for the transaction" |
| `fee` | integer | "The fees, in currency subunits, charged to process the transaction" |
| `tax` | integer | "The tax on the fee, in currency subunits, charged to process the transaction" |
| `on_hold` | boolean | Whether transfer settlement is held (`true`) or released (`false`) |
| `settled` | boolean | Whether the transaction has been settled |
| `created_at` | integer | Unix timestamp when the transaction was created |
| `settled_at` | integer | Unix timestamp when the transaction was settled |
| `settlement_id` | string | "The unique identifier of the settlement transaction" (`setl_…`) |
| `posted_at` | string / null | Timestamp when the transaction was posted |
| `credit_type` | string | Type of credit classification (sample: `default`) |
| `description` | string | "Brief description about the transaction" |
| `notes` | object | Notes attached to the transaction |
| `payment_id` | string / null | Id of the linked payment (set for refunds/transfers); `null` for payments |
| `settlement_utr` | string | "The unique reference number linked to the settlement" |
| `order_id` | string / null | Id of the associated order, if any |
| `order_receipt` | string / null | "Receipt number entered while creating the Order" |
| `method` | string | Payment method: `card`, `netbanking`, `wallet`, `upi`, `emi` |
| `card_network` | string | Visa, MasterCard, Amex, Maestro, RuPay, Diners, unknown |
| `card_issuer` | string | "4-character code denoting the issuing bank" (unset for foreign cards) |
| `card_type` | string | `credit` or `debit` |
| `dispute_id` | string / null | Identifier of any associated dispute |

**Query params:** `year` (integer, required, `YYYY`) · `month` (integer, required, `MM`) ·
`day` (integer, optional, `DD`) · `count` (integer, optional, **1–1000**) · `skip` (integer,
optional). Note the `count` ceiling is **1000**, not the usual 100 — corrects the `(unverified)`
row in sibling file `03-…`.

**Correction to sibling file 03:** the recon endpoint's sub-page is
`/docs/api/settlements/fetch-recon/`, not `/docs/api/settlements/settlement-recon/`. File 03's
section 1b(iii) is now filled in by the table above.

---

## B. Settlement break-up — the dashboard's own arithmetic

From `https://razorpay.com/docs/payments/settlements/dashboard`. This is the six-component
break-up shown per settlement and mirrored in the Settlements report's amount columns.

| Component | Definition (verbatim) | API equivalent |
|---|---|---|
| Payment | "The total payment amount that is being settled before deductions." | `settlement_recon.items[]` filtered `type=payment`, summed `amount` — **not a scalar API field** |
| Adjustment | "Adjustments to transactions, if any." | `settlement_recon.items[]` filtered `type=adjustment`, summed `amount` |
| Tax | "Tax deducted on the payment." | `settlement.tax` (documented `0` for a normal settlement — see gap list) / sum of `settlement_recon.items[].tax` |
| Fee | "Fees deducted by Razorpay for the transactions." | `settlement.fees` (documented `0` for a normal settlement) / sum of `settlement_recon.items[].fee` |
| Transfer | "Transfers made if any, Transfers are payouts made to your linked accounts" | `settlement_recon.items[]` filtered `type=transfer`, summed `amount` |
| Refunds | "Refunds made if any, are refunds you have issued to your customer." | `settlement_recon.items[]` filtered `type=refund`, summed `amount` |

Documented identity: **Amount settled = Payment − Adjustment − Tax − Fee − Transfer + Refunds**
(doc's worked example: Payment ₹50.00, Refunds ₹10.00, Tax ₹2.88, Fee ₹16.00 → net ₹20.94).

Also documented for merchants with **segregated balances**, the channel-wise settlement report
adds: **Channel Type** (Online Domestic + International Cards / In-Person / Alternate Payment
Method International) and **Balance Account id**. Neither appears anywhere in the Settlements or
recon API entities — see gap list.

---

## C. Report catalogue — the settlement/money-movement slice

From `https://razorpay.com/docs/payments/dashboard/reports/list-of-reports/` (descriptions
verbatim). Razorpay's own catalogue groups reports by product; four of the eight Payment Gateway
reports are in this file's scope. **Note that "Combined Report" and "Settlement Recon" are two
distinct reports**, not synonyms — a distinction that is easy to miss and that changes the count.

| # | Report | Razorpay's description (verbatim) | Columns | In scope here |
|---|---|---|---|---|
| 1 | **Settlements** | "This report provides a list of the settlement(s) in the selected time range." | 7 | yes |
| 2 | **Combined Report** | "This report provides all transactions (payments, refunds, adjustments and transfers) and settlements made in the selected time range." | 25 | yes |
| 3 | **Settlement Recon** | "This report provides a detailed list of all transactions (payments, refunds, and adjustments) against every settlement in the selected time range." | 27 | yes |
| 4 | **Monthly Invoice** | "An invoice for transactions and the corresponding payments." | 25 | yes |
| — | Payments / Orders / Refunds / Instant Refunds | — | — | no → sibling `06-…` |
| — | Route (Transfers, Reversals, Custom Transfers with Notes) | — | — | no → sibling `06-…` |
| — | Payment Links / Buttons / Pages / Subscriptions / QR Codes / Offshore Remittance | — | — | no → sibling `06-…` |

**Method note — how the columns below were obtained.** Razorpay does not publish the column lists
in prose anywhere; every fetched doc page stops at the one-line description above. It *does* link a
sample `.xlsx` per report. The column lists in sections D–G are read directly out of row 1 of those
workbooks (`xl/worksheets/sheet1.xml` + `xl/sharedStrings.xml`), so they are **verbatim exports,
not inferred**:

- Settlements — `https://razorpay.com/docs/build/browser/assets/images/sample-settlements-report.xlsx`
- Combined — `…/sample-combined-report.xlsx`
- Settlement Recon — `…/sample-settlements-recon-report.xlsx`
- Monthly Invoice — `…/sample-monthly-invoice-report.xlsx`

All four fetched HTTP 200 on 2026-09-09. In the Settlements workbook column `A` is an unlabelled
spacer and the headers begin at `B` — the report is 7 columns, not 8.

Formats: CSV / XLS / XLSX. Date range: 95 days standard, but **Settlements and Settlement Recon
(with Payments) additionally offer Current Financial Year / Previous Financial Year** straight from
the date picker. Max 3 concurrent generations; daily/weekly/monthly email scheduling available.

---

## D. Report 1 — Settlements (7 columns)

The thinnest report in the catalogue and the only one with a **perfect** API twin: it is the
`settlement` entity minus the constant `entity` discriminator.

| Column | Type | Description | API equivalent |
|---|---|---|---|
| `id` | string | Settlement id (`setl_…`); sample `setl_K4eBPTyLTnLCGr` | `settlement.id` |
| `amount` | decimal | Amount settled. **Rupees in the report** (sample `1.91`), paise in the API — a unit conversion, not a missing field | `settlement.amount` |
| `status` | string | `created` / `processed` / `failed`; sample `processed` | `settlement.status` |
| `fees` | decimal | Total fee charged for processing all payments in the settlement (sample `0.0`) | `settlement.fees` |
| `tax` | decimal | Tax on `fees` (sample `0.0`) | `settlement.tax` |
| `utr` | string | Bank UTR for tracing the credit in the bank statement | `settlement.utr` |
| `created_at` | datetime | Creation time (Excel serial in the workbook, Unix epoch in the API) | `settlement.created_at` |

**0 report-only columns.** Anything a merchant sees in this report can be rendered from
`GET /v1/settlements/`.

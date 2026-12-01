# Razorpay Payment Gateway Dashboard — core screens and data points

**Scope:** the human-facing UI of `dashboard.razorpay.com` for the **Payment Gateway** product —
Home/overview widgets, Transactions (Payments, Refunds, Orders, Disputes, Success Rate),
Settlements, Customers, and the whole Account & Settings tree (Website & App → API Keys /
Webhooks / business website; Business Settings; Payments & Refunds; Bank Accounts &
Settlements; Notifications; Checkout; International; Payment Methods; team users / roles /
permissions).

**Excluded on purpose:**
- Payment Products screens (Payment Links, Payment Pages, Payment Buttons, Subscriptions,
  Invoices, Smart Collect, QR Codes, Route, Offers) — sibling file `05b`.
- Downloadable report columns — sibling files `06` / `06b`.

**Fetched:** 2026-09-09. **Status:** IN PROGRESS — draft checkpointed early on purpose.

## Counting rule used in every table below

A **data point** = one distinct field/attribute displayed for an entity, **or** one analytics
metric, **or** one configurable setting. A screen, a tab, or an action button is **not** a data
point. Filters and actions therefore live in their own tables and never enter the count.
Every data-point row carries an `API equivalent` column: either the exact API field path
(`payment.fee`, `payment.card.last4`, `settlement.utr`, `dispute.phase`, `customer.gstin`) or
the literal word `dashboard-only`.

Rows whose label could not be confirmed from a fetched Razorpay page are marked `(unverified)`.

## 1. Navigation map (verified from `/docs/payments/dashboard/`)

- **Home** — AI-Powered Assistant, Account Overview, Key Updates, Payments Overview,
  Top Insights, Payment Method Split, Products for You
- **Transactions** → Payments · Refunds · Orders · Disputes · Success Rate
- **Settlements**
- **Reports** → Download / Schedule *(columns owned by 06/06b)*
- **Payment Products** → Offers · Invoices · Payment Button · Payment Links · Route ·
  Subscriptions · Smart Collect *(owned by 05b)*
- **Customers**
- **Account & Settings** → Website & App · Business Settings · Payments & Refunds ·
  Bank Accounts & Settlements · Notifications · Checkout · International · Payment Methods

Verified Account & Settings leaf pages (URLs under `/docs/payments/dashboard/account-settings/`):
`business-website-details`, `api-keys`, `webhooks`, `account-details`, `business-details`,
`customer-support-details`, `activation-details`, `support-tickets`, `manage-team`, `credits`,
`balances`, `transaction-limits`, `capture-refund`, `bank-account-details`,
`settlement-details`, `email-sms-whatsapp`, `checkout-styling`, `checkout-features`, `firs`,
`international-payment-codes`, `payment-methods`.

## 2. Per-screen tables

*(being filled in)*

## 9. Final count table

*(being filled in)*

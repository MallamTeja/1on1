# Razorpay Payment Gateway Dashboard — Reports & Export Columns

**Date:** 2026-09-09
**Status:** DRAFT — checkpointed mid-research. Sections marked `(pending)` are still being filled.

## Scope
Every downloadable report / export in the Razorpay **Payment Gateway** dashboard, and every documented column, with an `API equivalent` verdict per column.

## Exclusions (owned by sibling file 06b)
Settlements report, Settlement Reconciliation / combined report, Tax Invoice / GST invoice, balance statement, adjustments, instant settlements. Dashboard on-screen fields are owned by 05 / 05b.

## Confirmed report-engine facts
- Formats: CSV, XLS, XLSX.
- Standard date-range limit **95 days**; Payments / Settlements / Settlement-Recon also offer Current + Previous Financial Year.
- Max **3** reports generating concurrently.
- Scheduling: daily / weekly / monthly at a chosen time, emailed to recipients, with a schedule name; T+1 date pick for duration.
- Source: https://razorpay.com/docs/payments/dashboard/reports/

## Discovered URL scheme
Per-product report docs live at `https://razorpay.com/docs/payments/<product>/view-reports/`
(confirmed to exist for payment-links, payment-pages, payment-button).

## Report catalogue
(pending)

## Per-report columns
(pending)

## Custom Reports
(pending)

## GAP LIST — report-only columns
(pending)

## Final count table
(pending)

## Sources
- https://razorpay.com/docs/payments/dashboard/reports/
- 404s: /reports/payments/, /reports/refunds/, /reports/settlements/, /reports/settlement-recon/, /payments/settlements/reports/
- llms.txt at razorpay-881012b3.mintlify.site returned only region/category tree, no report paths — not useful.

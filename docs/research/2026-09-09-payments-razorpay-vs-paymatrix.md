# Razorpay vs Paymatrix.in — company and pricing comparison

**Researched:** 2026-09-09 · **Status:** research note, not a decision
**Question asked:** started date, current userbase, commission per payment,
features.

## Read this first — the comparison is category-mismatched

Razorpay and Paymatrix.in are **not competitors and not the same kind of
product.** Comparing their "commission per payment" side by side is an
apples-to-oranges comparison unless you know which layer each one sits on:

| | Razorpay | Paymatrix.in |
|---|---|---|
| Layer | **Payment infrastructure** (gateway / aggregator) | **Vertical consumer app** built *on top of* a gateway |
| Sells to | Businesses that need to accept money | Tenants and landlords paying/collecting rent |
| Who pays the fee | The **merchant** (a cost of accepting payment) | The **tenant** (a convenience fee to use a credit card) |
| What the fee buys | Card rails, settlement, PCI scope, reconciliation | Converting a credit card into a **bank-account** rent credit |

Paymatrix is a **customer** of this layer, not a rival to it. Its whole
product is a *rails arbitrage*: it lets you pay rent — which landlords will
only accept into a bank account — using a credit card, and charges you for
the conversion. Razorpay is one of the things that could be sitting
underneath it.

**Practical consequence:** Razorpay's 2% and Paymatrix's 1.5% are not
comparable numbers. Razorpay's 2% is a *merchant discount* on any payment.
Paymatrix's 1.5% is a *consumer surcharge* on one specific payment type.
Paymatrix's 1.5% cannot be its true unit economics — it has to pay its own
gateway out of that 1.5%, which is why the model needs float, lending, or a
parent balance sheet to work. It got the parent balance sheet (see below).

### Naming trap — two unrelated "PayMatrix" companies

- **`paymatrix.in`** — the Hyderabad rent-payments company in this document.
- **`paymatrix.io`** — a **different, unrelated** company ("Empowering
  Businesses with Seamless Payment Solutions").

Do not cite one for the other. This note only covers `paymatrix.in`.

## Founded / started

| | Razorpay | Paymatrix.in |
|---|---|---|
| Founded | **2014** | **2016** (Hyderabad, ~April); some sources say work started 2015 |
| Founders | Harshil Mathur (CEO), Shashank Kumar — both IIT Roorkee alumni | Mukesh Chandra Anchuri (CEO), Anusha Kurupathi Parambil (CMO, IIM-A MBA), Muralidhar Naik (CIO, BIT Mesra) |
| HQ | Bengaluru | Hyderabad |
| Status today | Independent, **IPO-track** | **Acquired** — absorbed into Muthoot FinCorp ONE |

## Ownership / exit

- **Razorpay** — private, valued **$9.2B** at its June 2025 Series G. Filed a
  **confidential DRHP with SEBI in June 2026**, reportedly targeting a listing
  at **$5–6B**.
  - ⚠️ **Note the gap:** a $5–6B listing target against a $9.2B private mark
    is a **down-round IPO** signal, not a growth story. Either the private
    mark was inflated or public markets are pricing Indian fintech lower.
    Both readings matter if you ever depend on them commercially.
- **Paymatrix.in** — **Muthoot Fincorp acquired a 54% majority stake on
  21 June 2021**, buying out existing investors. Deal value undisclosed.
  Services have since been **folded into the Muthoot FinCorp ONE** super-app.
  The `paymatrix.in` site now leads with "Now a part of the Muthoot Pappachan
  Group" — i.e. **the standalone brand is effectively wound down.**

## Userbase and scale — the difference is ~3 orders of magnitude

| | Razorpay | Paymatrix.in |
|---|---|---|
| Users | **12M+ merchants** (see caveat) | **82,000+ customers** (at 2021 acquisition) |
| Volume | **~$180B annualised TPV** | **₹200 crore (~$27M) cumulative, lifetime** |
| Revenue | **₹3,783 crore FY25**, +65% YoY | Not disclosed |
| Profitability | **₹1,209 crore FY25 loss** (ESOP + reverse-flip charges) | Not disclosed |
| Total funding | ~$1.4B+ across rounds | **~$711K** across 5 rounds, 27 investors |

Razorpay's *annual* volume is roughly **6,600× Paymatrix's entire lifetime
volume**. On merchant/customer count it is ~146× larger. These are not peers
in any dimension.

### Data-quality caveats — read before quoting these numbers

Three of the figures above are contested or were actively wrong in sources:

1. **"$2 billion processed" is false.** Multiple search summaries claim
   Paymatrix processed *$2 billion* before acquisition. The primary source
   (Inc42, June 2021) says **"INR 200 crore till date"** — about **$27M**.
   The circulating figure is inflated roughly **75×**, most likely from
   reading "₹2 billion" as "$2 billion". Verified against the primary report
   on 2026-09-09.
2. **Razorpay merchant count is inconsistent across sources** — 12M+ in 2026
   write-ups, 8M+ in others. Neither is audited. Treat as "8–12M, order of
   magnitude only". Merchant counts are also a soft metric: they usually mean
   *signups*, not *actively transacting*.
3. **Paymatrix figures are frozen at June 2021.** There is no public post-
   acquisition data. Any "current userbase" for Paymatrix is unknowable from
   outside; the 82,000 number is five years stale and describes a company
   that no longer independently exists.

## Commission per payment

### Razorpay — standard published India pricing

Headline: **2% + 18% GST** on the fee (GST applies to the 2%, not to the
transaction amount). **No setup fee, no annual maintenance charge, no refund
fee.** Settlement **T+1**, or instant for a premium.

| Method | Rate |
|---|---|
| Credit + debit cards (Visa, Mastercard, Amex, Diners) | 2% |
| UPI | 2% platform fee |
| RuPay debit | 2% platform fee |
| RuPay credit on UPI | 2% |
| Netbanking (72+ banks) | 2% |
| Wallets | 2% |
| Pay Later (ICICI, HDFC, LazyPay, Simpl) | 2% |
| EMI / cardless EMI | 2% |
| **Corporate / business cards** | **2.15%** |
| **International cards** | **up to 3%** (135 currencies, 180+ countries) |
| International bank transfer (SWIFT/ACH/SEPA) | 1%, zero forex markup |
| **UPI QR** | **0.99%** |
| Bharat QR (cards) | 2.0% |
| **Smart Collect** | **1% or ₹10, whichever is lower** |
| **Subscriptions (cards)** | **0.9% + platform fee** |
| POS | 1.10%–3.00% by card type; UPI/RuPay debit 0% |
| Instant refund | ₹7.99 / ₹11.99 / ₹14.99 by slab |

**Custom pricing** is available above **₹5,00,000/month** in volume — the 2%
is a rack rate, not the real price at scale. Assume anyone at volume is
paying meaningfully less.

**Current promo:** for merchants activated **on/after 1 July 2026**, 0%
platform fee for **90 days or ₹5,00,000 cumulative volume, whichever comes
first**, then standard pricing resumes automatically.

⚠️ **The "UPI is free" trap.** Zero MDR on BHIM-UPI and RuPay debit is a
**statutory requirement** (Section 10A, Payment and Settlement Systems Act
2007, in force since January 2020). Razorpay still charges **2%** on UPI and
calls it a *platform fee*, not MDR — legally distinct, identically expensive.
Do not budget UPI as free because the law says MDR is zero.

### Paymatrix.in

**1.5% + GST convenience fee, charged to the tenant**, for paying rent by
credit card. Single published number; no tiering found. The live pricing page
(`paymatrix.in/home/pricing`) returns **HTTP 403** to automated fetches, so
this rate could not be re-verified against the source today — it comes from
secondary reporting and may be stale, especially post-acquisition.

## Features

### Razorpay

- **Payment Gateway** — 100+ methods, cards, UPI, netbanking, wallets,
  Pay Later, EMI, cardless EMI, international (135 currencies).
- **Magic Checkout** — one-click / conversion-optimised checkout.
- **Subscriptions** — recurring billing and mandates.
- **Smart Collect** — virtual accounts for reconciliation of bank transfers.
- **Payment Links / Pages / QR** — no-code collection.
- **RazorpayX** — business banking: current account, payouts, vendor
  payments, payroll. Priced as **subscriptions**, not per transaction:
  payouts ₹2,476–₹34,688/quarter by tier; payroll ₹2,499/mo (≤20 employees)
  to ₹5,499/mo (≤50), custom above 100.
- **POS** — physical card terminals.
- **Route** — split settlements / marketplace payouts.
- Dashboard, reconciliation, reporting, webhooks, well-regarded SDKs/APIs.

### Paymatrix.in

- **Rent payment by credit card** — the core product; card in, bank
  transfer out to the landlord.
- **Rent on EMI** — convert a rent payment into card EMI.
- **Online rental agreements** — generate and execute digitally.
- **Tenant screening** — landlord-side background checks.
- **Renters insurance.**
- **Virtual POS.**
- **Expanded beyond rent** (from ~2019): tuition fees, maintenance bills,
  vendor payments — all the same pattern, i.e. large recurring
  bank-only expenses paid by card.

## If the real question is "which gateway for `1on1`"

I'll state the assumption since it wasn't specified: this looks like early
diligence for taking session-booking payments in `1on1`. If so:

- **Paymatrix.in is not a candidate.** It is not a gateway, it is
  rent-vertical, and it no longer independently exists. Rule it out.
- **The actual shortlist is Razorpay vs Cashfree vs PayU vs Easebuzz.**
  Cashfree publicly advertises a flat **1.6% MDR** against Razorpay's 2%
  rack rate — a real difference on a marketplace take rate.
- **The feature that decides it for a two-sided marketplace is not the MDR
  — it is split settlements.** `1on1` pays out to mentors, so you need
  Razorpay **Route** or Cashfree's equivalent, plus KYC onboarding for
  payees. Choosing on headline percentage and discovering you cannot legally
  hold and split other people's money is the expensive mistake here.
- **Do not build this yet.** `1on1` has no provisioned database
  (`docs/decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md`)
  and payments need durable, auditable persistence before anything else.
  Payments are also the one area where an in-memory seam is *not* an
  acceptable placeholder.

**No decision is recorded by this note.** If a gateway gets chosen, that
belongs in `docs/decisions/` as its own ADR.

## Sources

- [Razorpay pricing (official)](https://razorpay.com/pricing/)
- [Razorpay 0% platform fee offer, 2026](https://razorpay.com/blog/razorpay-0-percent-platform-fee-offer-90-days-new-merchants-2026)
- [Razorpay: UPI charges — MDR vs platform fees](https://razorpay.com/blog/upi-charges-explained-mdr-vs-platform-fees/)
- [Razorpay statistics 2026 (Coinlaw)](https://coinlaw.io/razorpay-statistics/)
- [Razorpay FY25 revenue +65%, ₹1,209 cr loss (Angel One)](https://www.angelone.in/news/market-updates/razorpay-revenue-soars-65-percent-despite-rs-1209-crore-loss-in-fy25)
- [Razorpay founder story (Tvisha)](https://www.tvisha.com/blog/razorpay-founder)
- [Muthoot Fincorp acquires majority stake in Paymatrix (Inc42)](https://inc42.com/buzz/muthoot-fincorp-acquires-majority-stake-in-fintech-startup-paymatrix/) — primary source for the ₹200 crore / 82,000 figures
- [Muthoot Fincorp acquires 54% stake in Paymatrix (YourStory)](https://yourstory.com/2021/06/muthoot-fincorp-acquires-54pc-stake-paymatrix)
- [Muthoot Fincorp Paymatrix acquisition (Crunchbase)](https://www.crunchbase.com/acquisition/muthoot-fincorp-acquires-paymatrix--ad6ca81f)
- [Paymatrix company profile (Tracxn)](https://tracxn.com/d/companies/paymatrix/__0md5jC9jGzN105Ye38ikmOpxkpBjSXRcvUtb4ThLLuU)
- [IIIT-H Seed Fund invests in Paymatrix (PR Newswire)](https://www.prnewswire.com/in/news-releases/iiit-h-seed-fund-invests-in-rental-management-platform-paymatrix-670645663.html)
- [Paymatrix raises Rs 25 lakh from IIIT-H Seed Fund (Entrackr)](https://entrackr.com/2018/01/paymatrix-raises-seed-fund/)
- [Paymatrix (official site)](https://www.paymatrix.in/)
- [Razorpay alternatives 2026 (Decentro)](https://decentro.tech/blog/razorpay-alternatives/)

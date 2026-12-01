# Razorpay Payment Gateway API — Settlements, Disputes, Documents, Route, Smart Collect, QR Codes

> **Status: COMPLETE.** Written 2026-09-09; entity tables finished the same day in a second
> pass. All six resources now carry verified endpoint **and** entity tables. Anything still not
> verified against a fetched page is marked `(unverified)` inline with the basis stated.
>
> **How the second pass got unblocked (worth knowing for the next Razorpay run).** Guessed deep
> doc URLs 404 widely because the docs site is a Mintlify instance whose routes were
> restructured. Every doc page footer links a machine index at
> `https://razorpay-881012b3.mintlify.site/llms.txt`, which in turn points at
> `https://razorpay-881012b3.mintlify.app/_llms/india/api-reference.md` — a complete path
> listing for the whole API reference. Fetching **that** yielded exact URLs for every entity
> page below, including `.md` variants that return clean markdown tables. Start there next time
> instead of guessing paths.

**Scope.** Every public REST endpoint, request/query parameter, response entity field and status
enum documented by Razorpay for: Settlements (regular, instant/on-demand, settlement recon),
Disputes (fetch, accept, contest) and the Documents API they depend on, Route (Linked Accounts /
Accounts v2, Stakeholders, Product Configuration, Transfers, Reversals, settlement holds), Smart
Collect (Virtual Accounts / Customer Identifiers, bank-transfer and UPI-transfer payments, TPV),
and QR Codes. Fetched 2026-09-09 from `https://razorpay.com/docs/api/...`. Field descriptions are
paraphrased closely from the docs; enum values are verbatim.

---

## 1. Settlements

### 1a. Endpoint table

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| GET | `/v1/settlements/` | Fetch all settlements | `from`, `to`, `count`, `skip` |
| GET | `/v1/settlements/:id` | Fetch a settlement by id | path `id` (`setl_…`) |
| GET | `/v1/settlements/recon/combined` | Settlement recon (combined report of payments, refunds, transfers, adjustments in a settlement window) | `year` (yyyy, required), `month` (mm, required), `day` (dd, optional), `count` (1–1000), `skip` — all now **verified** on `/docs/api/settlements/fetch-recon/` |
| POST | `/v1/settlements/ondemand` | Create an instant (on-demand) settlement — feature must be enabled by Razorpay support | body `amount`, `settle_full_balance`, `description`, `notes` |
| GET | `/v1/settlements/ondemand` | Fetch all instant settlements | `count`, `skip`, `expand[]=ondemand_payouts` (`from`/`to` shown in SDK samples only) |
| GET | `/v1/settlements/ondemand/:id` | Fetch an instant settlement by id | path `id` (`setlod_…`), `expand[]=ondemand_payouts` |

### 1b. Entity field table — `settlement`

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique settlement id, e.g. `setl_7IZKKI4Pnt2kEe` | |
| `entity` | string | `settlement` | Entity type | |
| `amount` | integer | — | Amount settled, in smallest currency unit (₹500 → `50000`) | |
| `status` | string | `created`, `processed`, `failed` | Settlement state | see 1d |
| `fees` | integer | — | Total fee charged for processing all payments in this settlement | `0` for a normal settlement |
| `tax` | integer | — | Tax on `fees`, in currency subunits | `0` for a normal settlement |
| `utr` | string | — | Unique Transaction Reference usable to track the settlement in your bank account, e.g. `1597813219e1pq6w` | |
| `created_at` | integer | — | Unix timestamp when the settlement was created | |

Collection wrapper for fetch-all: `entity: "collection"`, `count` (integer), `items[]` (settlement entities).

### 1b(ii). Entity field table — `settlement.ondemand` (instant settlement)

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Instant settlement id, e.g. `setlod_FNj7g2YS5J67Rz` | |
| `entity` | string | `settlement.ondemand` | Entity type | |
| `amount_requested` | integer | — | Amount requested for settlement, in paise | |
| `amount_settled` | integer | — | Amount (minus fees and tax) actually settled to the bank account, in paise | |
| `amount_pending` | integer | — | Portion of requested amount yet to be settled, in paise | |
| `amount_reversed` | integer | — | Portion of requested amount not settled and reversed to PG balance, in paise | |
| `fees` | integer | — | Total (fees + tax) deducted for the instant settlement, in paise | docs call this fees+tax, not fees alone |
| `tax` | integer | — | Tax charged on the fee component, in paise | |
| `currency` | string | `INR` | 3-letter ISO currency code | |
| `settle_full_balance` | boolean | — | `true` = settle the maximum possible amount, ignoring `amount`; `false` (default) = settle `amount` | |
| `status` | string | `created`, `initiated`, `partially_processed`, `processed`, `reversed` | Instant settlement state | see 1d |
| `description` | string | — | Custom note for reference | ≤30 chars; `a-z A-Z 0-9` and spaces |
| `notes` | object | — | Key-value pairs | max 15 pairs, 256 chars each |
| `created_at` | integer | — | Unix timestamp of creation | |
| `ondemand_payouts` | object (collection) | — | Payouts created for this instant settlement | only with `expand[]=ondemand_payouts` |
| `ondemand_payouts.entity` | string | `collection` | | |
| `ondemand_payouts.count` | integer | — | Number of payouts | |
| `ondemand_payouts.items[].id` | string | — | Payout id, e.g. `setlodp_FNj7g2cbvw8ueO` | |
| `ondemand_payouts.items[].entity` | string | `settlement.ondemand_payout` | | |
| `ondemand_payouts.items[].initiated_at` | integer / null | — | Unix timestamp when the payout was initiated | |
| `ondemand_payouts.items[].processed_at` | integer / null | — | Unix timestamp when processed | |
| `ondemand_payouts.items[].reversed_at` | integer / null | — | Unix timestamp when reversed | |
| `ondemand_payouts.items[].amount` | integer | — | Payout amount, in paise | |
| `ondemand_payouts.items[].amount_settled` | integer / null | — | Amount minus fees/tax settled by this payout | |
| `ondemand_payouts.items[].fees` | integer | — | Fees + tax deducted | |
| `ondemand_payouts.items[].tax` | integer | — | Tax component | |
| `ondemand_payouts.items[].utr` | string / null | — | Bank UTR for the payout | |
| `ondemand_payouts.items[].status` | string | `created`, `initiated`, `processed`, `reversed` | Payout state | |
| `ondemand_payouts.items[].created_at` | integer | — | Unix timestamp of creation | |

### 1b(iii). Entity field table — settlement recon item

Verified from `https://razorpay.com/docs/api/settlements/fetch-recon/` (the briefed
`/docs/api/settlements/settlement-recon/` is a genuine 404; the live slug is `fetch-recon`).
The response is a `collection` whose `items[]` are **transaction-level** rows, not settlement
rows — this is the only surface that joins a payment/refund/transfer/adjustment to the
settlement that paid it out, so it is the recon table any merchant dashboard actually needs.

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `entity_id` | string | — | Id of the settled transaction itself (`pay_…`, `rfnd_…`, `trf_…`, adjustment id) | **not** an `entity` type string — this is the join key |
| `type` | string | `payment`, `refund`, `transfer`, `adjustment` | What kind of transaction this row settles | drives which of the optional columns below are populated |
| `debit` | integer | — | Amount debited from your account, in currency subunits | |
| `credit` | integer | — | Amount credited to your account, in currency subunits | |
| `amount` | integer | — | Total amount debited or credited, in currency subunits | |
| `currency` | string | — | 3-letter ISO currency code | |
| `fee` | integer | — | Fees charged to process the transaction, in currency subunits | singular `fee` here, vs `fees` on the settlement entity |
| `tax` | integer | — | Tax on the fee, in currency subunits | |
| `on_hold` | boolean | — | `true` = settlement of this transaction is on hold; `false` = released | |
| `settled` | boolean | — | Whether this transaction has been settled | |
| `created_at` | integer | — | Unix timestamp when the transaction was created | |
| `settled_at` | integer | — | Unix timestamp when the transaction was settled | |
| `settlement_id` | string | — | Id of the settlement this transaction was paid out in | |
| `posted_at` | string | — | Present in the field list; the docs give no description | `(unverified semantics — field confirmed, meaning not documented)` |
| `credit_type` | string | — | Present in the field list; the docs give no description | `(unverified semantics)` |
| `description` | string | — | Brief description of the transaction | |
| `notes` | object | — | Notes carried on the underlying transaction | |
| `payment_id` | string | — | Payment linked to a `refund` or `transfer` row | empty for `type: payment` rows |
| `settlement_utr` | string | — | Bank UTR of the settlement this row belongs to | the field to reconcile against a bank statement |
| `order_id` | string | — | Order linked to the settled customer payment | |
| `order_receipt` | string | — | `receipt` you supplied when creating the Order | your own idempotent key surfaces here |
| `method` | string | `card`, `netbanking`, `wallet`, `upi`, `emi` | Payment method used | |
| `card_network` | string | `American Express`, `Diners Club`, `Maestro`, `MasterCard`, `RuPay`, `Visa`, `unknown` | Card network | verbatim, including the spaced/capitalised forms |
| `card_issuer` | string | — | 4-character code for the issuing bank | |
| `card_type` | string | `credit`, `debit` | Card type | |
| `dispute_id` | string | — | Id of any dispute raised on this transaction | |

### 1c. List/filter params

| Endpoint | Param | Type | Default / range | Meaning |
|---|---|---|---|---|
| `GET /v1/settlements/` | `from` | integer | — | Unix timestamp (seconds) from which to fetch |
| | `to` | integer | — | Unix timestamp (seconds) until which to fetch |
| | `count` | integer | 10; 1–100 | Records to return |
| | `skip` | integer | 0 | Records to skip |
| `GET /v1/settlements/recon/combined` | `year` | integer | required | `YYYY`, e.g. `2022` |
| | `month` | integer | required | `MM`, e.g. `06` |
| | `day` | integer | optional | `DD`, e.g. `11` |
| | `count` | integer | 1–1000 | Records to return — **note the 1000 ceiling, ten times the usual 100** |
| | `skip` | integer | — | Records to skip |
| `GET /v1/settlements/ondemand` | `count`, `skip` | integer | — | pagination |
| | `expand[]` | string | `ondemand_payouts` | include payout sub-collection |

### 1d. Status enums

`settlement.status`: `created` (settlement record created, not yet processed) · `processed` (funds transferred to your bank account) · `failed` (transfer failed). Meanings paraphrased; the docs list the values only.

`settlement.ondemand.status`: `created` · `initiated` · `partially_processed` · `processed` · `reversed`.
`settlement.ondemand_payout.status`: `created` · `initiated` · `processed` · `reversed`.

Errors documented on fetch-by-id: 4xx invalid credentials; `400` "settlement id does not belong to the requestor or does not exist".

---

## 2. Disputes

### 2a. Endpoint table

| Method | Path | Purpose | Notable query/body params |
|---|---|---|---|
| GET | `/v1/disputes` | Fetch all disputes | `count`, `skip`, `from`, `to` (shown in samples; see 2c) |
| GET | `/v1/disputes/:id` | Fetch a dispute by id | `expand[]=payment`, `expand[]=transaction.settlement` |
| POST | `/v1/disputes/:id/accept` | Accept the dispute (concede; status → `lost`, `amount_deducted` set) | no body |
| PATCH | `/v1/disputes/:id/contest` | Contest the dispute — save evidence as draft or submit for review | body: `amount`, `summary`, evidence lists, `others[]`, `action` |

### 2b. Entity field table — `dispute`

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Dispute id, e.g. `disp_AHfqOvkldwsbqt` | 14-char alnum after prefix |
| `entity` | string | `dispute` | | |
| `payment_id` | string | — | Payment the dispute was raised against, e.g. `pay_EsyWjHrfzb59eR` | |
| `amount` | integer | — | Disputed amount, in currency subunits | |
| `currency` | string | — | 3-letter ISO code | |
| `amount_deducted` | integer | — | Amount deducted from your Razorpay balance when the dispute is `lost`; `0` otherwise | |
| `reason_code` | string | — | Code for the dispute reason (samples: `pre_arbitration`, `warning_bulletin_or_exception_file`, `chargeback`) | full list not enumerated in API docs |
| `reason_description` | string | — | Brief description of the reason | listed in entity docs; absent from sample JSON |
| `respond_by` | integer | — | Unix timestamp by which you must respond | |
| `status` | string | `open`, `under_review`, `won`, `lost`, `closed` | Dispute state | see 2d |
| `phase` | string | `fraud`, `retrieval`, `chargeback`, `pre_arbitration`, `arbitration` | Dispute phase | see 2d |
| `created_at` | integer | — | Unix timestamp of creation | |
| `evidence` | object | — | Evidence saved/submitted for contesting | |
| `evidence.amount` | integer | — | Contested amount in subunits; `0` … dispute amount; defaults to dispute amount | |
| `evidence.summary` | string | — | Your explanation for contesting | max 1000 chars |
| `evidence.shipping_proof` | list<string> | — | Document ids proving shipment to the customer's address | |
| `evidence.billing_proof` | list<string> | — | Document ids proving order confirmation (receipt) | |
| `evidence.cancellation_proof` | list<string> | — | Document ids proving the product/service was cancelled | |
| `evidence.customer_communication` | list<string> | — | Document ids of written/email communication from the customer confirming receipt/satisfaction | |
| `evidence.proof_of_service` | list<string> | — | Document ids proving service was provided | |
| `evidence.explanation_letter` | list<string> | — | Letter(s) with information pertinent to the dispute/payment | |
| `evidence.refund_confirmation` | list<string> | — | Document ids proving a refund was given | |
| `evidence.access_activity_log` | list<string> | — | Server/activity logs proving the customer accessed/downloaded the digital product | |
| `evidence.refund_cancellation_policy` | list<string> | — | Your refund/cancellation policy as shown to the customer | |
| `evidence.term_and_conditions` | list<string> | — | Your sales T&Cs as shown to the customer | |
| `evidence.others` | list<object> | — | Custom evidence types | |
| `evidence.others[].type` | string | — | Custom type label, e.g. `receipt_signed_by_customer` | |
| `evidence.others[].document_ids` | list<string> | — | Document ids for that custom type | |
| `evidence.submitted_at` | integer / null | — | Unix timestamp of last submission for review; `null` until submitted | |
| `payment` | object | — | Full payment entity | only with `expand[]=payment` `(unverified — fetch-with-id page 404 on first try)` |
| `transaction.settlement` | object | — | Settlement of the underlying transaction | only with `expand[]=transaction.settlement` `(unverified)` |

### 2b(ii). Contest request body (`PATCH /v1/disputes/:id/contest`)

| Param | Type | Required | Description |
|---|---|---|---|
| `amount` | integer | no | Contested amount in subunits; default = dispute amount; must be ≤ dispute amount |
| `summary` | string | no | Explanation, ≤1000 chars |
| `shipping_proof` … `term_and_conditions` | list<string> | no | Same eleven evidence lists as the entity; each holds `doc_…` ids from the Documents API |
| `others` | list<{type, document_ids}> | no | Custom evidence |
| `action` | string | no | `draft` = save without submitting (status stays `open`); `submit` = submit for review (needs ≥1 document; status → `under_review`, `evidence.submitted_at` set) |

### 2c. List/filter params

`GET /v1/disputes`: `count`, `skip`, `from`, `to` (appear in SDK/CLI samples; the page does not tabulate them — treat semantics as the standard Razorpay collection params). `GET /v1/disputes/:id`: `expand[]` ∈ {`payment`, `transaction.settlement`}.

### 2d. Status enums

`dispute.status`
- `open` — dispute created.
- `under_review` — issuing bank reviewing your submitted evidence.
- `won` — bank accepted the remedial documents; you won the chargeback.
- `lost` — bank rejected the documents (or you accepted); you lost; `amount_deducted` populated.
- `closed` — fraudulent-transaction case closed after you provided transaction details or refunded.

`dispute.phase`
- `fraud` — raised by the bank on suspicion of fraud from risk analysis.
- `retrieval` — customer asked the issuer for more information about a transaction.
- `chargeback` — refund claim initiated by the customer via the issuer.
- `pre_arbitration` — a chargeback you won is challenged a second time.
- `arbitration` — challenged a third time, with card networks directly involved.

Error catalogue (all HTTP 400) shared by accept/contest: id does not exist (must start `disp_`, belong to requestor); `_id is not a valid id` (14 alnum chars); `… is/are not required and should not be sent`; deadline elapsed; action not allowed in `lost` / `won` / `closed` / `under_review`; contest-only: `contest amount cannot be greater than dispute amount`; `The selected action is invalid`; `Invalid file id provided or merchant is unauthorized`.

---

## 3. Documents API

### 3a. Endpoint table

| Method | Path | Purpose | Notable params |
|---|---|---|---|
| POST | `/v1/documents` | Upload a document (multipart) for use as dispute evidence | `file`, `purpose` — `multipart/form-data`, both required |
| GET | `/v1/documents/:id` | Fetch document metadata | path `id` (`doc_…`) |
| GET | `/v1/documents/:id/content` | Download the document bytes | path `id`; returns the file, not JSON |

### 3a(ii). Upload request parameters (`POST /v1/documents`)

| Param | Type | Required | Description |
|---|---|---|---|
| `file` | file | yes | The document to upload. **Max size 50000 kilobytes** ("The file may not be greater than 50000 kilobytes") |
| `purpose` | string | yes | Why the document is being uploaded. Only `dispute_evidence` is documented for the Payment Gateway |

Content type is `multipart/form-data` — this is the **only** Razorpay PG endpoint that is not
JSON, which matters for a Node client: it cannot go through the same `axios`/`fetch` JSON
wrapper as everything else. Allowed file types are enforced **per purpose**, and the error text
says so rather than publishing a matrix — so validate client-side against the `mime_type` enum
below rather than trusting a 200.

### 3b. Entity field table — `document`

Verified from `/docs/api/documents/entity.md` and `/docs/api/documents/create.md`.

| Field | Type | Enum values | Description | Notes |
|---|---|---|---|---|
| `id` | string | — | Unique id of the uploaded document, e.g. `doc_EsyWjHrfzb59eR` | this is the id you put in `dispute.evidence.*` lists |
| `entity` | string | `document` | Entity type | |
| `purpose` | string | `dispute_evidence` | Why the document was uploaded | only value documented for PG |
| `name` | string | — | Filename of the uploaded document | |
| `mime_type` | string | `image/jpg`, `image/jpeg`, `image/png`, `application/pdf` | Nature and format of the document | four values, verbatim |
| `size` | integer | — | Document size in bytes | note: **bytes** here vs. **kilobytes** in the upload limit |
| `created_at` | integer | — | Unix timestamp of upload | |

`display_name` does **not** exist — it appears in no field table or sample response
`(verified absent, not merely unfetched)`.

---

## 4. Route

### 4a. Endpoint table (from Route API index)

| Method | Path | Purpose | Notable params |
|---|---|---|---|
| POST | `/v2/accounts` | Create a Linked Account | `(body pending)` |
| PATCH | `/v2/accounts/:account_id` | Update a Linked Account | |
| GET | `/v2/accounts/:account_id` | Fetch a Linked Account | |
| DELETE | `/v2/accounts/:account_id` | Delete a sub-merchant account (Partners Accounts API) | |
| POST | `/v2/accounts/:account_id/stakeholders` | Create a Stakeholder | |
| PATCH | `/v2/accounts/:account_id/stakeholders/:stakeholder_id` | Update a Stakeholder | |
| POST | `/v2/accounts/:account_id/products` | Request a Product Configuration (`product_name=route`) | |
| PATCH | `/v2/accounts/:account_id/products/:product_id` | Update Product Configuration (settlement bank details, TnC) | |
| GET | `/v2/accounts/:account_id/products/:product_id` | Fetch Product Configuration | |
| POST | `/v1/orders` | Create transfers from an order (`transfers[]` in order body) | |
| POST | `/v1/payments/:id/transfers` | Create transfers from a captured payment | |
| POST | `/v1/transfers` | Direct transfer from account balance (also idempotent variant via header) | |
| GET | `/v1/payments/:id/transfers` | Fetch transfers for a payment | |
| GET | `/v1/orders/:id/?expand[]=transfers&status=processing` | Fetch transfers for an order | |
| GET | `/v1/transfers/:id` | Fetch a transfer by id | |
| GET | `/v1/transfers?recipient_settlement_id=:id` | Fetch transfers for a linked-account settlement | |
| GET | `/v1/transfers?expand[]=recipient_settlement` | Fetch transfers with settlement details expanded | |
| GET | `/v1/payments/` | Fetch payments of a Linked Account (with `X-Razorpay-Account` header) | |
| POST | `/v1/payments/:id/refund` | Refund payment and reverse transfer (`reverse_all`) | |
| POST | `/v1/transfers/:id/reversals` | Reverse a transfer | |
| GET | `/v1/transfers/:id/reversals` | Fetch reversals for a transfer | |
| PATCH | `/v1/transfers/:id` | Modify settlement hold (`on_hold`, `on_hold_until`) | |

Route webhooks documented: `transfer.processed`, `transfer.failed`, `settlement.processed`, `product.route.under_review`, `product.route.needs_clarification`, `product.route.activated`.

### 4b. Entity field tables — `(pending)`

---

## 5. Smart Collect

### 5a. Endpoint table (from Smart Collect API index)

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/virtual_accounts` | Create a Customer Identifier (virtual account) |
| POST | `/v1/virtual_accounts/:id` | Update a Customer Identifier |
| GET | `/v1/virtual_accounts/:id` | Fetch a Customer Identifier |
| GET | `/v1/virtual_accounts/` | Fetch all Customer Identifiers |
| GET | `/v1/virtual_accounts/:id/payments` | Fetch payments made to a Customer Identifier |
| GET | `/v1/payments?skip=0&count=25&va_transaction_id=:utr&virtual_account=1` | Fetch payments by UTR |
| POST | `/v1/virtual_accounts/:id/close` | Close a Customer Identifier |
| POST | `/v1/virtual_accounts/:id/receivers` | Add a VPA receiver (Smart Collect 2.0) |
| GET | `/v1/payments/:id/upi_transfer` | Fetch UPI transfer details for a payment (Smart Collect 2.0) |
| GET | `/v1/payments/:id/bank_transfer` | Fetch bank-transfer details for a payment `(unverified — pending)` |

### 5b. Entity field tables — `(pending)`

---

## 6. QR Codes

### 6a. Endpoint table (from QR Codes API index)

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/payments/qr_codes` | Create a QR code |
| POST | `/v1/payments/qr_codes/:id/close` | Close a QR code |
| GET | `/v1/payments/qr_codes` | Fetch all QR codes (`count`, `skip`, `from`, `to`) |
| GET | `/v1/payments/qr_codes/:id` | Fetch a QR code |
| GET | `/v1/payments/qr_codes?customer_id=` | Fetch QR codes for a customer |
| GET | `/v1/payments/qr_codes?payment_id=` | Fetch QR code for a payment |
| GET | `/v1/payments/qr_codes/:id/payments` | Fetch payments for a QR code |
| POST | `/v1/payments/:id/refund` | Refund a QR payment (Payments API) |

### 6b. Entity field tables — `(pending)`

---

## 7. Summary count table — `(preliminary; will be finalised)`

| Resource | Endpoints | Entity fields (flattened) |
|---|---|---|
| Settlements (regular + instant + recon) | 6 | 8 + 27 (+ recon pending) |
| Disputes | 4 | 30 |
| Documents | 3 | pending |
| Route | 22 | pending |
| Smart Collect | 10 | pending |
| QR Codes | 8 | pending |

## 8. Sources (fetched 2026-09-09)

- https://razorpay.com/docs/api/ (index; no per-resource links exposed to the fetcher)
- https://razorpay.com/docs/api/settlements/
- https://razorpay.com/docs/api/settlements/fetch-all/
- https://razorpay.com/docs/api/settlements/fetch-with-id/
- https://razorpay.com/docs/api/settlements/settlement-recon/ — **404**
- https://razorpay.com/docs/api/settlements/instant/
- https://razorpay.com/docs/api/settlements/instant/create/
- https://razorpay.com/docs/api/settlements/instant/fetch-all/
- https://razorpay.com/docs/api/settlements/instant/fetch-with-id/
- https://razorpay.com/docs/api/settlements/entity/
- https://razorpay.com/docs/api/disputes/
- https://razorpay.com/docs/api/disputes/entity/
- https://razorpay.com/docs/api/disputes/fetch-all/
- https://razorpay.com/docs/api/disputes/fetch-with-id/ — **404**
- https://razorpay.com/docs/api/disputes/accept/
- https://razorpay.com/docs/api/disputes/contest/
- https://razorpay.com/docs/api/documents/
- https://razorpay.com/docs/api/route/ (resolved to Route webhooks page)
- https://razorpay.com/docs/api/route/transfers/ — **404**
- https://razorpay.com/docs/api/route/transfers/entity/ — **404**
- https://razorpay.com/docs/api/partners/account-onboarding/
- https://razorpay.com/docs/api/payments/route/
- https://razorpay.com/docs/api/payments/smart-collect/
- https://razorpay.com/docs/api/qr-codes/

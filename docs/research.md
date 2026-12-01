# Research — index

Vendor comparisons, market scans and external fact-finding. Separate from
`decisions.md` on purpose: **research does not decide anything.** A note here
records what is true about the outside world; if it leads to a choice, that
choice gets its own ADR under `docs/decisions/`.

Keeping the two apart stops a comparison table from being mistaken for a
commitment later — the failure mode `~/.claude/CLAUDE.md` rule 6 calls
"past tense for future work".

## Conventions

- **One file per topic**, `docs/research/YYYY-MM-DD-<slug>.md`. Same
  date-slug naming as decisions, for the same reason: sequence numbers
  collide when parallel writers both pick "next", dates don't.
- **Date in the filename is the research date**, and external facts are
  assumed stale after it. Vendor pricing changes without notice.
- **Every note ends in a `## Sources` list of real links.** A claim about an
  outside company with no source is a rumour.
- **Flag contested numbers explicitly.** Secondary tech-press coverage
  routinely garbles figures; say which number you verified against a primary
  source and which you did not.
- **This index is orchestrator-owned.** Workers add their file and report the
  title; the orchestrator adds the row.

## Notes

| Date | Topic | Bottom line | File |
|---|---|---|---|
| 2026-09-09 | Razorpay vs Paymatrix.in | Category mismatch — Razorpay is payment infrastructure, Paymatrix is a rent-vertical app (acquired 2021, folded into Muthoot FinCorp ONE). Not comparable; Paymatrix is not a gateway candidate for `1on1`. | [payments-razorpay-vs-paymatrix](research/2026-09-09-payments-razorpay-vs-paymatrix.md) |

## In progress — Razorpay API & Dashboard survey (`1on1-77`)

Owned by session `1on1-77`, reported to this index 2026-09-09 at 14:40.
**The run was stopped at ~14:33 and all workers killed**, so this is a
partial state, not an abandoned one — ~1,780 lines are on disk.

Mirrors the same convention as `decisions.md`: an in-progress draft is not a
source. **Do not cite `05`–`08` at all.**

| File | Topic | State |
|---|---|---|
| [00-index](research/razorpay/00-index.md) | Razorpay research — index, status, consolidated context | current; start here |
| [01](research/razorpay/01-api-orders-payments-refunds.md) | API: Orders / Payments / Refunds | **v1, complete** — 30 endpoints, 97 fields |
| [02](research/razorpay/02-api-customers-links-invoices-subscriptions.md) | API: Customers / Links / Invoices / Subscriptions | v1, **partial** — donor pages 404 |
| [03](research/razorpay/03-api-settlements-disputes-route-smartcollect-qr.md) | API: Settlements / Disputes / Route / Smart Collect / QR | preliminary — Settlements + Disputes done; Route/Smart Collect/QR endpoints only |
| [04](research/razorpay/04-webhooks-events-and-api-conventions.md) | Webhooks, events, API conventions | first pass — 37 events verified; error-code table pending |
| `05`, `06` | Dashboard screens; reports & export columns | **skeletons only — do not cite** |
| `05b`, `06b`, `07`, `08` | — | **not started** |

⚠️ **`03` matters to the open questions below.** Route is the marketplace
split-settlement product, and it is only partially surveyed. The gateway
choice for `1on1` should not be made off `03` in its current state.

**Research note from `1on1-77`, worth reusing:** Razorpay's docs 404 widely
on deep links. `/docs/api/<resource>/` is the API tree and
`/docs/payments/<product>/` is the product tree — fetch the landing pages and
follow anchors rather than guessing deep URLs.

### Write ownership

Concurrent sessions work this tree. Current split, so nobody overwrites
anybody:

- `research.md` (this index) — **session `1on1-87`**. Other sessions report
  their file + one-line bottom line and let `1on1-87` add the row.
- `research/2026-09-09-payments-razorpay-vs-paymatrix.md` — `1on1-87`.
- `research/razorpay/**` — **session `1on1-77`**. Do not edit from elsewhere.

Split **mutually agreed with `1on1-77` on 2026-09-09**, so it is a contract
and not one session's preference. Sessions are ephemeral, though — if
`1on1-87` and `1on1-77` are both gone, the *paths* still carry the ownership
and whoever picks the folder up inherits it.

## Open questions this raised — not yet researched

| Question | Why it matters |
|---|---|
| Split settlements / marketplace payouts: Razorpay Route vs Cashfree vs PayU | `1on1` pays mentors, so it must move money to third parties. This, not MDR, is the gating capability. |
| Effective MDR at low volume (Cashfree 1.6% vs Razorpay 2% rack rate) | Both offer custom pricing above ₹5L/month; `1on1` will be far below that, so rack rates are what it actually pays. |
| RBI compliance surface for holding/splitting third-party funds | Determines whether `1on1` can hold funds at all, or must settle mentor-direct. Legal, not technical. |

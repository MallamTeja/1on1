# TLS between Vercel and the Lightsail origin

- **Date:** 2026-09-09
- **Status:** **accepted 2026-12-01: option 1 (domain + Caddy + Let's Encrypt,
  then close :5000).** Registrar TBD: Teja chose Route 53, against this ADR's
  advice to use Cloudflare Registrar/Porkbun (+$0.50/mo hosted zone; noted in the
  runbook). Execution: [runbook 17](../deployment/17-tls-caddy-runbook.md), which
  is prepared and waiting on the domain purchase. *(Originally: "proposed — needs
  Teja's decision. Nothing has been changed.")*
- **Scope:** `1on1` (the Node keeper repo). Not `1on1_sb`.
- **Supersedes nothing.** Extends
  [`2026-09-08-hosting-settled-lightsail-vps-and-vercel.md`](2026-09-08-hosting-settled-lightsail-vps-and-vercel.md),
  whose ₹800/mo budget rationale this decision has to live inside.

## Context — what is actually happening today

`frontend/vercel.json:5` rewrites `/api/:match*` to
`http://3.111.117.195:5000/api/:match*`. That `http://` is the whole problem.

The browser's leg is properly encrypted and then some — `open1on1.vercel.app`
returns `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`.
But Vercel's edge then re-fetches from the Lightsail box **in cleartext over the
public internet**. Verified 2026-09-09:

| Leg | Transport | Evidence |
|---|---|---|
| browser → Vercel edge | TLS 1.3 + HSTS preload | `curl -D -` on `https://open1on1.vercel.app/api/health` |
| Vercel edge → Lightsail | **plain HTTP :5000** | `frontend/vercel.json:5`; `X-Powered-By: Express` + identical `ETag` on both the proxied and direct-origin responses prove the same process answers both |
| origin → anything | no TLS available | `curl https://3.111.117.195/` and `http://3.111.117.195/` both return nothing; only `:5000` answers |

Everything that crosses that second leg is in the clear, and the auth design
guarantees the worst possible payloads cross it:

- `POST /api/auth/login` and `/register` carry **plaintext email + password**.
- `Set-Cookie: refresh_token=…; Max-Age=2592000` carries a **30-day credential**.
- Every authenticated call carries the **bearer access token**.

**The HSTS header makes this worse, not better** — it advertises end-to-end
encryption that does not exist past Vercel's edge. Anyone reading the padlock,
including us, would conclude the traffic is safe.

Two things this ADR is *not* about, because conflating them is the easy mistake:

1. **This is not a broken-feature problem.** Auth works end to end in
   production — register 201, duplicate 409, bad password 401, refresh rotates,
   and replaying a consumed refresh cookie correctly returns 401. The invariants
   hold. This is a **confidentiality** defect on a working system.
2. **The missing cookie `Secure` flag is a separate bug with a separate fix.**
   See [the hardening plan](../deployment/16-production-hardening-plan.md) item 3.
   Setting `Secure` governs *browser* behaviour and cannot reach the Vercel→origin
   hop; adding TLS here does not set `Secure`. **Both are needed. Neither
   substitutes for the other.** Do not let one being done imply the other is.

## Decision drivers

- **Budget ceiling ₹800/mo.** Current spend is the $5.00/mo box. AWS credits
  ($116.51, expiring 2027-02-27) can mask a recurring charge until they run out
  and then present it as a cliff — the exact trap that killed the RDS plan.
- **0.5 GB RAM.** `nano_3_1` has 512 MB and is about to host Postgres *and* Node.
  Any option that adds a resident daemon has to justify its footprint.
- **AWS-only preference.** Cloudflare and Tailscale are third parties; not
  forbidden the way GCP is, but they need an explicit ruling.
- **No monitoring, no alerting, no structured logging on the box.** This is the
  decisive constraint below, and it is easy to overlook: an option whose failure
  mode is a *silent* outage is much worse here than in a project with paging.

## Options considered

Marginal cost is on top of the existing $5/mo. INR at ₹90/$ — see open question 4.

| # | Option | Marginal ₹/mo | Domain? | Verdict |
|---|---|---|---|---|
| 1 | **Caddy + Let's Encrypt on a domain** | ~₹81 | yes | **Recommended** |
| 2 | nginx + certbot on a domain | ~₹81 | yes | Viable; more to maintain |
| 3 | Lightsail Load Balancer | ~₹1,620 | no | **Rejected — 2× the ceiling** |
| 4 | Cloudflare Free in front | ~₹81 | yes, on CF nameservers | Layers *on top of* #1, not instead |
| 4b | Cloudflare Tunnel | ~₹81 | yes, on CF NS | Most secure; extra daemon |
| 4c | Tailscale Funnel | ₹0 | no (`*.ts.net`) | Free bridge, not a product URL |
| 5 | Self-signed cert on the origin | ₹0 | no | **Impossible — see below** |
| 6 | Shared-secret header, no TLS | ₹0 | no | **Not encryption.** Complement only |
| 7 | Move the API to Vercel Functions | ₹0 | no | Rejected — breaks co-located Postgres |
| 8 | Let's Encrypt **IP certificate** | ₹0 | **no** | Fallback if a domain is refused |

### Why #5 is not merely weaker but non-functional

Vercel's proxy performs standard certificate validation on external rewrite
destinations in production, and there is no setting to disable it (custom SSL is
an Enterprise feature). A self-signed cert fails the handshake, so **every**
`/api/*` request would error. It is not a cheap option; it is not an option.

### Why #6 is not a substitute

`rewrites` entries accept only `source`, `destination`, `has` and `missing` —
**there is no request-header injection field**, so the obvious form of this idea
cannot be expressed in `vercel.json` at all. The lower-level top-level `routes`
property does support request-header transforms with env expansion, so it is
*possible*, but over plain HTTP the shared secret itself rides in cleartext on
every request and the first passive observer harvests it. It is genuine
defence-in-depth **after** TLS exists — it closes the direct-to-IP path that
option 1 leaves open — and worth nothing before.

### Why #8 is real but fragile — the finding that reframes this decision

The premise "a publicly trusted certificate requires a domain name" **is no
longer true**. Let's Encrypt issues certificates for bare IP addresses (GA
2026-01-15; Certbot ≥5.3 `--ip-address`; supported in current Caddy). So a
₹0 path to valid TLS exists.

The sting: **IP certificates are restricted to the `shortlived` ACME profile —
160 hours, about 6.7 days**, meaning a renewal roughly every 3 days to keep a
safe margin. On this box a renewal failure is a **hard, silent outage**: Vercel
refuses the handshake and every API call fails, with nothing to alert anyone.

There is also a subtle protocol trap. RFC 6066 forbids IP literals in SNI, so
Vercel connects to `https://3.111.117.195:5000` sending **no SNI at all**; the
origin must serve the IP certificate as its *default*, which Caddy's
hostname-driven site matching does not do without explicit configuration. And
whether Vercel's proxy validates an IP-SAN certificate correctly is **unverified**.

> Two claims in this section come from a research pass, not from something I
> ran: the LE IP-certificate GA and the 160-hour profile limit. Verify both
> against letsencrypt.org before building on them.

## Recommendation

**Option 1 — buy a domain, put Caddy in front, close port 5000.**

The reasoning, so it can be argued with rather than just accepted:

- The real trade-off is not "domain vs. no domain." It is **₹81/mo for 90-day
  certificates with a wide renewal margin, versus ₹0 for certificates that must
  renew every ~3 days on a box with no alerting, where a missed renewal takes
  the whole API down silently.** For ₹81/mo I would not build the availability
  of the entire API on a 3-day loop.
- Caddy over nginx specifically **because** there is no monitoring. Caddy renews
  natively as part of its own runtime; certbot renews *if* a systemd timer is
  healthy, and "if a timer is healthy" is not a thing anyone here would notice
  going wrong. nginx's ~20 MB RAM saving is 4% of the box and does not outweigh
  that. Choose nginx only if you already know nginx well.
- A domain is worth buying on its own merits regardless of TLS: it is the input
  to `CORS_ALLOWED_ORIGINS`, `FRONTEND_URL`, the Google OAuth authorised
  redirect URI, and eventually the product URL that replaces
  `open1on1.vercel.app`.
- **Buy at Cloudflare Registrar or Porkbun (~$10.50/yr, sold at cost, renewal ≈
  registration). Skip Route 53** — its `.com` is dearer *and* a hosted zone adds
  $0.50/mo (~₹45) that every other registrar gives away. Avoid the `.xyz`-at-$1
  promo: renewal jumps to ~$12–15/yr.
- Defer Cloudflare (#4/#4b). Its free tier still requires the origin to hold a
  valid certificate under Full (Strict), so it does not remove option 1's work —
  and its **Flexible** mode is a trap that leaves the origin hop cleartext while
  showing a green padlock, i.e. it would appear to fix exactly this bug without
  fixing it.

If Teja declines the domain, fall back to **#8** — but test it on a Vercel
preview deployment before production, because of the SNI issue above.

## Consequences

**If accepted:** one ~₹81/mo standing cost, comfortably inside ₹800. Credentials
stop crossing the internet in the clear. Port 5000 closes, which removes the
direct-to-origin path entirely. `Caddy` becomes a component to keep patched, and
`app.set('trust proxy', 1)` becomes necessary in `server.js` — without it `req.ip`
is `127.0.0.1` for every request, which is harmless today but silently defeats
any IP-based rate limiting added later.

**If rejected / deferred:** passwords and 30-day refresh cookies keep crossing
the public internet in cleartext for as long as the product has users. The
exposure grows strictly worse with adoption, and it is not detectable after the
fact — a passive interception leaves no trace in any log we keep.

## Open questions — only Teja can answer these

1. **Will you spend ~₹81/mo (~$10.50/yr) on a domain?** This is the gate: yes →
   option 1; no → option 8.
2. **Do you already own a domain?** If so, options 1/2/4 cost **₹0 marginal**
   and this stops being a spending decision.
3. **Is Cloudflare acceptable** as a third party outside "AWS only"? Its free
   tier requires delegating authoritative DNS for the whole domain, including
   the Vercel frontend records.
4. **Which INR/USD rate should the budget use?** The hosting ADR uses ₹94/$ in
   one line and ₹84/$ in another. The ₹800 ceiling means different things under
   each; this document assumed ₹90.
5. **Confirm closing port 5000** once TLS is up. It should close — leaving it
   open keeps the cleartext path alive next to the encrypted one, which is the
   step people forget.

## Related

- [`../deployment/16-production-hardening-plan.md`](../deployment/16-production-hardening-plan.md)
  — the full findings this ADR was extracted from, including two defects that
  outrank it in severity.
- [`2026-09-08-hosting-settled-lightsail-vps-and-vercel.md`](2026-09-08-hosting-settled-lightsail-vps-and-vercel.md)
  — the ₹800 budget and the co-located-Postgres decision.

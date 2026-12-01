# 17 — TLS for the API: domain + Caddy on the Lightsail box (runbook)

- **Status:** prepared, **not run**. Nothing on prod has changed. Run it once Teja's domain exists.
- **Decision:** [ADR 2026-09-09](../decisions/2026-09-09-tls-between-vercel-and-lightsail.md), option 1 (domain + Caddy + Let's Encrypt, then close :5000).
- **Files:** [`scripts/setup-caddy.sh`](../../scripts/setup-caddy.sh), [`infra/Caddyfile`](../../infra/Caddyfile). The orch applies the two diffs in §6 and §7.
- **Scope:** `1on1` repo, prod box `oneonone-node-prod` (ap-south-1, static IP `3.111.117.195`).

> **One placeholder.** Every command below uses `$DOMAIN` (the API hostname, e.g. `api.example.com`) and `$APEX`, which is derived from it. Set both once per shell:
>
> ```bash
> export DOMAIN=api.example.com     # <- the ONLY value to fill in
> export APEX="${DOMAIN#api.}"      # example.com: the Route 53 hosted zone
> ```
>
> **[laptop]** marks a command run from the laptop (Git Bash, AWS CLI logged in). **[box]** marks a command run over `ssh -i <key.pem> ubuntu@3.111.117.195` in an **interactive** session.

**Audit note (cost).** The ADR recommended Cloudflare Registrar or Porkbun and said to skip Route 53. Teja has since chosen Route 53. That costs about $3-5/yr more on `.com` plus a **$0.50/mo hosted zone** (~₹45/mo). It is still well inside the ₹800 ceiling. The decision stands; this only records the delta.

---

## 0. The shape of the change, and why the steps are in this order

```
today:   browser ─TLS─> Vercel ─HTTP :5000 (cleartext)─> Express (0.0.0.0:5000)
after:   browser ─TLS─> Vercel ─TLS :443─> Caddy ─> Express (127.0.0.1:5000)
         browser ─wss :443 (sockets only)──────────^
```

**The ordering rule: add the new path, move traffic to it, prove it, and only then remove the old path.** At every step, both the previous and the next state serve traffic. The only interruption is one `pm2 restart` (about 1-2 s of 502s) in step 6.

| Step | Changes | User-visible risk |
|---|---|---|
| 1 DNS | adds a record | none (nothing uses it yet) |
| 2 Lightsail/ufw check | read-only | none |
| 3 Caddy | adds :443 next to :5000 | none (no traffic routed to it yet) |
| 4 Express diff, deployed **inert** | code only; `HOST` unset | none (same bind as today) |
| 5 Vercel repoint + `VITE_REALTIME_URL` | traffic moves to TLS | reversible in one redeploy |
| 6 bind 127.0.0.1 | :5000 unreachable from outside | ~1-2 s restart blip |
| 7 close :5000 in ufw + Lightsail | firewall cleanup | none (already unreachable) |
| 8 raise HSTS (after 1 week) | header only | none |

---

## 1. DNS: the A record [laptop]

Let's Encrypt's prerequisites:
- `$DOMAIN` resolves **publicly** to `3.111.117.195`.
- Ports **80 and 443** are reachable from the internet.
- Nothing but Caddy listens on them.

The setup script checks all three and refuses to start an ACME attempt that would fail. A failed attempt counts against Let's Encrypt's failed-validation limit (5 per hour per hostname).

```bash
# The hosted zone Route 53 created at registration. Filter on the exact name:
# list-hosted-zones-by-name returns the zones sorted FROM that name onward, so
# its first hit can be a different zone if this one is missing.
HZ_ID=$(aws route53 list-hosted-zones-by-name --dns-name "$APEX." \
  --query "HostedZones[?Name=='$APEX.'].Id | [0]" --output text)
echo "$HZ_ID"    # expect /hostedzone/Z...; "None" means the zone doesn't exist: stop

# UPSERT = create-or-replace, so re-running is safe. TTL 300: short enough to
# move the box later without a long wait, long enough not to matter for cost.
CHANGE_ID=$(aws route53 change-resource-record-sets --hosted-zone-id "$HZ_ID" \
  --change-batch "{\"Comment\":\"1on1 API on Lightsail\",\"Changes\":[{\"Action\":\"UPSERT\",\"ResourceRecordSet\":{\"Name\":\"$DOMAIN.\",\"Type\":\"A\",\"TTL\":300,\"ResourceRecords\":[{\"Value\":\"3.111.117.195\"}]}}]}" \
  --query ChangeInfo.Id --output text)

# Blocks until Route 53 reports INSYNC on all of its name servers.
aws route53 wait resource-record-sets-changed --id "$CHANGE_ID"
```

**Optional hardening:** a CAA record that only lets Let's Encrypt issue for this name.

```bash
aws route53 change-resource-record-sets --hosted-zone-id "$HZ_ID" \
  --change-batch "{\"Changes\":[{\"Action\":\"UPSERT\",\"ResourceRecordSet\":{\"Name\":\"$DOMAIN.\",\"Type\":\"CAA\",\"TTL\":3600,\"ResourceRecords\":[{\"Value\":\"0 issue \\\"letsencrypt.org\\\"\"}]}}]}"
```

**Check propagation.** Both answers must be `3.111.117.195`. The first query asks an authoritative name server, the second a public resolver.

```bash
dig +short A "$DOMAIN" @"$(dig +short NS "$APEX" | head -1)"
dig +short A "$DOMAIN" @8.8.8.8
```

If you just bought the domain, also confirm the registrar delegation took: `dig +short NS "$APEX"` must list the `awsdns` servers of `$HZ_ID`.

## 2. Confirm 80/443 are open [laptop]

```bash
# Expect 22, 80, 443 and 5000 all "open" (5000 closes in step 7).
aws lightsail get-instance-port-states --instance-name oneonone-node-prod --region ap-south-1 \
  --query "portStates[].[fromPort,toPort,protocol,state]" --output table
```

**[box]** `sudo ufw status` must list `80/tcp ALLOW` and `443/tcp ALLOW` (`setup-lightsail-server.sh` added both).

## 3. Install Caddy and issue the certificate [box]

This needs the repo checkout on the box to include `infra/Caddyfile` and `scripts/setup-caddy.sh`, so the orch's commit must be pushed first.

```bash
cd /home/ubuntu/1on1 && git pull --ff-only
bash scripts/setup-caddy.sh "$DOMAIN"     # run as a FILE; never pipe it over ssh
```

The script is idempotent:
- It refuses without a domain, or if DNS doesn't point here yet.
- It checks `127.0.0.1:5000/api/health`.
- It installs Caddy from the signed Cloudsmith repo.
- It runs `caddy validate` before installing the config.
- It enables the service, then polls `https://$DOMAIN/api/health` for up to 2 minutes while the certificate is issued.

It ends by printing the certificate issuer and expiry, plus the HSTS header. On failure it prints the last 40 lines of `journalctl -u caddy`; the ACME reason is almost always there.

**RAM check** (the box has 512 MB):
```bash
free -m
systemctl status caddy --no-pager | grep -i memory
```
Expect Caddy at about 20-40 MB.

**At this point nothing user-facing has changed.** Vercel still calls `http://3.111.117.195:5000`.

## 4. Express changes, deployed inert (the orch applies; I did not edit `server.js`)

**What `server.js`/`config/env.js` already do correctly:**
- **Cookies:**
  - `secure` defaults to `true` in production (`isProduction`), overridable by `COOKIE_SECURE`.
  - `sameSite` comes from `COOKIE_SAMESITE` (default `lax`).
  - There is no `Domain` attribute, so the cookie is host-only.
  - **No change is needed under the recommended option in §5**, because the refresh cookie stays first-party on `open1on1.vercel.app`.
  - Confirm on the box: `grep -E '^COOKIE_(SECURE|SAMESITE)=' /home/ubuntu/1on1/.env`. It should print nothing (defaults apply) or `COOKIE_SECURE=true`. If it says `false`, delete that line.
- **CORS:**
  - `CORS_ALLOWED_ORIGINS=https://open1on1.vercel.app` is already in prod `.env`.
  - REST and Socket.IO both use it (`attachRealtime(httpServer, { corsOrigins })`).
  - The browser page origin doesn't change in §5, so **no CORS change is needed.**

**What's missing, as two small changes:**

1. **`trust proxy`.**
   - Without it, `req.ip` is `127.0.0.1` for every request once Caddy is in front, which would silently defeat any IP rate limiting added later.
   - Use `'loopback'`, not `true`: it trusts exactly one hop, Caddy on loopback.
   - `true` would let any client spoof `X-Forwarded-For`.
   - Caddy (with no `trusted_proxies`) overwrites the client-supplied `X-Forwarded-For` with the real peer address, so the value Express reads is honest.
   - **Limit:** for REST via the Vercel rewrite, that peer is Vercel's edge, so `req.ip` = a Vercel IP. Getting the true client IP means trusting Vercel's ranges in Caddy, which is out of scope.
2. **A configurable bind address** (`HOST`).
   - Unset means today's behaviour (all interfaces), so local dev and this deploy don't change.
   - Step 6 sets `HOST=127.0.0.1` on the box.

```diff
--- a/backend/src/config/env.js
+++ b/backend/src/config/env.js
@@ export const config = Object.freeze({
   nodeEnv: NODE_ENV,
   isProduction,
   port: integer('PORT', 5000),
+  /**
+   * Interface to bind. Unset = every interface (local dev, and prod before
+   * Caddy). Prod behind Caddy sets HOST=127.0.0.1 so :5000 is reachable only
+   * from the box itself; see docs/deployment/17-tls-caddy-runbook.md step 6.
+   */
+  host: process.env.HOST || undefined,
```

```diff
--- a/backend/src/server.js
+++ b/backend/src/server.js
@@ (immediately after `const app = express();`)
+// Behind Caddy (prod) every request arrives from 127.0.0.1. Trust exactly that
+// one hop, so req.ip / req.protocol come from Caddy's X-Forwarded-* headers.
+// 'loopback', never `true`: `true` trusts any client-sent X-Forwarded-For.
+app.set('trust proxy', 'loopback');
@@
-const httpServer = app.listen(PORT, () => {
+// config.host undefined = all interfaces (unchanged default); 127.0.0.1 in prod behind Caddy.
+const httpServer = app.listen(PORT, config.host, () => {
```

`server.listen(port, undefined, cb)` is the same as `server.listen(port, cb)`, so this diff is a no-op until `HOST` is set.

**Deploy it [box]:**
```bash
cd /home/ubuntu/1on1 && git pull --ff-only && pnpm install --frozen-lockfile && pm2 restart 1on1-backend
```

Then confirm `curl -fsS https://$DOMAIN/api/health` still returns 200.

## 5. Vercel: how the browser reaches the API

| | (a) Keep the `/api/*` rewrite, repoint it to `https://$DOMAIN` | (b) Browser calls `https://$DOMAIN` directly for everything |
|---|---|---|
| Vercel→origin leg | **TLS** (fixes the ADR defect) | n/a (no Vercel hop) |
| Refresh cookie | **first-party** on `open1on1.vercel.app`; `SameSite=Lax` keeps working | **third-party** (`vercel.app` page, cookie on `$APEX`): needs `SameSite=None; Secure`, and **Safari ITP and other third-party-cookie blocking drop it**, so users get logged out every 15 min when the access token expires |
| CORS | unchanged (same-origin calls) | becomes load-bearing for every call |
| Google OAuth redirect URI | unchanged | must move to `https://$DOMAIN/...` in Google Cloud and in `.env` |
| WebSockets | **cannot** pass through Vercel rewrites | work |
| Latency | one extra hop (Vercel edge → Mumbai) | one fewer hop |

**Recommendation: (a) for REST, plus a direct socket-only leg via `VITE_REALTIME_URL=https://$DOMAIN`.**

The decisive factor is the refresh cookie: (b) turns it into a third-party cookie that Safari blocks, which breaks sign-in persistence for a real share of users. The socket leg doesn't have that problem:
- Socket.IO authenticates with the access token in `handshake.auth` (`credentials: false`).
- It sends no cookies, so cross-site doesn't matter.
- The meeting room and DMs need sockets, and they get them through this leg.

Revisit (b) when the frontend moves to `app.$APEX` (same site as `api.$APEX`); then `SameSite=Lax` works again and the rewrite can go.

**Prepared `vercel.json` diff** (the orch applies it; I did not edit `frontend/vercel.json`). The literal hostname replaces `$DOMAIN`:

```diff
--- a/frontend/vercel.json
+++ b/frontend/vercel.json
@@
     {
       "source": "/api/:match*",
-      "destination": "http://3.111.117.195:5000/api/:match*"
+      "destination": "https://$DOMAIN/api/:match*"
     },
```

**Socket leg [laptop]:** set the build variable for the production environment, then redeploy so Vite inlines it.

```bash
cd frontend && printf '%s' "https://$DOMAIN" | vercel env add VITE_REALTIME_URL production
```

**Deploy order:** commit/push the `vercel.json` change, let Vercel build production, then verify:

```bash
curl -fsS https://open1on1.vercel.app/api/health     # 200 through the TLS leg
```

Then open a DM thread in the browser. The header must say **Live** (it said "Checking for new messages…" before, because realtime was blocked).

**Hardening note (not required):**
- Browsers don't apply CORS to WebSocket upgrades, and Socket.IO's `cors` option only governs HTTP long-polling.
- Our client is websocket-only, and auth is a bearer token, not a cookie, so cross-site WebSocket hijacking doesn't apply.
- An `allowRequest` origin check in `attachRealtime` would add defence in depth later.

## 6. Bind Express to loopback [box]

Only after step 5 is verified, because Vercel no longer uses `:5000`.

```bash
cd /home/ubuntu/1on1
grep -q '^HOST=' .env && sed -i 's/^HOST=.*/HOST=127.0.0.1/' .env || echo 'HOST=127.0.0.1' >> .env
pm2 restart 1on1-backend          # the one ~1-2 s blip; Caddy answers 502 meanwhile
sudo ss -ltnp | grep ':5000'      # expect 127.0.0.1:5000, NOT 0.0.0.0:5000 / *:5000
curl -fsS http://127.0.0.1:5000/api/health && curl -fsS "https://$DOMAIN/api/health"
```

The `.env` is read by the app at boot (`loadEnv.js`), so a plain restart picks it up.

## 7. Close :5000 in both firewalls

Defence in depth. After step 6 nothing listens publicly on 5000; this keeps a future mistaken `HOST` change from reopening the cleartext path.

```bash
# [laptop] Lightsail (the outer firewall)
aws lightsail close-instance-public-ports --instance-name oneonone-node-prod --region ap-south-1 \
  --port-info fromPort=5000,toPort=5000,protocol=TCP

# [box] ufw (the inner one). Same rule spelling setup-lightsail-server.sh added.
sudo ufw delete allow 5000/tcp
sudo ufw status
```

⚠️ **Follow-up (not my file):** `scripts/setup-lightsail-server.sh:178` runs `sudo ufw allow 5000/tcp`. A re-run of that script would reopen the inner firewall, and its `.env` template comments describe the old rewrite. Both need updating once this runbook has run.

## 8. One week later: raise HSTS [box]

Edit `infra/Caddyfile` in the repo:
- `max-age=86400` → `max-age=31536000`
- commit
- then `git pull --ff-only && bash scripts/setup-caddy.sh "$DOMAIN"` (it reloads only when the file changed)

HSTS started at 1 day on purpose: if we had to roll back to plain HTTP in week one, browsers would have been pinned to HTTPS for only a day, not a year. Keep `includeSubDomains`/`preload` off until the apex's own plans (product URL) are settled.

---

## Verification checklist

Run from the **[laptop]** unless marked.

| Check | Command | Expect |
|---|---|---|
| Cert issuer and expiry | `echo \| openssl s_client -connect "$DOMAIN:443" -servername "$DOMAIN" 2>/dev/null \| openssl x509 -noout -issuer -enddate` | `issuer=C=US, O=Let's Encrypt, …`, expiry ~90 days out |
| HSTS | `curl -sSI "https://$DOMAIN/api/health" \| grep -i strict-transport` | `max-age=86400` (31536000 after step 8) |
| HTTP→HTTPS | `curl -sSI "http://$DOMAIN/api/health" \| head -1` | `HTTP/1.1 308 Permanent Redirect` |
| No server banner | `curl -sSI "https://$DOMAIN/api/health" \| grep -i '^server:'` | nothing |
| Vercel leg on TLS | `curl -fsS https://open1on1.vercel.app/api/health` | 200 JSON |
| wss upgrade through Caddy | `curl -sS --http1.1 --max-time 5 -o /dev/null -w '%{http_code}\n' -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H "Sec-WebSocket-Key: $(openssl rand -base64 16)" "https://$DOMAIN/socket.io/?EIO=4&transport=websocket"` | `101` (curl then times out on the open tunnel; the code is what matters) |
| wss in the app | open `/messages/<id>` in two browsers | header **Live**, messages appear instantly |
| :5000 closed from outside | `curl -sS --max-time 5 http://3.111.117.195:5000/api/health` | timeout / connection refused, **no JSON** |
| :5000 loopback only **[box]** | `sudo ss -ltnp \| grep ':5000'` | `127.0.0.1:5000` |
| Tokens not in logs **[box]** | `sudo grep -c 'Bearer ' /var/log/caddy/api-access.log` | `0` (Caddy logs `Authorization` as `REDACTED`) |
| Auto-renew armed **[box]** | `sudo journalctl -u caddy --no-pager \| grep -i 'certificate obtained'` | one line for `$DOMAIN` |

## Rollback

Undo in reverse order. Each step only needs the steps after it undone first.

| From | Undo |
|---|---|
| step 8 | set `max-age=86400` back, re-run `setup-caddy.sh` |
| step 7 | **[laptop]** `aws lightsail open-instance-public-ports --instance-name oneonone-node-prod --region ap-south-1 --port-info fromPort=5000,toPort=5000,protocol=TCP`, then **[box]** `sudo ufw allow 5000/tcp` |
| step 6 | **[box]** `sed -i '/^HOST=/d' /home/ubuntu/1on1/.env && pm2 restart 1on1-backend` (needs step 7 undone for Vercel to reach :5000 again) |
| step 5 | revert the `vercel.json` hunk to `http://3.111.117.195:5000/api/:match*`, run `vercel env rm VITE_REALTIME_URL production`, redeploy. Needs steps 6 and 7 undone. Realtime goes back to polling, which the UI already handles. |
| step 4 | revert the two code hunks (inert anyway while `HOST` is unset) |
| step 3 | **[box]** `sudo systemctl disable --now caddy`. If only the config is bad: `sudo cp -p /etc/caddy/Caddyfile.bak /etc/caddy/Caddyfile && sudo systemctl reload caddy` |
| step 1 | delete the A (and CAA) record: same `change-resource-record-sets` command with `"Action":"DELETE"` and the identical record body |

**Emergency, the API is down after step 6/7:** undo step 7, then step 6, then step 5, in that order. That restores today's exact topology, cleartext and all. The HSTS header only affects `$DOMAIN`, which nothing uses after step 5 is undone.

## How this was checked (before running anything)

- `bash -n scripts/setup-caddy.sh`: clean. **shellcheck is not installed** on the dev machine; the first run on the box is the real test.
- Input checks were run locally:
  - The script refuses with no argument (exit 64).
  - The hostname check accepts `api.example.com` (any case).
  - It rejects `https://…`, `:443`, paths, bare IPs, `localhost` and `a;b.com`.
- **`caddy validate` was NOT run locally**: Caddy isn't installed here and the Docker daemon wasn't running. The script runs `caddy validate` on the rendered file **before** installing it, so a bad config can never reach systemd.
- The Caddyfile directives (`stream_close_delay`, `stream_timeout`, WebSocket upgrade by default, the `log` file roller, credential-header redaction, the `servers { timeouts }` global option) and the Cloudsmith install commands were checked against current caddyserver.com docs via Context7 on 2026-12-01.

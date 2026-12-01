#!/usr/bin/env bash
# =============================================================================
# scripts/setup-caddy.sh — put Caddy (auto Let's Encrypt TLS) in front of the
# 1on1 API on the Lightsail box. Idempotent: safe to re-run.
# =============================================================================
#
# USAGE (on the box, in an interactive ssh session, from the repo checkout):
#     cd /home/ubuntu/1on1 && git pull
#     bash scripts/setup-caddy.sh api.example.com
#
# Run it as a FILE. Never `ssh box 'bash -s' < setup-caddy.sh`: apt-get reads
# stdin, swallows the rest of the piped script, and the run stops half-way.
#
# WHAT IT DOES
#   1. Refuses to run without a DOMAIN, or if DOMAIN does not resolve to this
#      box yet (a failed Let's Encrypt challenge burns a rate limit).
#   2. Checks the Node API answers on 127.0.0.1:5000 (else Caddy proxies to nothing).
#   3. Installs Caddy from the official Cloudsmith apt repo (signed key).
#   4. Renders infra/Caddyfile with the domain, VALIDATES it, installs it.
#   5. Enables + reloads the caddy service, then verifies
#      https://DOMAIN/api/health end to end (certificate + proxy).
#
# WHAT IT DOES NOT DO (runbook steps, on purpose, gated separately):
#   change vercel.json, bind Express to 127.0.0.1, or close port 5000.
#   Each of those is a separate, reversible step in
#   docs/deployment/17-tls-caddy-runbook.md, so this script can never cause
#   an outage: until Vercel is repointed, nobody's traffic goes through Caddy.
# =============================================================================

# Exit on error, on unset variables, and on a failure anywhere in a pipeline.
set -euo pipefail

# ---- inputs -----------------------------------------------------------------

# The API hostname is the ONLY required input.
DOMAIN="${1:-}"
# The box's static IP; overridable only for a rebuilt box with a new IP.
EXPECTED_IP="${EXPECTED_IP:-3.111.117.195}"
# Repo root = parent of this script's directory, wherever the checkout lives.
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The template this script renders.
TEMPLATE="${REPO_DIR}/infra/Caddyfile"
# Where the Debian package's systemd unit reads its config.
TARGET=/etc/caddy/Caddyfile
# Same port the pm2 process 1on1-backend listens on (PORT in .env).
UPSTREAM_HEALTH="http://127.0.0.1:5000/api/health"

# No domain: print usage and stop before touching anything.
if [ -z "${DOMAIN}" ]; then
    # To stderr, so a caller's stdout capture stays clean.
    echo "usage: bash scripts/setup-caddy.sh <api-domain>   e.g. api.example.com" >&2
    # Non-zero so a wrapping script also stops.
    exit 64
fi

# Lowercase: DNS is case-insensitive, Caddy site addresses are compared as typed.
DOMAIN="$(printf '%s' "${DOMAIN}" | tr '[:upper:]' '[:lower:]')"

# A hostname with at least one dot, no scheme/port/path, not a bare IP. This
# also keeps the value safe to splice into the Caddyfile via sed below.
if ! printf '%s' "${DOMAIN}" | grep -Eq '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'; then
    # Explain the expected shape rather than just failing.
    echo "error: '${DOMAIN}' is not a hostname like api.example.com (no https://, no port, no path)." >&2
    exit 64
fi

# The template must exist (wrong directory, or an old checkout without infra/).
if [ ! -f "${TEMPLATE}" ]; then
    echo "error: ${TEMPLATE} not found — run 'git pull' in ${REPO_DIR} first." >&2
    exit 66
fi

# ---- preflight: never start an ACME attempt that is bound to fail -----------

echo ">>> [1/5] Preflight checks for ${DOMAIN}..."

# DNS must already point here. getent uses the system resolver (no dig needed).
RESOLVED="$(getent ahostsv4 "${DOMAIN}" | awk 'NR==1 {print $1}' || true)"
# Unresolved or pointing elsewhere: Let's Encrypt's HTTP/TLS challenge would fail.
if [ "${RESOLVED}" != "${EXPECTED_IP}" ]; then
    echo "error: ${DOMAIN} resolves to '${RESOLVED:-nothing}', expected ${EXPECTED_IP}." >&2
    echo "       Create the Route 53 A record (runbook step 1) and wait for it to propagate." >&2
    exit 69
fi

# The Node API must be up, or Caddy's first answer would be a 502.
if ! curl -fsS --max-time 5 "${UPSTREAM_HEALTH}" >/dev/null; then
    echo "error: the API is not answering on ${UPSTREAM_HEALTH} — check 'pm2 status' first." >&2
    exit 69
fi

# Nothing other than Caddy may already hold :80/:443 (ACME needs them).
if sudo ss -ltnp '( sport = :80 or sport = :443 )' | grep -v caddy | grep -q LISTEN; then
    echo "error: something other than Caddy is listening on :80/:443:" >&2
    # Show what, so the operator can decide.
    sudo ss -ltnp '( sport = :80 or sport = :443 )' >&2
    exit 69
fi

# ufw must let ACME and HTTPS in (the Lightsail firewall is checked in the runbook).
if ! sudo ufw status | grep -Eq '^(80|443)/tcp +ALLOW'; then
    # Warn only: an inactive ufw also lets traffic through.
    echo "warning: ufw shows no ALLOW rule for 80/443 — confirm 'sudo ufw status'." >&2
fi

# ---- install Caddy (official repo, signed key) ------------------------------

echo ">>> [2/5] Installing Caddy from the official Cloudsmith repo..."

# No apt prompt may ever wait for input in this script.
export DEBIAN_FRONTEND=noninteractive
# Where apt looks for the repo's signing key (referenced by the .list file).
KEYRING=/usr/share/keyrings/caddy-stable-archive-keyring.gpg
# The apt source entry for the stable channel.
SOURCES=/etc/apt/sources.list.d/caddy-stable.list

# Add the repo only once; re-runs skip straight to the install check.
if [ ! -f "${KEYRING}" ] || [ ! -f "${SOURCES}" ]; then
    # Prerequisites from the Caddy install docs; </dev/null so apt can't eat stdin.
    sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg </dev/null
    # The repo's public key, de-armored into the keyring apt pins this source to.
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --batch --yes --dearmor -o "${KEYRING}"
    # The source line (it names the keyring above via signed-by).
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee "${SOURCES}" >/dev/null
    # apt runs as _apt and must be able to read both files.
    sudo chmod o+r "${KEYRING}" "${SOURCES}"
    # Pick up the new source.
    sudo apt-get update </dev/null
fi

# Install (or confirm installed); a no-op when present.
if ! command -v caddy >/dev/null 2>&1; then
    # The package creates the caddy user, /var/log/caddy and the systemd unit.
    sudo apt-get install -y caddy </dev/null
fi
# Record the version in the operator's scrollback.
echo "    $(caddy version)"

# ---- render, validate, install the config -----------------------------------

echo ">>> [3/5] Rendering and validating the Caddyfile..."

# The log directory the Caddyfile writes to (validate opens it).
sudo install -d -o caddy -g caddy -m 0755 /var/log/caddy
# Scratch file for the rendered config; removed on any exit.
RENDERED="$(mktemp)"
# Cleanup trap: no stray temp files on success or failure.
trap 'rm -f "${RENDERED}"' EXIT
# Substitute the hostname (validated above, so it contains no sed metacharacters).
sed "s/__DOMAIN__/${DOMAIN}/g" "${TEMPLATE}" > "${RENDERED}"
# Refuse to install a config Caddy can't load — a bad file must never reach systemd.
sudo caddy validate --config "${RENDERED}" --adapter caddyfile

# Install only when the content changed, so a re-run doesn't reload needlessly.
CHANGED=no
# cmp fails when the target is missing or differs.
if ! sudo cmp -s "${RENDERED}" "${TARGET}"; then
    # Keep the previous config for a one-command rollback.
    if [ -f "${TARGET}" ]; then sudo cp -p "${TARGET}" "${TARGET}.bak"; fi
    # Root-owned, world-readable (the caddy user must read it).
    sudo install -o root -g root -m 0644 "${RENDERED}" "${TARGET}"
    CHANGED=yes
fi
echo "    config changed: ${CHANGED}"

# ---- enable and (re)load ------------------------------------------------------

echo ">>> [4/5] Enabling the caddy service..."

# Start on boot, and start now if it isn't running.
sudo systemctl enable --now caddy
# A running Caddy applies a changed file with a graceful reload (no dropped
# connections; WebSockets get the 5 min stream_close_delay).
if [ "${CHANGED}" = yes ]; then sudo systemctl reload caddy; fi

# ---- verify end to end --------------------------------------------------------

echo ">>> [5/5] Verifying https://${DOMAIN}/api/health (certificate issuance can take ~30 s)..."

# Poll for up to ~2 minutes: the first request waits for Let's Encrypt.
OK=no
# 24 tries x 5 s.
for _ in $(seq 1 24); do
    # -f fails on HTTP errors; full TLS verification against system CAs (no -k, ever).
    if curl -fsS --max-time 10 "https://${DOMAIN}/api/health" >/dev/null 2>&1; then OK=yes; break; fi
    # Wait before the next try.
    sleep 5
done

# Failure: show Caddy's own account of why, then stop non-zero.
if [ "${OK}" != yes ]; then
    echo "error: https://${DOMAIN}/api/health did not answer. Last Caddy log lines:" >&2
    # The ACME error (DNS, firewall, rate limit) is almost always in here.
    sudo journalctl -u caddy --no-pager -n 40 >&2
    exit 1
fi

# Success: show who issued the certificate and when it expires.
echo | openssl s_client -connect "${DOMAIN}:443" -servername "${DOMAIN}" 2>/dev/null | openssl x509 -noout -issuer -enddate
# And the HSTS header actually being served.
curl -sSI "https://${DOMAIN}/api/health" | grep -i '^strict-transport-security' || true

echo ">>> Caddy is serving https://${DOMAIN}. Port 5000 is still open and Vercel"
echo "    still points at it: continue with runbook step 4 (repoint Vercel)."

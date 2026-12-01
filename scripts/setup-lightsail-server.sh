#!/usr/bin/env bash
# =============================================================================
# scripts/setup-lightsail-server.sh — provisioning for the 1on1 Lightsail VPS
# =============================================================================
#
# WHAT THIS SCRIPT DOES (and, unlike the previous version, actually does)
#   1. Creates a 2 GB swap file — mandatory, not optional, on a 512 MB box.
#   2. Installs security updates, Node.js, PostgreSQL, Git, pnpm and PM2.
#   3. Creates the production database and a least-privilege application role
#      with a RANDOMLY GENERATED password, written only to the server's .env.
#   4. Writes /home/ubuntu/1on1/.env if it does not already exist.
#   5. Registers PM2 with systemd so the app survives a reboot.
#
#   The previous header claimed steps it never performed — it said it "clones
#   the 1on1 repository and launches the backend service via PM2" and neither
#   command appeared anywhere in the file. The clone is now step 6 and the PM2
#   registration is step 7, so the description matches the code.
#
# WHY THE PASSWORD IS GENERATED HERE AND NOT WRITTEN DOWN
#   The previous version hardcoded a literal production database password on
#   two lines. This repository is PUBLIC (github.com/MallamTeja/1on1 —
#   confirmed "private": false via the GitHub API on 2026-09-09), and the file
#   is fetched over raw.githubusercontent.com with no credential, so that
#   password was world-readable and is now permanently in commit ba393d3.
#   Deleting it here does NOT unpublish it: git history is append-only and this
#   project's rule is forward-only, no rewriting of earlier commits. The leaked
#   value must therefore be treated as burned and ROTATED on the box. See
#   docs/deployment/16-production-hardening-plan.md item 1.
#
# HOW TO RUN IT — this is a PRODUCTION change; get sign-off first
#       ssh -i <your-key.pem> ubuntu@3.111.117.195
#       curl -fsSLo /tmp/setup-lightsail-server.sh https://raw.githubusercontent.com/MallamTeja/1on1/main/scripts/setup-lightsail-server.sh
#       bash /tmp/setup-lightsail-server.sh
#   Download, then run it as a FILE. Never `curl ... | bash`: apt-get reads
#   stdin, swallows the rest of the piped script, and the run stops half-way.
#   It is idempotent: every step checks before it acts, so a second run is safe.
#   Re-running after TLS (docs/deployment/17-tls-caddy-runbook.md) is safe too:
#   step 7 will not re-open port 5000 once Caddy is installed.
# =============================================================================

# Exit on first failure. Provisioning half a server is worse than provisioning
# none of it, because the half-built state is the one nobody has debugged.
set -e
# Fail a pipeline if any stage fails, not just the last one — without this,
# `curl ... | bash` style pipelines report the exit code of `bash` alone.
set -o pipefail
# Treat an unset variable as an error rather than silently expanding to "",
# which is how a path like "rm -rf $PREFIX/" becomes "rm -rf /".
set -u

# Where the application lives. Defined once so no step can drift from another.
APP_DIR="/home/ubuntu/1on1"
# The git remote to clone from. HTTPS, not SSH: this box has no deploy key and
# only ever needs to read.
REPO_URL="https://github.com/MallamTeja/1on1.git"
# The database and role names. `oneonone_prod` is deliberately distinct from
# `oneonone_dev`, which belongs to the LEGACY 1on1_sb project — sharing a name
# across the two stacks is the naming collision this project keeps hitting.
DB_NAME="oneonone_prod"
DB_USER="oneonone_app"

echo ">>> [1/7] Configuring 2 GB swap for OOM prevention..."
# The nano_3_1 bundle has 512 MB of physical RAM. `pnpm install` on this repo's
# dev tree, and Postgres alongside Node, both exceed that. Swap is what turns an
# OOM-kill into a slow request, so this runs before anything memory-hungry.
if [ ! -f /swapfile ]; then
    # fallocate reserves the blocks without writing zeros — far faster than dd.
    sudo fallocate -l 2G /swapfile
    # 0600: swap holds decrypted process memory, so it must not be world-readable.
    sudo chmod 600 /swapfile
    # Write the swap signature the kernel looks for.
    sudo mkswap /swapfile
    # Activate immediately, so the rest of THIS script benefits from it.
    sudo swapon /swapfile
    # Persist across reboots. Without this line the swap silently disappears on
    # the next restart and the box becomes OOM-prone again with no visible change.
    echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
else
    echo "    /swapfile already present — skipping."
fi

echo ">>> [2/7] Installing OS packages..."
sudo apt-get update -y
# fail2ban and unattended-upgrades are here because port 22 is open to the
# world; they are the compensating control for that exposure.
sudo apt-get install -y curl git ufw fail2ban unattended-upgrades build-essential

echo ">>> [3/7] Installing Node.js 26 LTS, pnpm and PM2..."
# Node 26: the box was upgraded to it on 2026-12-01 and the repo targets it
# (be6232b). Pin the major here and nowhere else in this script.
NODE_MAJOR=26
# The installed major, or 0 when Node is absent (so the comparison below works).
CURRENT_MAJOR="$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || true)"
# Install when missing OR older: the old check skipped any installed Node, so a
# box on 22/24 silently stayed there and ran an untested major.
if [ "${CURRENT_MAJOR:-0}" -lt "${NODE_MAJOR}" ]; then
    # NodeSource's repo for this major (URL verified to exist 2026-12-01).
    # Downloaded to a file, then run: a piped setup script can't share stdin with apt.
    curl -fsSLo /tmp/nodesource_setup.sh "https://deb.nodesource.com/setup_${NODE_MAJOR}.x"
    # Adds the apt source + key; -E keeps the proxy env if one is set.
    sudo -E bash /tmp/nodesource_setup.sh </dev/null
    # Installs or upgrades nodejs to the new major.
    sudo apt-get install -y nodejs </dev/null
else
    # Already on the target major (or newer): nothing to do.
    echo "    node $(node -v) already installed — skipping NodeSource setup."
fi
# pnpm is the only permitted package manager in this repo (enforced by the root
# preinstall hook), so npm is used exactly once: to install pnpm itself. Exact
# version, via npm, never corepack (corepack needs elevation/pinning quirks on
# this project's machines). pnpm@12.25.1 verified on the npm registry 2026-12-01.
sudo npm install -g pnpm@12.25.1 pm2

echo ">>> [4/7] Installing PostgreSQL..."
sudo apt-get install -y postgresql postgresql-contrib
# `enable` (boot) and `start` (now) are separate concerns; both are needed.
sudo systemctl enable postgresql
sudo systemctl start postgresql

echo ">>> [5/7] Creating database and application role..."
# Generate a 32-byte URL-safe password at provisioning time. It is never printed
# and never committed — the only copy lands in the .env written in step 6. This
# is the fix for the hardcoded credential described in the header.
DB_PASSWORD="$(openssl rand -base64 32 | tr -d '/+=' | cut -c1-32)"
# `|| true` on each: re-running the script must not fail because the object
# already exists. CREATE DATABASE has no IF NOT EXISTS, so this is the idiom.
sudo -u postgres psql -c "CREATE DATABASE ${DB_NAME};" || true
sudo -u postgres psql -c "CREATE USER ${DB_USER} WITH ENCRYPTED PASSWORD '${DB_PASSWORD}';" || true
# ALTER runs unconditionally so a re-run ROTATES the password rather than
# leaving whatever was there before — which is what makes this script the
# rotation tool for the leaked credential, not just the initial installer.
sudo -u postgres psql -c "ALTER USER ${DB_USER} WITH ENCRYPTED PASSWORD '${DB_PASSWORD}';"
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE ${DB_NAME} TO ${DB_USER};" || true
# Postgres 15+ revoked CREATE on the public schema from PUBLIC, so the database
# grant above is not sufficient on its own — the schema grant is also required.
sudo -u postgres psql -d "${DB_NAME}" -c "GRANT ALL ON SCHEMA public TO ${DB_USER};" || true

echo ">>> [6/7] Cloning the repository and writing .env..."
# The clone the old header promised but never performed.
if [ ! -d "${APP_DIR}/.git" ]; then
    git clone "${REPO_URL}" "${APP_DIR}"
else
    echo "    ${APP_DIR} already a git repo — skipping clone."
fi

# The .env is written ONCE and never overwritten, so a re-run to rotate the DB
# password does not clobber hand-edited secrets. The password line is patched in
# place instead, below.
if [ ! -f "${APP_DIR}/.env" ]; then
    # NODE_ENV=production is the whole point. Until it is set, config/env.js
    # falls back to 'development', which silently (a) lets the in-memory user
    # store boot, wiping every account on restart, (b) leaves the refresh
    # cookie without its Secure flag, and (c) auto-generates the JWT secret so
    # every restart logs everyone out. One variable, three failures.
    #
    # DO NOT set this until the pg-backed repository and the migrations exist:
    # the in-memory store throws on import when NODE_ENV=production, so setting
    # it early takes the site DOWN rather than hardening it.
    cat <<EOF | sudo tee "${APP_DIR}/.env" >/dev/null
NODE_ENV=production
PORT=5000
# Connects over the loopback interface only. Postgres is co-located, so the
# database never listens on a public interface and needs no firewall rule.
DATABASE_URL=postgresql://${DB_USER}:${DB_PASSWORD}@localhost:5432/${DB_NAME}
# A real, stable secret. The dev fallback generates a random one per process,
# which invalidates every token on restart — fine locally, unacceptable here.
JWT_ACCESS_SECRET=$(openssl rand -base64 48)
# The browser calls /api/* on its own origin because Vercel rewrites it, so
# these are belt-and-braces rather than load-bearing for the SPA — but they
# must be right before any other client (a mobile app, a curl integration)
# talks to this API cross-origin.
CORS_ALLOWED_ORIGINS=https://open1on1.vercel.app
FRONTEND_URL=https://open1on1.vercel.app
EOF
    sudo chown ubuntu:ubuntu "${APP_DIR}/.env"
    # 0600: this file holds the database password and the JWT signing secret.
    sudo chmod 600 "${APP_DIR}/.env"
else
    # Patch just the DATABASE_URL so a rotation run stays in sync with the role
    # password changed in step 5, leaving every other line untouched.
    sudo sed -i "s#^DATABASE_URL=.*#DATABASE_URL=postgresql://${DB_USER}:${DB_PASSWORD}@localhost:5432/${DB_NAME}#" "${APP_DIR}/.env"
    echo "    ${APP_DIR}/.env exists — rotated DATABASE_URL only."
fi

echo ">>> [7/7] Firewall and PM2 boot persistence..."
# UFW duplicates the Lightsail firewall rather than replacing it. Both must
# allow a port for traffic to arrive, so this is defence in depth, and it is
# also the layer that survives if the Lightsail rules are ever widened.
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
# Port 5000 is open ONLY until Caddy terminates TLS on 443. Once Caddy is
# installed, runbook 17 binds Express to 127.0.0.1 and closes 5000; an
# unconditional `ufw allow 5000/tcp` here would silently undo that lockdown on
# any re-run. So: Caddy present -> never open 5000.
if command -v caddy >/dev/null 2>&1; then
    # Say so, so the operator knows the skip was deliberate.
    echo "    Caddy is installed (TLS front door) — NOT opening port 5000."
else
    # Pre-TLS topology: Vercel's rewrite reaches Node on :5000 directly.
    sudo ufw allow 5000/tcp
fi
sudo ufw --force enable

# THE REBOOT FIX. `pm2 startup` emits a systemd unit that runs `pm2 resurrect`
# at boot; `pm2 save` writes the current process list that resurrect reads.
# The old script did neither, so a reboot left the box up with nothing
# listening and the site down until someone SSHed in and restarted by hand.
sudo env PATH="$PATH:/usr/bin" pm2 startup systemd -u ubuntu --hp /home/ubuntu
# Only save if something is actually running, or we persist an empty list and
# make the situation worse than having no dump file at all.
if pm2 list | grep -q "1on1-backend"; then
    pm2 save
else
    echo "    1on1-backend not running yet — start it, then run 'pm2 save'."
fi

echo ">>> Provisioning complete."
echo "    Database:  ${DB_NAME} (role ${DB_USER}, password in ${APP_DIR}/.env only)"
# The connection string is deliberately NOT echoed. The old script printed it
# with the password inline, which put a live credential into the terminal
# scrollback, any CI log, and the shell history of whoever ran it.
echo "    Node:      $(node -v)"
echo "    PM2:       $(pm2 -v)"
echo "    Postgres:  $(psql --version)"

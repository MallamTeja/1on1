# Deployment docs — index

Infrastructure, cloud inventory, and deployment topics for the `1on1` project.
One file per topic.

| Doc | Topic | Status |
|---|---|---|
| [10-aws-inventory-2026-09-06.md](10-aws-inventory-2026-09-06.md) | Full AWS account inventory (all 17 regions), the "which database" answer, pause plan for the `1on1_sb` legacy stack, and a naming convention proposal | Current as of 2026-09-06 |
| [11-rds-provisioning-plan.md](11-rds-provisioning-plan.md) | RDS PostgreSQL provisioning — parameters, real costs, public-accessibility recommendation, exact create/teardown commands | **Superseded** by the Lightsail hosting decision (2026-09-08) |
| [16-production-hardening-plan.md](16-production-hardening-plan.md) | End-to-end audit of the live Lightsail + Vercel path — leaked DB credential, dead CI, `NODE_ENV` anomaly, plaintext origin hop, backups, reboot survival — with a prioritised fix list, costs and rollbacks | **Findings verified 2026-09-09; status updated 2026-12-01** (password rotated, PG 19, Node 26, `USER_REPOSITORY=pg`, manual snapshots: see its §3) |
| [17-tls-caddy-runbook.md](17-tls-caddy-runbook.md) | TLS for the API: Route 53 A record, Caddy + Let's Encrypt (`scripts/setup-caddy.sh`, `infra/Caddyfile`), Vercel rewrite → `https://api.<domain>`, bind Express to loopback, close :5000; no-outage ordering, rollback, verification | **Prepared 2026-12-01, not run**: waiting on the domain purchase |

## Key standing facts

- **AWS account:** `869036202796`, default region `ap-south-1` (Mumbai).
- **Production (2026-12-01):** Lightsail instance `oneonone-node-prod`
  (`nano_3_1`, 0.5 GB RAM, $5.00/mo), static IP `3.111.117.195`, running Node 26
  + the Express 5 API under pm2 (`1on1-backend`, :5000) and **PostgreSQL 19
  co-located** on the same box (`USER_REPOSITORY=pg`). Serves live traffic via
  `https://open1on1.vercel.app` (Vercel rewrite). TLS for the origin hop:
  [17-tls-caddy-runbook.md](17-tls-caddy-runbook.md).
- **Database decided 2026-09-08: PostgreSQL co-located on the Lightsail box**:
  [hosting ADR](../decisions/2026-09-08-hosting-settled-lightsail-vps-and-vercel.md).
  The earlier 2026-09-06 choice of **RDS was superseded** on cost (RDS ~$17.95/mo
  breaches the ₹800 ceiling); [11-rds-provisioning-plan.md](11-rds-provisioning-plan.md)
  is kept as history only. No RDS instance was ever provisioned.
- ⚠️ **The account is on AWS's credit-based Free Plan, not the legacy 12-month
  free tier.** $116.51 in credits, expiring **2027-02-27**. RDS is not free here
  — budget ~$17.95/mo, which exceeds the existing $9.50 budget alarm.
- **Also in the account (as of the 2026-09-06 inventory):** one stopped `t3.micro`
  (`i-06832c2229943e99d`, tagged `oneonone-server`) belonging to the **legacy
  `1on1_sb` Spring Boot stack**, not to `1on1`, despite its name.
- ⚠️ **Its 20 GiB volume has `DeleteOnTermination: true` and no snapshot
  exists.** Terminating the instance destroys the only copy of all `1on1_sb`
  data.

# Deployment docs — index

Infrastructure, cloud inventory, and deployment topics for the `1on1` project.
One file per topic.

| Doc | Topic | Status |
|---|---|---|
| [10-aws-inventory-2026-09-06.md](10-aws-inventory-2026-09-06.md) | Full AWS account inventory (all 17 regions), the "which database" answer, pause plan for the `1on1_sb` legacy stack, and a naming convention proposal | Current as of 2026-09-06 |
| [11-rds-provisioning-plan.md](11-rds-provisioning-plan.md) | RDS PostgreSQL provisioning — parameters, real costs, public-accessibility recommendation, exact create/teardown commands | **Superseded** by the Lightsail hosting decision (2026-09-08) |
| [16-production-hardening-plan.md](16-production-hardening-plan.md) | End-to-end audit of the live Lightsail + Vercel path — leaked DB credential, dead CI, `NODE_ENV` anomaly, plaintext origin hop, backups, reboot survival — with a prioritised fix list, costs and rollbacks | **Findings verified 2026-09-09.** Repo fixes applied; every production change unapproved |

## Key standing facts

- **AWS account:** `869036202796`, default region `ap-south-1` (Mumbai).
- ⚠️ **STALE AS OF 2026-09-08 — `1on1` now has an AWS footprint.** Lightsail
  instance `oneonone-node-prod` (`nano_3_1`, 0.5 GB RAM, $5.00/mo) with static IP
  `3.111.117.195` attached, serving live traffic via `https://open1on1.vercel.app`.
  See [16-production-hardening-plan.md](16-production-hardening-plan.md).
- **Database decided 2026-09-06: RDS PostgreSQL** — see
  [02-technology-stack.md](../02-technology-stack.md) §1 (canonical) and
  [11-rds-provisioning-plan.md](11-rds-provisioning-plan.md).
  **Still not provisioned**; the account holds zero databases.
- ⚠️ **The account is on AWS's credit-based Free Plan, not the legacy 12-month
  free tier.** $116.51 in credits, expiring **2027-02-27**. RDS is not free here
  — budget ~$17.95/mo, which exceeds the existing $9.50 budget alarm.
- **The only AWS resource** is one stopped `t3.micro`
  (`i-06832c2229943e99d`, tagged `oneonone-server`) belonging to the **legacy
  `1on1_sb` Spring Boot stack**, not to `1on1`, despite its name.
- ⚠️ **Its 20 GiB volume has `DeleteOnTermination: true` and no snapshot
  exists.** Terminating the instance destroys the only copy of all `1on1_sb`
  data.

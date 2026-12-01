# 1on1 code guide — start here

How the **1on1** product (Node/Express 5 + React 19 + PostgreSQL 19 on AWS
Lightsail, frontend on Vercel) is built, why each piece is shaped the way it
is, and what changed on 2026-12-01. Every page links into the real code with
line references, and every flow has a Mermaid diagram.

> **Repo naming:** `1on1` is the keeper. `1on1_sb` is the legacy Java/Spring
> build — the UI source of truth only. Its backend never crosses over.

## The product in one picture

The PRD ([docs/01-product-requirements.md](../01-product-requirements.md) §3)
defines one loop. The guide follows it, left to right.

```mermaid
flowchart LR
  D["Discover<br/>search"] --> F["Follow<br/>profile"]
  F --> E["Engage<br/>feed, DMs"]
  E --> R["Request session<br/>offerings, booking"]
  R --> M["Meet<br/>meeting room"]
  M --> V["Review<br/>reviews"]
  V --> D
  N(["Notifications"]) -.-> F
  N -.-> E
  N -.-> R
```

## Reading order

| # | Page | What it explains | Status |
|---|---|---|---|
| 01 | [Architecture](01-architecture.md) | System context, backend layers, repository seam, config | live |
| 02 | [Auth](02-auth.md) | Email/password + Google OAuth, rotating refresh tokens, 401 retry | live |
| 03 | [Profile, follow, search](03-profile-follow-search.md) | Users API, follow triggers, trigram search | live |
| 04 | [Feed and notifications](04-feed-and-notifications.md) | Keyset timeline, visibility predicate, `notify()` | feed live · notifications pending deploy |
| 05 | [Realtime: meetings and messaging](05-realtime-meetings-and-messaging.md) | WebRTC over Socket.IO, DMs | pending deploy · prod realtime blocked on TLS |
| 06 | [Sessions, booking, payments](06-sessions-booking-payments.md) | Offerings, slots, booking state machine, mock payment, reviews | pending deploy |
| 07 | [Deployment and ops](07-deployment-and-ops.md) | Vercel + Lightsail topology, runbooks, safety steps | live |
| 08 | [Database and migrations](08-database-and-migrations.md) | Full ERD, every migration, constraint patterns | 0001–0020 on prod |
| 09 | [Changelog 2026-12-01](09-changelog-2026-12-01.md) | What changed today, and the lessons | — |

```mermaid
flowchart TB
  subgraph Foundations
    A01["01 Architecture"] --> A07["07 Deploy & ops"]
    A01 --> A08["08 Database"]
  end
  subgraph Features
    A02["02 Auth"] --> A03["03 Profile/follow/search"]
    A03 --> A04["04 Feed & notifications"]
    A04 --> A05["05 Realtime"]
    A03 --> A06["06 Sessions & booking"]
    A06 --> A05
  end
  A01 --> A02
  A09["09 Changelog"] -.-> A01
```

## Status legend

- **live** — committed, deployed to Vercel (`1on1.m` project) and the Lightsail box.
- **pending deploy** — built and tested locally, not yet committed/deployed.
- **blocked on TLS** — needs the domain + Caddy step
  ([runbook 17](../deployment/17-tls-caddy-runbook.md)).

## Related, older docs

- Decisions (ADRs): [docs/decisions/](../decisions/) — history; read the status line first.
- Deployment detail: [docs/deployment/](../deployment/).
- Data-model source of truth: [docs/architecture/01-data-model.md](../architecture/01-data-model.md).
- Wave rules and peer reports: [docs/handoff/](../handoff/).

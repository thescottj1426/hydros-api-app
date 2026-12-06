# Project brief: "Sumo Logic for your reef tank"

## What it is

A flight recorder and log explorer for my CoralVue HYDROS reef-tank controller.

The HYDROS API only returns **current** state. It has no history endpoint, no webhooks,
no push. So a worker polls it every 10–30s, diffs each snapshot against the last, and
records what changed as an append-only event log:

- manual overrides: open and close, with duration
- mode flips (Normal ↔ Feed)
- sensor readings, back-dated to the device's own timestamp
- reboots and offline gaps

The `override: true` flag is what separates "a human did this" from "the schedule did
this." That flag is the core of the product.

**Main UI = log explorer:** a "while you were away" summary, a searchable and filterable
event feed, a histogram of when things happened, and a context view: click an event and
see ±30 min around it (alk dips → I dose → alk recovers). Live sensor state is a thin
strip, not the centerpiece. That's ReefMind's lane (dashboards); ours is history and search.

**Later:** a "Collective Map" planner for laying out HYDROS units and outputs, which ticks
itself off as each piece of hardware comes online.

## Rules (non-negotiable)

- Never invent events the device didn't show. The log's credibility is the product.
- Flag uncertainty: `pending`, `inferredAfterGap`, durations approximate to the poll interval.
- Never say "delivered," only "sent."
- Show data freshness everywhere. Gaps in charts stay visible gaps.
- Never call HYDROS from the browser. The site reads Postgres only.
- Starting a HYDROS session wakes the device and is capped at 5/hour. Never start one
  speculatively, and never in response to a 404.

## Stack

TypeScript · Node worker · Postgres (raw SQL, no ORM) · Next.js + Mantine for the site ·
Docker Compose on my TrueNAS SCALE home server · friends get in over Tailscale.

## Why a home server

The recorder must run 24/7: HYDROS keeps no history, so any minute nobody polls is lost
forever. A PC sleeps, Vercel can't run nonstop, and cloud servers cost money (Neon's free
tier also expects to sleep, which a 30s writer prevents). TrueNAS is already always on and
already paid for, keeps the data on hardware I own, and needs no open ports (outbound calls
only; friends use Tailscale).

Tradeoff: home power or internet outages stop recording. Mitigated by a UPS and, later,
backfilling from HYDROS's own event log. It's all standard Docker + Postgres, so moving to
the cloud later is easy.

## What we use on TrueNAS

**Built in:**
- Apps (Docker Compose) runs the worker, Postgres and the site
- Dataset `apps/hydros` holds the data and backups
- Hourly ZFS snapshot task
- Nightly `pg_dump` → Cloud Sync task off the box. Required: the database is the only copy
  of the history.
- UPS via built-in NUT
- SMART tests + scrubs
- Email alerts
- A dedicated non-root user owns the dataset

**Catalog apps:**
- **Tailscale**: private access for friends
- **Uptime Kuma**: the worker checks in after every poll; alerts me when recording stops
- **Dockge / Portainer**: manage the stack and read logs without the shell
- Later, **Cloudflare Tunnel** for public share links

## Build plan

**1. Foundation** (written, not yet deployed)
- [x] `src/hydros.ts`: single HYDROS API service
- [x] `db/schema.sql`: Device, PollSession, MintAttempt, Snapshot, LedgerEvent, EventNote
- [x] `docker-compose.yml`: Postgres + nightly backups
- [ ] `npm run ping` against the real tank
- [ ] `docker compose up` on TrueNAS; Cloud Sync for backups

**2. Recorder** (next; the most important step)
- Overrides polled every 10s, state every 30s
- Reuse the saved session after a restart; mint with backoff; never mint on a 404;
  5/hour limit counted in SQL
- `derive.ts`: override open/close, mode flip, measurement, reboot, offline gap; inferred
  events flagged
- Tests replaying real captured snapshots
- Daily rollups (`OutputDaily`, `MeasurementDaily`) so totals exist from day one
- Uptime Kuma check-in after every successful poll

**3. Explorer** (the main product)
- Next.js + Mantine site in the same compose file
- "While you were away" summary
- Feed with filters, search, histogram, ±30 min context view
- Thin live strip: sensors, outputs (manual vs. scheduled), data age
- Notes on events; site password; Tailscale for friends

**4. Collective Map**
- Planner: units, ports, names
- Setup checklist that ticks itself off as modules, outputs and probes come online

**5. Fill the gaps**
- Merge HYDROS's own event log into the timeline, labeled by source
- Saved searches that can become alerts (push notifications)
- Totals page from the rollups

**Later:** accounts, multiple tanks, public share links, write controls, cloud hosting.

## Pitch

- **To tech people:** "Sumo Logic for your reef tank."
- **To reef keepers:** "A flight recorder for your tank: see everything that happened while
  you were away, and why."

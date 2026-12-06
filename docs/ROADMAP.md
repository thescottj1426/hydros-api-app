# Roadmap: Ledger + Alerts + Status Page + Trends

Status as of 2026-11-18. Supersedes nothing in `PLAN.md` — this is the product/business layer
on top of it. `PLAN.md` stays the technical API-contract reference; this doc is where the
"why are we building this, who are we up against, how do we get users" decisions live.

## Product scope (decided)

Four features, one shared foundation, HYDROS-only for now (Apex/other controllers explicitly
deferred — not in scope until this works and there's a reason to expand):

1. **Override Ledger** — auto-generated narrative log of manual interventions (the core idea,
   fully designed in `PLAN.md`). The differentiator: nobody else derives "a human did this"
   vs. "the schedule did this" from a stateless controller API.
2. **Alerting** — notify on sensor/output alert or device-offline. Cheapest to build (data
   already collected by the Ledger's own poller), highest daily-retention value.
3. **Public tank-status page** — shareable, read-only link. Doubles as the primary
   distribution channel (see Distribution below) — not just a feature.
4. **Trend view** — charts from HYDROS's own `/device/logs` (up to a year of daily data,
   free, no self-collection wait). Kept deliberately simple — "here's your trend," not an AI
   narrative — so it doesn't compete head-on with ReefMind.
5. **24-hour change summary** — "what moved in the last day": per-sensor first/last/min/max/
   delta, plus override/reboot counts, over a rolling 24h window. Distinct from the Ledger
   (discrete timestamped events) — this is a single at-a-glance diff. Cheapest feature to
   ship: works entirely off HYDROS's own `GET /device/logs?resolution=10m` for a 24h window,
   no worker or database required, so it can ship *before* Phase 2's poller exists. Once
   Phase 2 lands, the same view can optionally cross-check against self-collected `Snapshot`
   rows for sub-10-minute precision HYDROS's own log resolution can't give.
6. **Collective Map → guided setup → live bring-up** (added 2026-11-19). A planner where a
   keeper lays out their HYDROS collective: which units, which outputs/inputs on each, what
   they'll be named. Then they follow a setup checklist, connect a read-only key partway
   through, and the poller ticks the checklist off as each piece actually comes online. This
   onboarding funnel feeds directly into the Ledger.

   **Why it matters:** the Ledger currently starts whenever an existing tank is connected. With
   this, the build log starts at day zero ("first unit joined the collective"), which is
   where real forum build threads start. It also reaches people *before* they own hardware,
   during planning, which none of the competitors below do.

   **Bring-up is derivable from the existing API.** No new endpoints are needed:

   | Physical step | Observed signal | Ledger event |
   |---|---|---|
   | Plug in a module | new MAC in `health` | `module_joined` |
   | Configure an output | `configNum` change + new GUID in metadata | `output_configured` |
   | Install a probe | new `Input` key with a first `time` | first `measurement` |
   | All planned items observed | plan ⊆ observed | `collective_complete` (derived from the match) |

   **Rules:**
   - **The plan is not the ledger.** Planned items are what the user *wants*, not something
     the device reported. They live in their own tables (`CollectivePlan` / `PlannedUnit` /
     `PlannedPort`) and are *matched* against observed events. A planned item never becomes a
     `LedgerEvent` on its own. Doing that would be synthesizing unobserved events.
   - **Matching is by GUID once it's known, by name only as a first guess.** The user confirms
     "is this new output your planned Return Left?" rather than us assuming. Names drift, and
     a wrong match would be written into an append-only log.
   - **They can't connect until partway through setup.** A device key only exists once the
     first unit is set up in the HYDROS app, so the flow is plan → set up first unit in HYDROS
     → paste read-only key → we observe everything after. Be explicit that the earliest steps
     are self-reported checklist ticks, visually distinct from observed events.
   - **We plan and observe; the HYDROS app configures.** The API cannot create or configure a
     collective. The setup guide says so instead of implying the app sets things up.
   - **Device catalog is ours, not CoralVue's.** Describe units and ports in our own words
     and drawings. No CoralVue logos, product photos or official-looking styling without
     permission. "Built for HYDROS," never "by CoralVue."

   **Sequencing:** the planner UI needs no API access and can be built anytime. The bring-up
   half needs the Phase 1 worker + derivation, so it ships after the read-only Ledger works.
   New derive work: per-MAC "new unit" detection (the per-MAC reboot logic in `PLAN.md`
   already tracks MACs) and first-seen detection for output GUIDs and `Input` keys. Neither
   may fire on the *first* snapshot after connect, because everything is "new" then. Treat
   the first snapshot as the baseline inventory and match it against the plan in one step.

Build order and phase gating (Phase 0 → 4) is in `PLAN.md`'s "Build order" section and the
plan file history; dependencies are real (alerting needs live state, status page needs
something to display, trends need `/device/logs`), so features layer onto one worker +
database rather than shipping as four separate apps.

## Explicitly decided against

- **A full monitoring dashboard as its own product.** ReefMind AI already has official HYDROS
  integration, trend charts, and AI dosing narratives with vendor backing — competing there
  head-on means fighting an incumbent on its home turf in a market too small for two players
  doing the same thing. Live state stays a thin strip per `CLAUDE.md`, never the centerpiece.
- **Remote test-triggering** (`start_kh`/`start_ph` commands from the app). Would duplicate
  the device's own existing test schedule, silently burns reagent per trigger with no consent
  flow, and the only payoff (slightly better "test started" timestamps) isn't worth the
  write-access trust cost this early. Schedule-triggered tests stay in Known Lossiness #3
  (observed as a result only, `unprompted: true`).
- **Multi-brand support now.** Apex, Reef Factory, etc. are a real future option once the
  HYDROS version proves out, but adding a second controller brand before the first one has
  users is premature scope.
- **Routing around HYDROS rate limits.** They're per-device, shared with the owner's own
  HYDROS app, and generous for this workload (see `PLAN.md`'s verified contract). The only way
  to hit them is a bug (e.g. minting a session on every 404) — correct implementation makes
  this a non-issue, not something to engineer around.

## Competitive landscape

Researched 2026-11-18 (web search, not independently verified beyond what's public):

| Product | What it actually does | Overlap with us |
|---|---|---|
| **ReefMind AI** | 24/7 controller monitoring (Apex + HYDROS), AI assistant ("Captain Chris") narrates long-term trends, live video fish/coral health tracking, ICP interpretation. | Monitoring/dashboard space. We deliberately don't compete here — see "decided against" above. |
| **Reef Trak** | Manual-first logbook: dosing logs, PAR mapping, livestock records, controller *imports* (Apex/Trident — not HYDROS), lab import, "bring your own AI" export. Free + one-time premium. | Logging space, but user-entered, not auto-derived from live device state. Complementary, not a replacement. |
| **ReefAbility** | AI interpreter for one-off ICP/microbiome/eDNA test results, fed by screenshot upload. No ongoing history or live integration at all. | Different category entirely — test-result interpretation, not device history. |

**The gap all three leave open:** none of them automatically derive "what did the human
operator do, and when" from live controller state. ReefMind narrates *device* behavior with
AI; Reef Trak logs what you *type*; ReefAbility interprets a *lab result*. The Ledger's
override-attribution + append-only "admits uncertainty" design (per `CLAUDE.md`'s own
philosophy: "a dashboard implies completeness; a ledger claims only to be a record of what
was witnessed") is the one lane none of them occupy. Strategy is to stay narrow and own that
lane, not to chase feature parity with any of the three.

## Getting users

**The real constraint: CoralVue's Provider API program is free for the first 25 connected
devices, then bills per device beyond that.** This isn't a wall to route around — it's a
built-in validation gate. Reaching it means real traction, at which point the move is either
(a) pass the per-device cost through as a paid tier, or (b) go back to CoralVue with usage
data to negotiate better terms. Device-count instrumentation (Phase 4) exists so this is
tracked in SQL, not discovered as a billing surprise.

**Distribution is a forum problem, not a growth-hacking problem** — reef keeping is a small,
social, build-thread-driven hobby:
1. Dogfood first — run it against the user's own tank, publish that as a real example.
2. Post to Reef2Reef, Reef Central, r/ReefTank, HYDROS Facebook groups, framed exactly as
   `CLAUDE.md`'s own pitch: "build threads die because posting an update is a chore, this one
   writes itself." Not a generic app-launch post.
3. The public status page (feature 3) is the actual viral mechanic — a shareable link posted
   *to* other reef keepers inside a community that already trusts the poster.
4. 25 users is the goal, not a ceiling to fear.

**The connect flow is the real trust hurdle**, bigger than the lack of OAuth. HYDROS has no
per-app consent screen — a device key is a provider-agnostic bearer secret, and it cannot be
rotated by us, only reissued by the owner in the HYDROS app. So the connect UI must:
- Ask for a **read-only key first** ("we only need read access to see your tank's history" —
  a much smaller ask than requesting write/control access).
- Encrypt immediately (AES-256-GCM per `CLAUDE.md`), show only `lastFour` afterward.
- **State plainly that this app cannot revoke or rotate the key** — only the owner can, by
  reissuing in HYDROS. Hiding this would misrepresent what "disconnect" actually does.

## Monetization (longer-term, not blocking early phases)

Honest framing: this is a **niche, profitable-if-done-right product**, not a mass-market
play. The addressable market is bounded by how many people own a CoralVue HYDROS controller
specifically — thousands to tens of thousands worldwide, not millions. That's fine for a
loyal-niche-SaaS shape; it's not a venture-scale shape unless scope later expands to other
controller brands (Apex, etc. — deliberately deferred).

Realistic paths, roughly in fit order:
1. **Freemium subscription** — free: one device, Ledger + basic alerts. Paid ($5–10/mo):
   multiple devices, longer retention than HYDROS's own 33-day cap, SMS alerts, custom-branded
   public pages, trend insights. Natural fit since multi-device support is already a planned
   Phase 4 upsell, not a new feature to invent.
2. **"Verified Stable Tank" badges** (already named as a "Later" idea in `CLAUDE.md`) — sold
   to coral/frag sellers as provenance/credibility signal. Niche but cheap to add once the
   data exists.
3. **B2B — aquarium stores / coral sellers** running multiple HYDROS-controlled systems.
   Smaller market than hobbyists, higher willingness-to-pay per account.
4. **CoralVue partnership/affiliate** — speculative, not something to plan around, but a
   popular third-party integration is the kind of thing a platform owner sometimes notices.

Don't build billing/subscription infrastructure before Phase 3/4 prove people actually want
to connect a device and keep using the Ledger. Validate the product with the first ~25 free
users before monetizing.

## Tech stack (confirmed, reasoning)

Per `CLAUDE.md`: Next.js 16 (App Router) + React 19 + Mantine 9 + Neon Postgres (raw SQL,
no ORM) + better-auth + zod + Vercel. This fits because:
- Server actions give a clean home for the connect-device flow without a separate API layer.
- Raw SQL over an ORM is deliberate here, not a gap: the schema is small and stable, every
  poll writes one transaction every 10–30s forever, and an ORM's abstraction overhead buys
  nothing at this scale while adding a dependency.
- zod matters specifically because the HYDROS state doc is explicitly documented as opaque
  and subject to change — permissive, fail-soft validation at the boundary is load-bearing.

**The one real infrastructure decision, not yet executed:** where the 24/7 poller worker
runs. Vercel Cron's 1-minute floor makes a missed tick an *unrecoverable* Ledger gap — ruled
out in `PLAN.md`. Candidates for the standalone Node worker:
- **Fly.io** (leaning choice) — cheap always-on VM, simple deploy, not dependent on the
  user's home network/power staying up (which a Raspberry Pi option would be, despite being
  free and mentioned in `CLAUDE.md`).
- **Railway** — similarly simple, slightly pricier at scale.
- Self-hosted Pi — free, but a single point of failure on home infra for a product whose
  entire value proposition is uptime.

Not finalized — revisit once Phase 2 (worker) is actually being built.

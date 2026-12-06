# HYDROS Override Ledger

A web app for reef hobbyists who own CoralVue HYDROS controllers. It turns a tank's
**manual interventions** into a timestamped narrative feed — a build log that writes itself.

Every time a keeper overrides an output — kills the return pump to net a fish, forces the
heaters off, flips to Feeding mode, manually doses because a test came back low — that's a
decision. Reef keepers already try to record these in forum "build threads," and those
threads almost all die, because posting an update requires remembering to post one.

The payoff is the decision chain no gauge dashboard shows:

```
● Alkalinity 7.24 dKH  ⚠ out of safe range      6:41 AM
● Manual dose 25.0 mL (Alk Doser)               6:44 AM
● Alkalinity 8.10 dKH                          10:41 AM
```

**Why "ledger":** a ledger is an append-only record of transactions — you don't edit past
entries, you add new ones. That's what this data is, and the name is honest about the limits:
a ledger records what was *observed*, not universal truth. Entries carry `pending`,
`orphaned`, `unprompted`, `inferredAfterGap` flags. The record admits its own uncertainty
rather than papering over it. A dashboard implies completeness; a ledger claims only to be a
record of what was witnessed.

Not a monitoring dashboard. ReefMind AI owns that space (HYDROS integration, trend charts,
AI dosing narratives). Gauges answer "what is my tank doing?"; the Ledger answers "what did I
do, and why?" Live state appears in the UI but stays deliberately subordinate — a thin strip,
never the centerpiece.

## The defining constraint

**The HYDROS API has no history endpoint and pushes nothing.** No webhooks, no websockets.
`GET /device/state` and `GET /device/overrides` return only *current* values.

All history is derived: a poller takes a snapshot every 30s, diffs it against the previous
one, and records what moved. The ledger's timeline is inferred from the seam between polls.

Two consequences:
- This cannot be a front-end-only app. The front end *renders* history; it cannot originate it.
- `src/lib/ingest/derive.ts` is the heart of the system, and the module most likely to be wrong.

## Status

**Nothing is built yet.** The repo is empty. Current phase is architecture + API validation
(see `docs/PLAN.md`). Before writing app code:

1. Validate every endpoint by hand (Postman) against the real device
2. Capture ~50 real snapshot pairs as JSON fixtures — including a reboot, an offline gap, and
   an output rename if producible
3. Write `derive.ts` against those fixtures, with tests, before any UI exists

## Stack

Next.js 16 (App Router) · React 19 · Mantine 9 · Neon serverless Postgres · better-auth ·
zod · Vercel.

Conventions inherited from the sibling project `../coral-dex`:
- **No ORM.** Raw SQL via `src/lib/db.ts` (`pool.query<T>()`). No Prisma, no Drizzle.
- **No migration tooling.** `db/schema.sql` applied by hand via the Neon console.
- Quoted PascalCase tables, camelCase columns: `public."LedgerEvent"`, `e."occurredAt"`.
- Mutations live in `src/app/actions/*.ts` as `'use server'`.
- `export const dynamic = 'force-dynamic'` on authed pages; `revalidate = 60` on public ones.
- Next 16: `params` is a Promise — always `await params`.
- React 19: cannot pass functions Server → Client. Use `<Link><Button component="a">`.
- Mantine v9, no Tailwind ever. Custom styles in CSS modules.

**Open architectural question:** unlike coral-dex, this app needs a background process running
every 30s per device, forever. Vercel Cron's floor is 1 minute — workable via two polls per
invocation, but not a natural fit. A standalone Node worker (Fly.io / Railway / a Pi in the
fish room) against the same Postgres is the cleaner shape. Not yet decided; keep
`src/lib/ingest/` free of `next/*` imports so either host works.

## Layout

```
src/lib/hydros/      API client — SOLE reader of HYDROS_PROVIDER_KEY
src/lib/ingest/      poller + derivation. Runtime-agnostic: NO next/* imports
  derive.ts          pure fn, snapshot pair -> events. The core. Must have tests.
  normalize.ts       name -> GUID normalization
  reconcile.ts       first-party claiming, pending -> delivered
  dedupe.ts          content-derived idempotency keys
src/app/actions/     server actions
src/app/api/cron/    poll entry point (Node runtime, never Edge)
db/schema.sql        hand-applied schema
docs/PLAN.md         architecture + build order
```

## Data model

Postgres is not incidental here — because the API has no history, **the database is the
history**.

- `LedgerEvent` — derived events. The product. Permanent, append-only.
- `Snapshot` — raw polled state, content-hash-deduped, TTL 14d except event-referenced rows
- `Device` / `DeviceKey` — devices, keys encrypted at rest
- `PollSession` — active poll tokens (also encrypted)
- `EventNote` / `ManualEntry` — the "why"
- `User` — accounts

## Event types

`override_open` / `override_change` / `override_close` (correlated by `correlationId`; close
carries duration) · `mode_flip` · `command` (first-party only) · `measurement` · plus
`device_offline` / `device_online` / `device_reboot`.

Open and close are **two rows** joined by `correlationId`, never one row mutated — a close may
never arrive if the device dies. An open with no close renders as "still open — 4h and
counting."

## Rules that are load-bearing

### Derivation

- **Normalize to GUID space before diffing.** The state doc is keyed by display *name*;
  overrides and metadata are keyed by stable firmware **GUID**. Diffing on names makes a
  rename fabricate a phantom close+open pair — permanently, in an append-only log.
- **Never derive a close from a missing key** — only from an explicit transition. A metadata
  name miss is `unresolved`: emit nothing, refetch metadata.
- **Never diff across an offline gap or a reboot.** Both fabricate garbage durations. On
  reboot (`millis` regression or `bootTime` change), close open correlations with
  `closedBy:'reboot'`.
- **Emit `override_open` immediately as `pending`.** Intent is the narrative fact; an
  override that never delivers is *more* interesting, not less. Update the row when
  `reported` catches `desired` — don't emit a second event.
- **Dedupe measurements on the input's own `time`, strictly-greater** — never on value (two
  consecutive alk tests can both read 7.24; an NTP step-back must not fabricate a result).
- **Measurements back-date** to the device's own timestamp. A test that ran at 3:14am belongs
  at 3:14am, not 7:20am when the poller noticed. They insert behind the scroll cursor, so the
  feed sorts by `occurredAt` and must tolerate late arrivals.
- **Never synthesize unobserved events.** A third-party command is invisible — emit
  `measurement{unprompted:true}`, not a fabricated command. Inventing entries would poison
  the ledger's credibility, which is the product.
- **Idempotency:** unique `(deviceId, dedupeKey)` + `ON CONFLICT DO NOTHING`. Keys derive
  from event *content* (`bootTime:millis`), never wall-clock or random ids. The whole
  per-device poll runs in one transaction.

### API etiquette — this is someone's live hardware

- Starting a session **wakes the device**. It's a physical side effect, not a read. Never
  mint speculatively.
- **Never mint on a 404** (404 = "offline OR no session"). Minting on each one burns all
  5/hour in five minutes and locks you out exactly when the device comes back. Back off
  1m → 5m → 15m → 60m. Enforce the budget in SQL, not memory.
- Rate limits are per **device**, shared across all integrations — including the owner's own
  HYDROS mobile app. 2 polls/min against a 10/min ceiling leaves deliberate headroom.
- **Never proxy live state to the browser.** Serve the last stored snapshot from Postgres;
  proxying lets N open tabs multiply into N× the device's rate budget and lock out the poller.
- Metadata is cached in `Device."overrideMetadata"`; refresh only when `configNum` changes.
- Set `cache: 'no-store'` on every HYDROS fetch. A silently cached state response blinds the
  differ.

### Vocabulary

A `202` means **sent**, never "delivered." `deviceConnected: true` is not a delivery
guarantee. Never render "command delivered" in the UI.

### Secrets

- `HYDROS_PROVIDER_KEY` is server-only, read in exactly one module so a grep proves
  containment. Never `NEXT_PUBLIC_`.
- Device keys are AES-256-GCM encrypted at rest (`iv` + `authTag` stored alongside,
  `keyVersion` for rotation). Decrypt only inside the HYDROS client. Show `lastFour` only.
- A device key **cannot be rotated by us** — only reissued by the owner in the HYDROS app —
  so a leak is a user-facing incident. Say so in the connect flow.
- Device keys are provider-agnostic bearer secrets: whoever holds one controls that tank's
  hardware. There is no OAuth flow and no per-app consent screen in the HYDROS API.

## Known lossiness — state it, don't paper over it

1. **Sub-30s overrides are impossible to observe.** Not hard — impossible; nothing recorded
   them anywhere. Mitigated in phase 2 by first-party logging.
2. **Durations are quantized** to the poll interval. Store `durationPrecision` so the UI can
   say "~30s" honestly.
3. **Third-party commands leave no trace** but their consequence.
4. **Schedules are opaque** — only the active schedule's *name* is exposed. Survivable
   because `override: true` is what separates a manual change from a scheduled one. That flag
   is what makes this product possible at all.

## Phase

**Phase 0 (current):** architecture, Postman validation against the real device, fixture
capture.

**Phase 1:** read-only ledger — accounts, connect device, poller, derivation, feed, notes.
Read-scoped key only, so the app cannot actuate hardware while derivation is being validated.

**Phase 2:** write controls (overrides, commands, mode flips) with note-at-action logging —
the note captured at the moment of intent rather than backfilled.

**Later:** public tank pages, analytics, B2B "Verified Stable Tank" badges.

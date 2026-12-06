# Architecture & Build Order

Status as of 2026-09-09. Repo is still empty; this is the reference doc CLAUDE.md points at.

## What changed

The full OpenAPI spec is now in hand (`developers.api.coralvuehydros.com/specs/hydros-public-api.yaml`).
**Every blocking unknown from Phase 0 is resolved.** The state document is fully documented,
including the `override` flag the product depends on.

Three things in CLAUDE.md need revising as a result — see *Revisions* below.

## Verified API contract

Base: `https://api.coralvuehydros.com`

| Method | Route | Limit | Auth |
|---|---|---|---|
| `GET` | `/api/v1/device` | 60/min | device key |
| `GET` | `/api/v1/device/state` | 10/min | device key |
| `GET` | `/api/v1/device/state?id=<uuid>` | 10/min | **pollToken** |
| `POST` | `/api/v1/device/state/session` | **5/hour** | device key |
| `GET` | `/api/v1/device/overrides` | **60/min** | device key |
| `PUT` | `/api/v1/device/overrides` | 10/min | device key (write) |
| `DELETE` | `/api/v1/device/overrides/{key}` | 10/min | device key (write) |
| `POST` | `/api/v1/device/overrides/{key}/command` | 10/min | device key (write) |
| `GET` | `/api/v1/device/overrides/metadata` | 10/min | device key |

**Auth header:** `Authorization: Bearer {provider_key}:{device_key}` — colon-joined, one
header. An HMAC variant exists: `HYDROS-HMAC-SHA256 {keyid}:{device_key}:{timestamp}:{base64-hmac}`.

**Limit scope — confirmed by CoralVue:** per device, per endpoint. *Not* per key or per
account. Adding devices never consumes another device's quota, so scaling is linear and
there is no aggregate ceiling. But **all keys on one device share that device's budget** —
the owner's HYDROS app and any other integration split it with us.

### Session semantics

`POST /device/state/session` mints a 6h session (`durationSeconds: 21600`) and returns
`pollUrl`, `pollToken` (ES256 JWT), `pollIntervalSeconds` (30), `expiresAt`.

- The 6 hours are **pre-paid at mint time**. Polling neither extends nor sustains it; there
  is no heartbeat and no teardown. A JWT's `exp` is sealed at signing — "renewal" is simply
  minting a new session, which returns a *new* `pollUrl` and `pollToken`.
- Minting **wakes the device**. Physical side effect, not a read.
- The device only reports into the pollable cache while a session is alive. Stop renewing
  and it stops reporting within 6 hours.
- `401` on poll = `id` doesn't match the token's `jti`. `404` = auth fine, cache empty.

## The defining risk

Because the API has no history endpoint, **a lapsed session is a permanent, unrecoverable
hole in the ledger** — not degraded data, absent data. There is nothing to backfill from.
Session uptime *is* product completeness.

This rules out Vercel Cron as the ingest host (a missed window is unrecoverable and cron
firing is not punctual) and settles CLAUDE.md's open architectural question in favour of a
standalone worker. Keep `src/lib/ingest/` free of `next/*` imports so that stays reversible.

## State document shape

Top-level, present on all devices:

```
collectiveStatus  collectiveMaster  mode ("Normal"|"Feed")
millis            Unix ms                → reboot detection + staleness
time              local time string
bootTime          formatted boot time    → reboot detection
version  configNum  temperatureI
```

Four keyed objects:

- **`Input`** — by sensor **name**. `value`, `senseValue`, `probeValue`, `probeRawValue`,
  `alert`, and its own **`time`** (measurement back-dating and dedupe key).
- **`Output`** — by output **name**. `valueState` (0–10000), **`override`** (bool), `alert`,
  `waiting`, `schedule`. Variable outputs add `voltageI`/`current`/`powerI`/`rpm`/`position`.
  Multi-channel outputs flatten with per-channel prefixes: `drainoverride`, `filloverride`.
- **`health`** — by **MAC**. Includes a per-unit `bootTime`.
- **`otaState`** — by MAC. `runningVer`, `storedVer`, `downloadVer`.

**It is a collective, not a device** — up to a dozen units with a `collectiveMaster`. Reboot
detection must be per-MAC; one module restarting is not a system reboot.

The spec states twice that the document is opaque and *"may change with future firmware
updates."* `derive.ts` must ignore unknown fields and degrade rather than throw on shape drift.

## Two key spaces

```
state doc     Output: { "Return Left": { override: false, ... } }   ← display NAME
override doc  overrides: { "7f3a2b1c-...": { ... } }                ← stable UUID v4
metadata      { key: "7f3a2b1c-...", name: "Return Left", type }    ← the join
```

The spec confirms the UUID is *"stable across renames"* and the name *"may change."*
Diffing on names makes a rename fabricate a phantom close+open pair, permanently, in an
append-only log. `normalize.ts` exists for exactly this.

Metadata `type` is one of `bool` | `level` (min..max) | `flag` (set-or-absent; `false` is a
400) | `mode` (reserved literal key, command-only). Treat unrecognized types as read-only.
Channel entries carry `parent`. Outputs may declare momentary `commands` (`start_kh`,
`abort`, `resume`).

## Revisions to CLAUDE.md

**1. Ingest becomes two loops, not one.**

`/device/overrides` is GUID-native, carries 6× the rate budget, and already models what we
were going to derive:

```json
{ "status": "pending",           // the API's own delivered/pending
  "updatedAt": 1693879108136,
  "overrides": { "7f3a2b1c-...": { "name": "Return Left",
                                   "desired": 7500, "reported": 7500 } } }
```

| Loop | Endpoint | Interval | Share of device budget | Purpose |
|---|---|---|---|---|
| Fast | `GET /device/overrides` | 10s | 10% of 60/min | override open/change/close |
| Slow | `GET /device/state?id=` | 30s | 20% of 10/min | measurements, mode, health, reboot |

This takes override resolution from 30s to 10s, cutting Known Lossiness #1 by two thirds,
and removes the rename hazard from override detection entirely.

**2. "Never derive a close from a missing key" needs scoping.**

That rule is correct for the *state* document. For `/device/overrides` the spec says
*"cleared overrides (`null` / DELETE) are absent entirely"* — absence **is** the documented
close signal. Scope the rule to the state doc; on the overrides doc, disappearance of a GUID
that was present in the prior poll is a legitimate close.

**3. `pending`/`delivered` is given, not inferred.**

`OverrideOutputState.reported: null` means unacknowledged; `status` is `delivered` when
desired and reported match for all active overrides. `reconcile.ts` reads these rather than
deriving them. Writes made with `receipt=1` return `{ applied, waitedMs }` — genuine device
confirmation, which slightly relaxes the "never say delivered" rule for that one path.

## Topology

```
   HYDROS collective ──► api.coralvuehydros.com
                              ▲
              mint ~5.5h · overrides 10s · state 30s
                              │
              ┌───────────────────────────────┐
              │  INGEST WORKER (Node, 24/7)   │  Fly / Railway / Pi
              │  sole holder of device keys   │  no next/* imports
              └───────────────────────────────┘
                              │ one txn per device poll
                              ▼
              ┌───────────────────────────────┐
              │   NEON POSTGRES = history     │
              └───────────────────────────────┘
                              │ reads only
                              ▼
              ┌───────────────────────────────┐
              │   NEXT.JS APP (Vercel)        │
              └───────────────────────────────┘
```

The Next app never calls HYDROS. Live state is the last stored `Snapshot`. Proxying would let
N tabs multiply into N× the device's budget and starve the poller.

## Session lifecycle

Renewal is a **handoff**, not a refresh:

1. At `expiresAt` − 30min, mint a new session
2. Atomically swap stored `pollUrl` + `pollToken`
3. Poll loop picks up the new pair next tick
4. **If the mint fails, keep polling the old session** — valid until `expiresAt`, giving
   ~5 retries inside the remaining window

Budget is shared with other integrations, so a 429 on mint may not be our fault. Retry
patiently; never treat it as a pacing bug. Track contention per device and widen the renewal
margin to T−60min for noisy tanks.

**Session lapse is a third diff barrier.** CLAUDE.md forbids diffing across an offline gap or
a reboot; add session lapse. If the prior session expired before the next was minted, emit
`device_offline` / `inferredAfterGap` and refuse to diff.

## Data model additions

Beyond CLAUDE.md's list:

- `PollSession` — `pollUrl`/`pollToken` encrypted, `expiresAt`, `mintedAt`. Mint attempts
  stored as rows so the 5/hour budget is a SQL question, not a memory question:
  `SELECT count(*) ... WHERE "mintedAt" > now() - interval '1 hour'`. Memory counters reset
  on restart — precisely when we are most likely to be minting.
- `LedgerEvent` stores **both** `outputGuid` (identity) and `outputName` (label at that
  moment), so renames can't corrupt history and the UI can show either.
- `OutputDaily` / `MeasurementDaily` rollups — `secondsOn`, `secondsObserved`, `transitions`,
  `overrideCount`, min/max/mean, `secondsOutOfRange`. **Start writing these in Phase 1** even
  though reporting is Phase 3: the 14-day `Snapshot` TTL destroys the raw data, and a rollup
  not computed in September cannot be reconstructed in December. `secondsObserved` must
  exclude gaps or duty cycle lies.

No cache layer. `Snapshot`, `overrideMetadata` and `PollSession` already are the caches, and a
second source of truth is what this product can least afford.

## Build order

Steps 0–3 need only Node, `tsx`, and a test runner — no database, framework, hosting or auth.
Single device, hardcoded, until step 7.

**0. Reissue the exposed device key.** HYDROS app. Blocking.

**1. Capture fixtures.** `scripts/capture.ts` — mint, poll both endpoints, write numbered
JSON, renew at T−30min. Run for several hours, then deliberately produce: a power-cycle
(reboot, and whether reporting resumes on its own), a network pull (offline gap), an output
rename, and a manually-timed override as ground truth. Target ~50 pairs.

**2. Types + `normalize.ts`.** Derivable from the spec now — does not need fixtures. Zod
schemas that parse permissively and ignore unknown fields.

**3. `derive.ts`, one event type at a time.** `override_open` first, then close/change,
`mode_flip`, `measurement`, then the reboot / offline / session-lapse barriers. *Done when*
the manually-timed override lands at the right time on the right output, and no fixture pair
produces a fabricated event.

**4. `db/schema.sql`** — `Snapshot` and `LedgerEvent` only, applied by hand via the Neon
console. *Done when* replaying fixtures twice yields identical row counts.

**5. Worker** — session lifecycle, two loops, snapshot storage, derive, persist. *Done when*
it survives a mid-session restart without burning a mint and runs 24h with no gaps.

**6. Read-only feed** — one Next page, localhost, no auth. *Done when* yesterday reads as a
narrative.

**7. Product** — better-auth, `Device`/`DeviceKey` encryption, connect flow, notes, live
strip, deploy.

## Open questions

- **Do `Input` entries have any stable id?** Override metadata covers outputs and channels
  only; sensors appear name-keyed with no GUID. If so, a renamed probe is unresolvable —
  the exact failure normalization prevents for outputs, with no equivalent fix. Verify
  against the real device in step 1.
- **Does `/device/overrides` round-trip to the device or read a cache?** The poll endpoint is
  explicitly cached; overrides is not documented either way. If it hits hardware, 6/min may
  be less neighbourly than the rate limit implies.
- **Does device reporting survive a mid-session reboot,** or does a power-cycle silently stop
  it while the token stays valid? The failure mode is 200 OK with a frozen body — the ledger
  recording a calm tank while blind. Detect via `millis` not advancing.

## Security

The provider/device key pair exposed on 2026-09-09 must be reissued in the HYDROS app before
pointing real code at a live tank; device keys cannot be rotated by us.
`HYDROS_PROVIDER_KEY` is read in exactly one module so a grep proves containment.

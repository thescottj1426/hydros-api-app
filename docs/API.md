# App API: data contract for UI design

These are the endpoints the **app** serves to its own UI. The browser never calls HYDROS
directly. Every response comes from Postgres, filled in by the worker every 30s.

**Status:** this is a design contract. Only `/api/ledger` exists today, in a simpler shape.
The rest get built to match these shapes, so the UI can be designed against the sample
data below now.

All endpoints are `GET`, read-only, and JSON. Timestamps are ISO-8601 UTC. Durations are in
seconds. `range` accepts `24h`, `7d`, `30d`, `90d`, `1y`, or `all`.

---

## Design rules: what makes a screen honest or dishonest

These come from the product's core idea. A ledger claims only what it actually observed.

1. **The ledger is the hero; live state is secondary.** The answer to "what did I do, and why?"
   gets the big real estate. Gauges sit in a thin strip.
2. **Always show freshness.** Every live value shows `updatedAt` as "12s ago." When
   `stale: true`, the UI must look stale (dimmed, with a clock icon). Never show an old
   number as current.
3. **Manual vs. scheduled is the whole product.** `override: true` / `source: "manual"` gets
   strong visual weight. Scheduled behaviour is background.
4. **Admit uncertainty.** `pending`, `inferredAfterGap`, `unprompted`, `closedBy: "reboot"`
   and `coverage < 1` each need a visible treatment (badge, dotted line, footnote). Never hide
   them.
5. **Durations are approximate.** Show `durationPrecision` as "~30s" or "about 4 min", never
   "4m 07s."
6. **Never say "delivered."** A command is "sent" or "pending." Only `confirmed: true` means
   the device acknowledged it.
7. **Gaps are gaps.** Chart lines must break across offline periods (`gaps[]`), not
   interpolate through them.
8. **Totals carry their coverage.** "Return pump on 22.1h" means nothing without "observed
   23.5h of 24h." Show `coverage` next to every total.

---

## 1. `GET /api/live`: current tank state (the thin strip)

```json
{
  "device": {
    "name": "Main Display",
    "online": true,
    "mode": "Normal",
    "updatedAt": "2026-11-30T14:02:11Z",
    "ageSeconds": 12,
    "stale": false,
    "collectiveStatus": "ok",
    "firmware": "1.24.3"
  },
  "inputs": [
    { "key": "temp-1",  "name": "Display Temp", "kind": "temperature", "unit": "°F",  "value": 78.2,  "alert": null, "measuredAt": "2026-11-30T14:02:00Z", "safeRange": [76, 80] },
    { "key": "ph-1",    "name": "pH",           "kind": "ph",          "unit": "pH",  "value": 8.14,  "alert": null, "measuredAt": "2026-11-30T14:02:00Z", "safeRange": [7.9, 8.4] },
    { "key": "alk-1",   "name": "Alkalinity",   "kind": "alkalinity",  "unit": "dKH", "value": 7.24,  "alert": "low", "measuredAt": "2026-11-30T06:41:00Z", "safeRange": [7.5, 9.0] },
    { "key": "sal-1",   "name": "Salinity",     "kind": "salinity",    "unit": "ppt", "value": 35.1,  "alert": null, "measuredAt": "2026-11-30T14:02:00Z", "safeRange": [34, 36] }
  ],
  "outputs": [
    { "guid": "7f3a2b1c-…", "name": "Return Pump", "type": "level", "value": 75, "unit": "%", "on": true,  "source": "manual",   "overrideSince": "2026-11-30T13:40:00Z", "schedule": "Return Day", "watts": 42.0 },
    { "guid": "a91c…",      "name": "Heater 1",    "type": "bool",  "value": 0,  "unit": null, "on": false, "source": "schedule", "overrideSince": null, "schedule": "Heat",       "watts": 0 },
    { "guid": "c22e…",      "name": "Skimmer",     "type": "bool",  "value": 1,  "unit": null, "on": true,  "source": "schedule", "overrideSince": null, "schedule": "Always On",  "watts": 18.5 }
  ],
  "modules": [
    { "mac": "AA:BB:CC:01", "role": "master",    "online": true, "bootTime": "2026-11-28T09:12:00Z" },
    { "mac": "AA:BB:CC:02", "role": "secondary", "online": true, "bootTime": "2026-11-28T09:12:04Z" }
  ],
  "openOverrides": 1
}
```

Poll every 30s. Polling faster gains nothing, because the data underneath only changes that often.

---

## 2. `GET /api/ledger`: the narrative feed (the hero)

Query: `?cursor=<opaque>&limit=50&types=override_open,measurement&outputGuid=…&from=&to=`

```json
{
  "events": [
    {
      "id": "e1",
      "type": "measurement",
      "occurredAt": "2026-11-30T10:41:00Z",
      "input": { "key": "alk-1", "name": "Alkalinity", "unit": "dKH" },
      "value": 8.10,
      "alert": null,
      "unprompted": true,
      "notes": []
    },
    {
      "id": "e2",
      "type": "override_open",
      "occurredAt": "2026-11-30T06:44:00Z",
      "correlationId": "c-881",
      "output": { "guid": "d4…", "name": "Alk Doser" },
      "desired": 25.0,
      "pending": false,
      "confirmed": true,
      "closed": { "at": "2026-11-30T06:47:30Z", "durationSeconds": 210, "durationPrecision": 30, "closedBy": "cleared" },
      "notes": [{ "id": "n1", "body": "Alk came back low, dosing 25 mL by hand", "createdAt": "2026-11-30T06:45:00Z" }]
    },
    {
      "id": "e3",
      "type": "measurement",
      "occurredAt": "2026-11-30T06:41:00Z",
      "input": { "key": "alk-1", "name": "Alkalinity", "unit": "dKH" },
      "value": 7.24,
      "alert": "low",
      "unprompted": true,
      "notes": []
    },
    {
      "id": "e4",
      "type": "override_open",
      "occurredAt": "2026-11-30T13:40:00Z",
      "correlationId": "c-890",
      "output": { "guid": "7f3a2b1c-…", "name": "Return Pump" },
      "desired": 75,
      "pending": false,
      "confirmed": true,
      "closed": null,
      "notes": []
    },
    { "id": "e5", "type": "mode_flip", "occurredAt": "2026-11-29T18:00:00Z", "from": "Normal", "to": "Feed", "notes": [] },
    { "id": "e6", "type": "device_reboot", "occurredAt": "2026-11-28T09:12:00Z", "closedCorrelations": 1, "notes": [] },
    { "id": "e7", "type": "device_offline", "occurredAt": "2026-11-27T02:10:00Z", "until": "2026-11-27T02:24:30Z", "inferredAfterGap": true, "notes": [] }
  ],
  "nextCursor": "eyJ0IjoiMjAyNi0xMS0yN1QwMjoxMDowMFoifQ"
}
```

- `closed: null` on an override means **still open**. Render it as "still open, 22 min and counting."
- The feed sorts by `occurredAt`. Measurements are back-dated, so new items can appear
  *below* the top. The UI must tolerate inserts behind the scroll position.
- Event types: `override_open`, `override_change`, `override_close`, `mode_flip`,
  `measurement`, `device_reboot`, `device_offline`, `device_online`, and later `command`,
  `module_joined`, `output_configured`.

---

## 3. `GET /api/stats/summary?range=7d`: the headline totals

```json
{
  "range": { "from": "2026-11-23T00:00:00Z", "to": "2026-11-30T14:02:11Z" },
  "coverage": { "observedSeconds": 597600, "rangeSeconds": 655331, "ratio": 0.912, "gapCount": 3 },
  "overrides": { "count": 23, "totalSeconds": 15840, "longestSeconds": 5400, "stillOpen": 1, "neverConfirmed": 0 },
  "modeFlips": { "count": 9, "feedSeconds": 4500 },
  "reboots": 1,
  "offline": { "count": 3, "totalSeconds": 57731 },
  "measurements": { "count": 4120, "alerts": 6, "outOfRangeSeconds": 21600 },
  "notes": 7,
  "energy": { "kWh": 38.4, "estimated": true },
  "busiestHour": 18,
  "busiestDay": "Saturday",
  "streaks": { "daysWithoutOverride": 0, "longestCalmStreakDays": 4 }
}
```

---

## 4. `GET /api/stats/outputs?range=7d`: per-output totals

```json
{
  "coverage": { "ratio": 0.912 },
  "outputs": [
    {
      "guid": "7f3a2b1c-…",
      "name": "Return Pump",
      "secondsOn": 548000,
      "secondsObserved": 597600,
      "dutyCycle": 0.917,
      "transitions": 31,
      "overrideCount": 12,
      "overrideSeconds": 9600,
      "longestOverrideSeconds": 5400,
      "lastOverrideAt": "2026-11-30T13:40:00Z",
      "kWh": 23.1,
      "byHour": [0, 0, 0, 0, 0, 0, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 5, 2, 1, 0, 0, 0]
    }
  ]
}
```

`byHour` counts overrides per hour of day (0–23). Use it for "when do I mess with my tank" heatmaps.

---

## 5. `GET /api/stats/inputs?range=7d`: per-sensor totals

```json
{
  "inputs": [
    {
      "key": "alk-1",
      "name": "Alkalinity",
      "unit": "dKH",
      "readings": 28,
      "first": 7.9,
      "last": 8.10,
      "delta": 0.20,
      "min": { "value": 7.24, "at": "2026-11-30T06:41:00Z" },
      "max": { "value": 8.31, "at": "2026-11-25T10:41:00Z" },
      "mean": 7.98,
      "stdDev": 0.21,
      "safeRange": [7.5, 9.0],
      "secondsOutOfRange": 14400,
      "alerts": 2,
      "timeInRangeRatio": 0.976
    }
  ]
}
```

---

## 6. `GET /api/stats/daily?days=90&metric=…`: daily rollups for charts and calendars

Metrics: `overrideCount`, `overrideSeconds`, `coverage`, `alerts`, `input:<key>:mean`,
`input:<key>:min`, `input:<key>:max`, `output:<guid>:secondsOn`, `output:<guid>:overrideCount`.

```json
{
  "metric": "overrideCount",
  "days": [
    { "date": "2026-11-28", "value": 4, "coverage": 0.71 },
    { "date": "2026-11-29", "value": 2, "coverage": 1.0 },
    { "date": "2026-11-30", "value": 5, "coverage": 0.98 }
  ]
}
```

Good for a GitHub-style contribution calendar ("days you touched your tank"). Days with low
`coverage` should render hatched, not empty.

---

## 7. `GET /api/trends?input=alk-1&range=30d`: a time series for one sensor

```json
{
  "input": { "key": "alk-1", "name": "Alkalinity", "unit": "dKH", "safeRange": [7.5, 9.0] },
  "resolution": "2h",
  "points": [["2026-11-01T00:00:00Z", 8.02], ["2026-11-01T02:00:00Z", 8.01]],
  "gaps": [{ "from": "2026-11-27T02:10:00Z", "to": "2026-11-27T02:24:30Z" }],
  "events": [{ "at": "2026-11-30T06:44:00Z", "type": "override_open", "label": "Manual dose 25 mL (Alk Doser)" }]
}
```

`events` are ledger markers to overlay on the chart. Overlaying the decision on the gauge
line is the signature visual: you can see the dip, the dose, and the recovery in one chart.

---

## 8. `GET /api/health`: is the recorder itself working?

```json
{
  "worker": { "lastPollAt": "2026-11-30T14:02:11Z", "ageSeconds": 12, "status": "ok" },
  "session": { "expiresAt": "2026-11-30T18:40:00Z", "mintsLastHour": 1, "mintBudget": 5 },
  "coverage24h": 0.998,
  "gaps24h": [{ "from": "2026-11-30T03:00:00Z", "to": "2026-11-30T03:01:30Z", "reason": "poll_error" }]
}
```

Small status dot in the header: green when ok, amber when stale, red when the worker is down.

---

## 9. `GET /api/share/:token/…`: friends' read-only view

Same shapes as `/api/live`, `/api/ledger`, `/api/stats/summary` and `/api/trends`, scoped by
a share token. Notes are hidden unless the owner marks them public. No device key, MAC, or
GUID details are exposed.

---

## Writes (server actions, not REST)

Writes are Next server actions. These are listed so the designer knows which buttons exist:

| Action | Input | Where it appears |
|---|---|---|
| `addNote` | `eventId`, `body` | every ledger card |
| `addManualEntry` | `occurredAt`, `kind` (water change, test, livestock, dose), `body`, `value?` | "+ log something" button |
| `createShareLink` / `revokeShareLink` | — | settings |
| `setSafeRange` | `inputKey`, `min`, `max` | sensor detail |
| `savePlan` (Collective Map) | units, ports, names | planner |

Phase 2 only (not yet): override outputs, flip mode, send commands.

/**
 * The recorder. Two independent polling loops against the real device, plus a minimal
 * read-only HTTP surface (no framework — avoids standing up Next.js before there's a real
 * UI to put in it; see docs/BRIEF.md's own build order).
 *
 *   Fast loop  (10s): GET /device/overrides   -> override open/change/close
 *   Slow loop  (30s): GET /device/state       -> measurements, mode, reboot detection
 *
 * Exactly ONE worker, ever (docker-compose.yml's own comment) — two would double-poll the
 * tank and burn the 5/hour mint budget twice over.
 */
import { createServer } from "node:http";
import {
  getOverrideMetadata,
  getOverrides,
  getState,
  HydrosError,
  type OverrideMetadata,
  type OverridesDocument,
  type StateDocument,
} from "../src/hydros.js";
import { applySchema, pool, query, queryOne, withTransaction } from "../src/lib/db.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { getOrRenewSession } from "../src/lib/session/mint.js";
import {
  deriveBarrierEvents,
  deriveOverrideEvents,
  deriveStateEvents,
  detectReboot,
  extractBootStates,
  type BootState,
  type DerivedEvent,
} from "../src/lib/ingest/derive.js";
import { markOverrideDelivered } from "../src/lib/ingest/reconcile.js";

const THING_NAME = process.env.HYDROS_THING_NAME ?? "default";
const OVERRIDE_INTERVAL_MS = 10_000;
const STATE_INTERVAL_MS = 30_000;
const OFFLINE_THRESHOLD_MS = STATE_INTERVAL_MS * 3; // 3 missed slow polls = offline, not a blip
const HTTP_PORT = Number(process.env.WORKER_HTTP_PORT ?? 8080);

interface DeviceRow {
  id: string;
  overrideMetadata: OverrideMetadata[] | null;
  configNum: number | null;
}

async function getOrCreateDevice(): Promise<DeviceRow> {
  const existing = await queryOne<DeviceRow>(
    `SELECT "id", "overrideMetadata", "configNum" FROM "Device" WHERE "thingName" = $1`,
    [THING_NAME]
  );
  if (existing) return existing;
  const created = await queryOne<DeviceRow>(
    `INSERT INTO "Device" ("thingName") VALUES ($1)
     RETURNING "id", "overrideMetadata", "configNum"`,
    [THING_NAME]
  );
  return created!;
}

/** Metadata is cached on Device; refresh only when configNum changes (CLAUDE.md). */
async function refreshMetadataIfNeeded(
  device: DeviceRow,
  nextConfigNum: number | null | undefined
): Promise<OverrideMetadata[]> {
  if (device.overrideMetadata && device.configNum === (nextConfigNum ?? device.configNum)) {
    return device.overrideMetadata;
  }
  const metadata = await getOverrideMetadata();
  await query(
    `UPDATE "Device" SET "overrideMetadata" = $1, "configNum" = $2 WHERE "id" = $3`,
    [JSON.stringify(metadata), nextConfigNum ?? null, device.id]
  );
  device.overrideMetadata = metadata;
  device.configNum = nextConfigNum ?? device.configNum;
  return metadata;
}

async function recordHeartbeat(deviceId: string, ok: boolean): Promise<void> {
  await query(
    `UPDATE "Device" SET "lastPollAt" = now(), "lastPollOk" = $2 WHERE "id" = $1`,
    [deviceId, ok]
  );
}

async function insertEvents(client: Parameters<Parameters<typeof withTransaction>[0]>[0], deviceId: string, events: DerivedEvent[]): Promise<void> {
  for (const event of events) {
    await client.query(
      `INSERT INTO "LedgerEvent"
         ("deviceId", "type", "dedupeKey", "correlationId", "outputGuid", "outputName",
          "inputName", "occurredAt", "payload", "pending", "inferredAfterGap", "durationPrecisionMs")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT ("deviceId", "dedupeKey") DO NOTHING`,
      [
        deviceId,
        event.type,
        event.dedupeKey,
        event.correlationId ?? null,
        event.outputGuid ?? null,
        event.outputName ?? null,
        event.inputName ?? null,
        event.occurredAt,
        JSON.stringify(event.payload),
        event.pending ?? false,
        event.inferredAfterGap ?? false,
        event.durationPrecisionMs ?? null,
      ]
    );
  }
}

async function storeSnapshot(
  client: Parameters<Parameters<typeof withTransaction>[0]>[0],
  deviceId: string,
  polledAt: Date,
  state: StateDocument | null,
  overrides: OverridesDocument | null
): Promise<void> {
  const { createHash } = await import("node:crypto");
  const contentHash = createHash("sha256")
    .update(JSON.stringify({ state, overrides }))
    .digest("hex");
  await client.query(
    `INSERT INTO "Snapshot" ("deviceId", "polledAt", "contentHash", "state", "overrides")
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT ("deviceId", "contentHash") DO NOTHING`,
    [deviceId, polledAt, contentHash, state ? JSON.stringify(state) : null, overrides ? JSON.stringify(overrides) : null]
  );
}

// ─── Fast loop: overrides ──────────────────────────────────────────────────────

let prevOverrides: OverridesDocument | null = null;
let overrideLoopBarrierPending = false;

async function pollOverrides(device: DeviceRow): Promise<void> {
  const polledAt = new Date();
  let doc: OverridesDocument;
  try {
    doc = await getOverrides();
  } catch (err) {
    if (err instanceof HydrosError && err.status === 404) {
      // Offline or no session — NOT a mint signal. Next successful poll will cross the
      // barrier explicitly rather than diffing through this gap.
      overrideLoopBarrierPending = true;
      prevOverrides = null;
      await recordHeartbeat(device.id, false);
      return;
    }
    console.error("[overrides] poll failed:", err);
    await recordHeartbeat(device.id, false);
    return;
  }

  const metadata = await refreshMetadataIfNeeded(device, undefined);
  const effectivePrev = overrideLoopBarrierPending ? null : prevOverrides;
  const events = deriveOverrideEvents(device.id, effectivePrev, doc, metadata, polledAt);

  await withTransaction(async (client) => {
    await insertEvents(client, device.id, events);
  });

  for (const [guid, entry] of Object.entries(doc.overrides)) {
    if (entry.reported !== null && entry.reported === entry.desired) {
      await markOverrideDelivered(device.id, guid);
    }
  }

  overrideLoopBarrierPending = false;
  prevOverrides = doc;
  await recordHeartbeat(device.id, true);
}

// ─── Slow loop: state ──────────────────────────────────────────────────────────

let prevState: StateDocument | null = null;
let prevBoots: BootState[] = [];
let lastGoodStateAt: Date | null = null;
let currentDeviceId: string | null = null;

async function pollState(device: DeviceRow): Promise<void> {
  currentDeviceId = device.id;
  const polledAt = new Date();
  const session = await getOrRenewSession(device.id);

  let doc: StateDocument;
  try {
    doc = await getState(session);
  } catch (err) {
    if (err instanceof HydrosError && err.status === 404) {
      // Cache empty: device offline, or session lapsed. Not a mint signal. If we've been
      // dark long enough, mark the barrier now so the NEXT successful poll doesn't diff
      // across the gap.
      if (lastGoodStateAt && polledAt.getTime() - lastGoodStateAt.getTime() > OFFLINE_THRESHOLD_MS) {
        const events = deriveBarrierEvents(device.id, "offline", lastGoodStateAt, polledAt);
        await withTransaction((client) => insertEvents(client, device.id, events));
        prevState = null;
        prevBoots = [];
      }
      await recordHeartbeat(device.id, false);
      return;
    }
    console.error("[state] poll failed:", err);
    await recordHeartbeat(device.id, false);
    return;
  }

  const nextBoots = extractBootStates(doc);
  const rebooted = prevState ? detectReboot(prevBoots, nextBoots) : [];
  const wasOffline = lastGoodStateAt !== null && prevState === null;

  const barrierEvents: DerivedEvent[] = [];
  if (rebooted.length > 0) {
    barrierEvents.push(...deriveBarrierEvents(device.id, "reboot", null, polledAt, rebooted));
  }
  if (wasOffline) {
    barrierEvents.push(...deriveBarrierEvents(device.id, "offline", lastGoodStateAt, polledAt));
  }

  // Never diff across a reboot: if any MAC rebooted, treat this poll as having no
  // predecessor for state-diff purposes (measurements/mode), even though other MACs didn't.
  const effectivePrev = rebooted.length > 0 || wasOffline ? null : prevState;
  const stateEvents = deriveStateEvents(device.id, effectivePrev, doc, polledAt);

  await withTransaction(async (client) => {
    await storeSnapshot(client, device.id, polledAt, doc, null);
    await insertEvents(client, device.id, [...barrierEvents, ...stateEvents]);
  });

  prevState = doc;
  prevBoots = nextBoots;
  lastGoodStateAt = polledAt;
  await recordHeartbeat(device.id, true);
}

// ─── HTTP surface ──────────────────────────────────────────────────────────────

function startHttpServer(deviceId: string): void {
  const server = createServer(async (req, res) => {
    try {
      if (req.url?.startsWith("/ledger")) {
        const url = new URL(req.url, "http://localhost");
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 50), 500);
        const rows = await query(
          `SELECT * FROM "LedgerEvent" WHERE "deviceId" = $1 ORDER BY "occurredAt" DESC LIMIT $2`,
          [deviceId, limit]
        );
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(rows));
        return;
      }
      if (req.url === "/live") {
        const row = await queryOne<{ polledAt: string; state: unknown; overrides: unknown }>(
          `SELECT "polledAt", "state", "overrides" FROM "Snapshot"
           WHERE "deviceId" = $1 ORDER BY "polledAt" DESC LIMIT 1`,
          [deviceId]
        );
        if (!row) {
          res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "no snapshot yet" }));
          return;
        }
        const ageSeconds = Math.round((Date.now() - new Date(row.polledAt).getTime()) / 1000);
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ ...row, ageSeconds })
        );
        return;
      }
      if (req.url === "/device") {
        const device = await queryOne<{ overrideMetadata: unknown; configNum: number | null }>(
          `SELECT "overrideMetadata", "configNum" FROM "Device" WHERE "id" = $1`,
          [deviceId]
        );
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(device));
        return;
      }
      if (req.url === "/health") {
        const device = await queryOne<{ lastPollAt: string | null; lastPollOk: boolean | null }>(
          `SELECT "lastPollAt", "lastPollOk" FROM "Device" WHERE "id" = $1`,
          [deviceId]
        );
        const mints = await queryOne<{ count: string }>(
          `SELECT count(*) FROM "MintAttempt" WHERE "deviceId" = $1 AND "attemptedAt" > now() - interval '1 hour'`,
          [deviceId]
        );
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ ...device, mintsLastHour: Number(mints?.count ?? 0) })
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "not found" }));
    } catch (err) {
      console.error("[http]", err);
      res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "internal error" }));
    }
  });
  server.listen(HTTP_PORT, () => console.log(`[http] listening on :${HTTP_PORT}`));
}

// ─── Entry point ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const here = dirname(fileURLToPath(import.meta.url));
  await applySchema(join(here, "schema.sql"));

  const device = await getOrCreateDevice();
  console.log(`[worker] device "${THING_NAME}" -> ${device.id}`);

  startHttpServer(device.id);

  const runOverrides = () => pollOverrides(device).catch((err) => console.error("[overrides] unhandled:", err));
  const runState = () => pollState(device).catch((err) => console.error("[state] unhandled:", err));

  runOverrides();
  runState();
  setInterval(runOverrides, OVERRIDE_INTERVAL_MS);
  setInterval(runState, STATE_INTERVAL_MS);
}

process.on("SIGTERM", async () => {
  await pool.end();
  process.exit(0);
});

main().catch((err) => {
  console.error("[worker] fatal:", err);
  process.exit(1);
});

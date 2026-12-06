/**
 * Pure functions: snapshot pair -> LedgerEvent rows. The heart of the system (CLAUDE.md).
 *
 * Two independent diffs, matching the two poll loops (docs/PLAN.md "Revisions to CLAUDE.md"):
 *  - deriveOverrideEvents: GUID-native, /device/overrides only. Open/change/close.
 *  - deriveStateEvents: /device/state only. Measurements, mode flips, reboot detection.
 *
 * Load-bearing rules enforced here:
 *  - Never diff across an offline gap, a reboot, or a session lapse (three diff barriers).
 *    Callers detect barriers and pass null as `prev` instead of diffing across them.
 *  - On the OVERRIDES doc, a GUID's disappearance IS the close signal (scoped exception —
 *    the state doc's missing-key rule does not apply here).
 *  - override_open is emitted immediately as `pending`; status flips only when the API's
 *    own reported/desired or `status` field says delivered — never inferred.
 *  - Measurements dedupe on their own `time`, strictly-greater, never on value.
 *  - Never synthesize an event for a change nothing documented — unprompted measurement
 *    changes are flagged, not invented as a fabricated command.
 */
import type { OverridesDocument, StateDocument } from "../../hydros.js";
import {
  measurementKey,
  modeFlipKey,
  offlineKey,
  onlineKey,
  overrideChangeKey,
  overrideCloseKey,
  overrideCorrelationId,
  overrideOpenKey,
  rebootKey,
} from "./dedupe.js";
import { buildGuidIndex, type OutputIdentity } from "./normalize.js";
import type { OverrideMetadata } from "../../hydros.js";

export type LedgerEventType =
  | "override_open"
  | "override_change"
  | "override_close"
  | "mode_flip"
  | "measurement"
  | "device_offline"
  | "device_online"
  | "device_reboot";

export interface DerivedEvent {
  type: LedgerEventType;
  dedupeKey: string;
  correlationId?: string;
  outputGuid?: string;
  outputName?: string;
  inputName?: string;
  occurredAt: Date;
  payload: Record<string, unknown>;
  pending?: boolean;
  inferredAfterGap?: boolean;
  durationPrecisionMs?: number;
}

const OVERRIDE_POLL_INTERVAL_MS = 10_000;
const STATE_POLL_INTERVAL_MS = 30_000;

// ─── Overrides doc (fast loop) ────────────────────────────────────────────────

/**
 * Diffs two /device/overrides polls. `prev === null` means a diff barrier was crossed
 * (offline gap, reboot, session lapse) — the caller must not pass a real previous doc
 * across one of those; pass null instead so no open/close is fabricated from the gap.
 */
export function deriveOverrideEvents(
  deviceId: string,
  prev: OverridesDocument | null,
  next: OverridesDocument,
  metadata: OverrideMetadata[],
  polledAt: Date
): DerivedEvent[] {
  const events: DerivedEvent[] = [];
  const guidIndex = buildGuidIndex(metadata);
  const prevGuids = new Set(Object.keys(prev?.overrides ?? {}));
  const nextGuids = new Set(Object.keys(next.overrides));

  for (const guid of nextGuids) {
    const entry = next.overrides[guid]!;
    const identity: OutputIdentity = guidIndex.get(guid) ?? { guid, name: entry.name };
    const delivered = entry.reported !== null && entry.reported === entry.desired;

    if (!prevGuids.has(guid)) {
      // New override present that wasn't there last poll: an open. Emitted immediately as
      // pending — intent is the narrative fact, not delivery.
      const correlationId = overrideCorrelationId(deviceId, guid, polledAt.getTime());
      events.push({
        type: "override_open",
        dedupeKey: overrideOpenKey(guid, polledAt.getTime()),
        correlationId,
        outputGuid: identity.guid,
        outputName: identity.name,
        occurredAt: polledAt,
        payload: { desired: entry.desired, reported: entry.reported },
        pending: !delivered,
        durationPrecisionMs: OVERRIDE_POLL_INTERVAL_MS,
      });
      continue;
    }

    const prevEntry = prev!.overrides[guid]!;
    if (prevEntry.desired !== entry.desired) {
      // Same override, new target value — a change, not a fresh open (correlationId not
      // recomputed: a change belongs to whichever open started this override's lifetime,
      // but without tracking that across ticks we key the change independently; it still
      // carries the identity so the feed can group by outputGuid).
      events.push({
        type: "override_change",
        dedupeKey: overrideChangeKey(guid, polledAt.getTime(), entry.desired),
        outputGuid: identity.guid,
        outputName: identity.name,
        occurredAt: polledAt,
        payload: { from: prevEntry.desired, to: entry.desired, reported: entry.reported },
        pending: !delivered,
        durationPrecisionMs: OVERRIDE_POLL_INTERVAL_MS,
      });
    }
  }

  // Absence in the overrides doc IS the documented close signal (scoped exception to the
  // state doc's "never derive a close from a missing key" rule — docs/PLAN.md).
  for (const guid of prevGuids) {
    if (nextGuids.has(guid)) continue;
    const prevEntry = prev!.overrides[guid]!;
    const identity: OutputIdentity = guidIndex.get(guid) ?? { guid, name: prevEntry.name };
    events.push({
      type: "override_close",
      dedupeKey: overrideCloseKey(guid, polledAt.getTime()),
      outputGuid: identity.guid,
      outputName: identity.name,
      occurredAt: polledAt,
      payload: { lastDesired: prevEntry.desired, lastReported: prevEntry.reported },
      durationPrecisionMs: OVERRIDE_POLL_INTERVAL_MS,
    });
  }

  return events;
}

// ─── State doc (slow loop) ─────────────────────────────────────────────────────

/** Per-MAC boot identity, for reboot detection. One module restarting is not a collective
 * reboot — each MAC is tracked independently. */
export interface BootState {
  mac: string;
  millis?: number;
  bootTime?: string;
}

export function extractBootStates(state: StateDocument): BootState[] {
  const health = state.health ?? {};
  return Object.entries(health).map(([mac, value]) => {
    const v = (value ?? {}) as Record<string, unknown>;
    return {
      mac,
      millis: typeof v.millis === "number" ? v.millis : undefined,
      bootTime: typeof v.bootTime === "string" ? v.bootTime : undefined,
    };
  });
}

/** True if ANY tracked MAC shows a millis regression or a changed bootTime since the last
 * poll — the signal to treat this as a reboot and refuse to diff across it. */
export function detectReboot(prevBoots: BootState[], nextBoots: BootState[]): BootState[] {
  const prevByMac = new Map(prevBoots.map((b) => [b.mac, b]));
  const rebooted: BootState[] = [];
  for (const next of nextBoots) {
    const prev = prevByMac.get(next.mac);
    if (!prev) continue; // new MAC, nothing to compare — not a reboot signal
    const millisRegressed =
      prev.millis !== undefined && next.millis !== undefined && next.millis < prev.millis;
    const bootTimeChanged =
      prev.bootTime !== undefined && next.bootTime !== undefined && prev.bootTime !== next.bootTime;
    if (millisRegressed || bootTimeChanged) rebooted.push(next);
  }
  return rebooted;
}

/**
 * Diffs two /device/state polls for measurements and mode flips. `prev === null` means a
 * diff barrier (offline/reboot/session-lapse) — no measurement delta or mode-flip event is
 * derived across it, only the barrier events themselves (see deriveBarrierEvents).
 */
export function deriveStateEvents(
  deviceId: string,
  prev: StateDocument | null,
  next: StateDocument,
  polledAt: Date
): DerivedEvent[] {
  const events: DerivedEvent[] = [];
  const bootTime = next.bootTime ?? "";

  // Mode flips (Normal <-> Feed).
  if (prev && next.mode !== undefined && prev.mode !== undefined && prev.mode !== next.mode) {
    events.push({
      type: "mode_flip",
      dedupeKey: modeFlipKey(deviceId, polledAt.getTime(), next.mode),
      occurredAt: polledAt,
      payload: { from: prev.mode, to: next.mode },
      durationPrecisionMs: STATE_POLL_INTERVAL_MS,
    });
  }

  // Measurements: dedupe on the sensor's OWN `time`, strictly-greater than what we've
  // already recorded (enforced at insert time via ON CONFLICT; here we just skip inputs
  // whose `time` didn't advance, since nothing changed to report).
  for (const [inputName, input] of Object.entries(next.Input ?? {})) {
    // `time: 0` means "no reading has ever landed" (confirmed live: a probe with a
    // stale/empty value reports exactly 0, not a real Unix-ms timestamp) — not a real
    // measurement. Treat it the same as absent.
    if (input.time === undefined || input.time === 0) continue;
    const prevInput = prev?.Input?.[inputName];
    if (prevInput?.time !== undefined && input.time <= prevInput.time) continue;

    // Was this change caused by a third-party command we can't see? We only know "a human
    // did this" via the override flag on Outputs — Inputs (sensors) have no such flag, so
    // every reading is just a reading. unprompted marks readings taken with no override
    // active on anything (best-effort signal, not a causal claim).
    const overrideActive = Object.values(next.Output ?? {}).some((o) => o.override === true);

    events.push({
      type: "measurement",
      dedupeKey: measurementKey(inputName, input.time, bootTime),
      inputName,
      occurredAt: new Date(input.time),
      payload: {
        value: input.value,
        senseValue: input.senseValue,
        probeValue: input.probeValue,
        alert: input.alert,
      },
      pending: false,
      ...(overrideActive ? {} : { unprompted: true }),
    } as DerivedEvent);
  }

  return events;
}

// ─── Diff barriers ──────────────────────────────────────────────────────────────

export type BarrierReason = "offline" | "reboot" | "session_lapse";

/**
 * Barrier events for a gap that must not be diffed across. `lastSeenAt` is the last known
 * good poll before the gap; `resumedAt` is this poll. Reboot barriers are emitted once per
 * MAC that actually rebooted, not once for the whole device.
 */
export function deriveBarrierEvents(
  deviceId: string,
  reason: BarrierReason,
  lastSeenAt: Date | null,
  resumedAt: Date,
  rebootedBoots: BootState[] = []
): DerivedEvent[] {
  if (reason === "reboot") {
    return rebootedBoots
      .filter((b) => b.bootTime !== undefined)
      .map((b) => ({
        type: "device_reboot" as const,
        dedupeKey: rebootKey(b.mac, b.bootTime!),
        occurredAt: resumedAt,
        payload: { mac: b.mac, bootTime: b.bootTime, millis: b.millis },
        inferredAfterGap: true,
      }));
  }

  // offline / session_lapse: both are "we didn't see it for a while" gaps. Emit an offline
  // marker at the last-seen boundary (if known) and an online marker at resumption.
  const events: DerivedEvent[] = [];
  if (lastSeenAt) {
    events.push({
      type: "device_offline",
      dedupeKey: offlineKey(deviceId, lastSeenAt.getTime()),
      occurredAt: lastSeenAt,
      payload: { reason },
      inferredAfterGap: true,
    });
  }
  events.push({
    type: "device_online",
    dedupeKey: onlineKey(deviceId, resumedAt.getTime()),
    occurredAt: resumedAt,
    payload: { reason, gapStartedAt: lastSeenAt?.toISOString() ?? null },
    inferredAfterGap: true,
  });
  return events;
}

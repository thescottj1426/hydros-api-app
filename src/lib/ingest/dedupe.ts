/**
 * Content-derived dedupe keys for LedgerEvent's UNIQUE(deviceId, dedupeKey). Never
 * wall-clock or random — a key must be reproducible from the same underlying fact so a
 * re-run (replay, worker restart mid-tick) can't double-insert.
 */
import { createHash } from "node:crypto";

function hash(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 32);
}

/** Opens and closes are correlated by this id, derived from identity + open time — not
 * randomly generated, so a replay of the same open produces the same correlationId. */
export function overrideCorrelationId(deviceId: string, outputGuid: string, openedAtMs: number): string {
  return hash(`override:${deviceId}:${outputGuid}:${openedAtMs}`);
}

export function overrideOpenKey(outputGuid: string, openedAtMs: number): string {
  return hash(`override_open:${outputGuid}:${openedAtMs}`);
}

export function overrideChangeKey(outputGuid: string, changedAtMs: number, desired: unknown): string {
  return hash(`override_change:${outputGuid}:${changedAtMs}:${JSON.stringify(desired)}`);
}

export function overrideCloseKey(outputGuid: string, closedAtMs: number): string {
  return hash(`override_close:${outputGuid}:${closedAtMs}`);
}

export function modeFlipKey(deviceId: string, atMs: number, mode: string): string {
  return hash(`mode_flip:${deviceId}:${atMs}:${mode}`);
}

/** Measurements dedupe on the sensor's OWN `time`, strictly-greater than the last seen —
 * never on value (two consecutive readings can legitimately be identical). bootTime scopes
 * the key so a reboot's clock reset can't collide with a pre-reboot reading at the same ms. */
export function measurementKey(inputName: string, ownTimeMs: number, bootTime: string): string {
  return hash(`measurement:${inputName}:${bootTime}:${ownTimeMs}`);
}

/** Reboot/offline/online barriers key on bootTime (or gap boundary), not wall-clock poll
 * time, so the same barrier detected twice (e.g. two polls either side of a restart) dedupes. */
export function rebootKey(mac: string, bootTime: string): string {
  return hash(`device_reboot:${mac}:${bootTime}`);
}

export function offlineKey(deviceId: string, lastSeenAtMs: number): string {
  return hash(`device_offline:${deviceId}:${lastSeenAtMs}`);
}

export function onlineKey(deviceId: string, resumedAtMs: number): string {
  return hash(`device_online:${deviceId}:${resumedAtMs}`);
}

/**
 * Thin this phase (docs/PLAN.md): the overrides doc already gives delivered/pending
 * directly via `reported`/`desired` — derive.ts reads that straight through when it emits
 * override_open/override_change. This module exists for the one thing that needs a later
 * row to update an earlier one: flipping a `pending` override_open to delivered once
 * `reported` catches `desired`, WITHOUT emitting a second event for it (CLAUDE.md).
 */
import { query } from "../db.js";

/**
 * Finds the still-pending override_open row for this output (if any) and flips its
 * `pending` flag to false now that the device has caught up. No-op if none is pending —
 * this is a status update on an existing row, never a new LedgerEvent.
 */
export async function markOverrideDelivered(deviceId: string, outputGuid: string): Promise<void> {
  await query(
    `UPDATE "LedgerEvent"
     SET "pending" = false
     WHERE "deviceId" = $1
       AND "outputGuid" = $2
       AND "type" = 'override_open'
       AND "pending" = true`,
    [deviceId, outputGuid]
  );
}

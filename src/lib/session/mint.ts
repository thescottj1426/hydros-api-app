/**
 * The one piece that must be correct, not fast: the 5/hour mint budget is enforced in SQL
 * (never in-memory — memory resets on restart, exactly when minting is most likely), and a
 * 404 from the poll endpoint NEVER triggers a mint (404 = device offline or session lapsed,
 * not a mint signal — see CLAUDE.md "API etiquette").
 */
import { mintSession, type Session } from "../../hydros.js";
import { query, queryOne } from "../db.js";
import { loadActiveSession, storeSession } from "./store.js";

const MINTS_PER_HOUR = 5;
const RENEWAL_MARGIN_MS = 30 * 60 * 1000;

async function mintCountLastHour(deviceId: string): Promise<number> {
  const row = await queryOne<{ count: string }>(
    `SELECT count(*) FROM "MintAttempt"
     WHERE "deviceId" = $1 AND "attemptedAt" > now() - interval '1 hour'`,
    [deviceId]
  );
  return Number(row?.count ?? 0);
}

async function recordAttempt(deviceId: string, succeeded: boolean): Promise<void> {
  await query(
    `INSERT INTO "MintAttempt" ("deviceId", "succeeded") VALUES ($1, $2)`,
    [deviceId, succeeded]
  );
}

/** Mints a new session, recording the attempt either way. Throws if the hourly budget is
 * exhausted or the mint call itself fails — callers decide how to react (keep polling the
 * old session, back off, etc). Never call this speculatively. */
async function mintAndRecord(deviceId: string): Promise<Session> {
  const used = await mintCountLastHour(deviceId);
  if (used >= MINTS_PER_HOUR) {
    throw new Error(`mint budget exhausted: ${used}/${MINTS_PER_HOUR} in the last hour`);
  }
  try {
    const session = await mintSession();
    await recordAttempt(deviceId, true);
    await storeSession(deviceId, session);
    return session;
  } catch (err) {
    await recordAttempt(deviceId, false);
    throw err;
  }
}

/**
 * Returns a usable session for this poll tick. Only mints when:
 *  - no unexpired session is stored at all (cold start), or
 *  - the stored session is inside its renewal margin (T-30min) and a fresh mint succeeds.
 * If renewal fails, the caller keeps getting the old (still-valid) session back — the
 * handoff only swaps once a new mint actually succeeds.
 */
export async function getOrRenewSession(deviceId: string): Promise<Session> {
  const active = await loadActiveSession(deviceId);

  if (!active) {
    return mintAndRecord(deviceId);
  }

  const withinRenewalMargin = active.expiresAt - Date.now() <= RENEWAL_MARGIN_MS;
  if (!withinRenewalMargin) {
    return active;
  }

  try {
    return await mintAndRecord(deviceId);
  } catch {
    // Renewal failed (budget exhausted, HYDROS down, etc). Keep polling the old session —
    // it's still valid until its own expiresAt. One retry per tick, not a tight loop.
    return active;
  }
}

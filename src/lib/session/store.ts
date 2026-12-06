/**
 * Encrypted storage for the active PollSession row (AES-256-GCM, matching db/schema.sql's
 * `encryptedPayload` + `iv` + `authTag` + `keyVersion` columns).
 *
 * Renewal is a HANDOFF, not a refresh: callers mint a new session, then swap the stored
 * payload atomically. If the mint fails, the old row is left untouched and keeps being read
 * until it actually expires — see src/lib/session/mint.ts.
 */
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { query, queryOne } from "../db.js";
import type { Session } from "../../hydros.js";

const ALGORITHM = "aes-256-gcm";
const KEY_VERSION = 1;

function encryptionKey(): Buffer {
  const b64 = process.env.ENCRYPTION_KEY;
  if (!b64) throw new Error("Missing ENCRYPTION_KEY in .env");
  const key = Buffer.from(b64, "base64");
  if (key.length !== 32) throw new Error("ENCRYPTION_KEY must decode to 32 bytes");
  return key;
}

function encrypt(plaintext: string): { payload: Buffer; iv: Buffer; authTag: Buffer } {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, encryptionKey(), iv);
  const payload = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { payload, iv, authTag: cipher.getAuthTag() };
}

function decrypt(payload: Buffer, iv: Buffer, authTag: Buffer): string {
  const decipher = createDecipheriv(ALGORITHM, encryptionKey(), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(payload), decipher.final()]).toString("utf8");
}

interface PollSessionRow {
  id: string;
  encryptedPayload: Buffer;
  iv: Buffer;
  authTag: Buffer;
  expiresAt: string;
}

/** The most recent non-expired session for a device, or null if none exists (mint). */
export async function loadActiveSession(deviceId: string): Promise<Session | null> {
  const row = await queryOne<PollSessionRow>(
    `SELECT "id", "encryptedPayload", "iv", "authTag", "expiresAt"
     FROM "PollSession"
     WHERE "deviceId" = $1 AND "expiresAt" > now()
     ORDER BY "expiresAt" DESC
     LIMIT 1`,
    [deviceId]
  );
  if (!row) return null;
  const plaintext = decrypt(row.encryptedPayload, row.iv, row.authTag);
  return JSON.parse(plaintext) as Session;
}

/** Stores a newly minted session as a new row. Old rows are left alone — the handoff
 * reads whichever row has the latest expiresAt, so an old unexpired row is still usable
 * if this insert's caller later decides the new session is bad. */
export async function storeSession(deviceId: string, session: Session): Promise<void> {
  const { payload, iv, authTag } = encrypt(JSON.stringify(session));
  await query(
    `INSERT INTO "PollSession"
       ("deviceId", "encryptedPayload", "iv", "authTag", "keyVersion", "expiresAt")
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [deviceId, payload, iv, authTag, KEY_VERSION, new Date(session.expiresAt)]
  );
}

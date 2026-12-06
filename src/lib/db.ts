import { readFileSync } from "node:fs";
import { Pool, type PoolClient } from "pg";

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

/**
 * Applies db/schema.sql on every boot. Safe to run unconditionally: every statement in it
 * is CREATE TABLE/INDEX IF NOT EXISTS. This is what lets any host (NAS, laptop, CI) stand up
 * a fresh Postgres without a separate migration step or a bind-mounted init script.
 */
export async function applySchema(schemaPath: string): Promise<void> {
  const sql = readFileSync(schemaPath, "utf8");
  await pool.query(sql);
}

export async function query<T = Record<string, unknown>>(
  sql: string,
  params?: unknown[]
): Promise<T[]> {
  const result = await pool.query(sql, params);
  return result.rows as T[];
}

export async function queryOne<T = Record<string, unknown>>(
  sql: string,
  params?: unknown[]
): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows[0] ?? null;
}

/** One poll tick's worth of writes (Snapshot + LedgerEvent rows) commits atomically or not at all. */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

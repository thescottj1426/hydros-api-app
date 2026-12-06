/**
 * HYDROS API service: every call to api.coralvuehydros.com goes through this file.
 *
 * This is the ONLY module that reads HYDROS_PROVIDER_KEY / HYDROS_DEVICE_KEY, so
 * `grep -r HYDROS_PROVIDER_KEY` proves the keys go nowhere else. Server-side only.
 *
 * Rules (see CLAUDE.md):
 *  - Every fetch is `cache: "no-store"`. A cached state response blinds the differ.
 *  - mintSession() WAKES THE DEVICE and is capped at 5/hour. Never call it speculatively,
 *    and never in response to a 404 (404 = device offline OR no session).
 *  - Rate limits are per device, shared with the owner's own HYDROS app.
 */

const BASE_URL = "https://api.coralvuehydros.com";

// ─── Errors ──────────────────────────────────────────────────────────────────

/** Non-2xx from HYDROS. Callers branch on `status` (404 = offline/no session, 429 = rate limited). */
export class HydrosError extends Error {
  constructor(
    public readonly endpoint: string,
    public readonly status: number,
    public readonly body: string
  ) {
    super(`HYDROS ${endpoint} failed: ${status} ${body}`);
    this.name = "HydrosError";
  }
}

// ─── Transport ───────────────────────────────────────────────────────────────

// Read at call time, not import time, so modules that import this can still be built
// or type-checked without secrets present.
function authHeader(): string {
  const providerKey = process.env.HYDROS_PROVIDER_KEY;
  const deviceKey = process.env.HYDROS_DEVICE_KEY;
  if (!providerKey || !deviceKey) {
    throw new Error("Missing HYDROS_PROVIDER_KEY or HYDROS_DEVICE_KEY in .env");
  }
  // NOTE: docs/PLAN.md documents `Bearer {provider}:{device}`. This bare form is what the
  // previous client sent; confirm which one the real device accepts.
  return `${providerKey}:${deviceKey}`;
}

async function request<T>(endpoint: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    ...init,
    cache: "no-store",
    headers: { Authorization: authHeader(), ...init?.headers },
  });
  if (!res.ok) throw new HydrosError(endpoint, res.status, await res.text());
  return res.json() as Promise<T>;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface Session {
  pollUrl: string;
  pollToken: string;
  durationSeconds: number;
  pollIntervalSeconds: number;
  /** Epoch ms. The API returns an ISO string; normalized here. */
  expiresAt: number;
}

// The state document is documented as opaque and "may change with future firmware",
// so these types are deliberately permissive (index signatures, all optional).
export interface StateInput {
  value?: number;
  senseValue?: number;
  probeValue?: number;
  probeRawValue?: number;
  alert?: string;
  /** The reading's own timestamp: back-date measurements and dedupe on this. */
  time?: number;
  [key: string]: unknown;
}

export interface StateOutput {
  /** 0–10000 */
  valueState?: number;
  /** true = manual override, not schedule. The flag this product depends on. */
  override?: boolean;
  alert?: string;
  waiting?: boolean;
  schedule?: string;
  voltageI?: number;
  current?: number;
  powerI?: number;
  [key: string]: unknown;
}

export interface StateDocument {
  collectiveStatus?: string;
  collectiveMaster?: string;
  mode?: string; // "Normal" | "Feed"
  millis?: number;
  time?: string;
  bootTime?: string;
  version?: string;
  configNum?: number;
  /** Keyed by sensor display NAME (not stable across renames). */
  Input?: Record<string, StateInput>;
  /** Keyed by output display NAME (not stable across renames). */
  Output?: Record<string, StateOutput>;
  /** Keyed by module MAC. */
  health?: Record<string, unknown>;
  otaState?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface OverrideEntry {
  name: string;
  desired: number | boolean | string | null;
  /** null = not yet acknowledged by the device. */
  reported: number | boolean | string | null;
}

export interface OverridesDocument {
  status: "delivered" | "pending";
  updatedAt: number;
  /** Keyed by stable output GUID. A cleared override is ABSENT, which is the close signal. */
  overrides: Record<string, OverrideEntry>;
}

export interface OverrideMetadata {
  /** Stable GUID: survives renames. */
  key: string;
  name: string;
  type: "bool" | "level" | "flag" | "mode" | (string & {});
  min?: number;
  max?: number;
  parent?: string;
  commands?: Record<string, { arg?: { min: number; max: number } }>;
}

export type LogPoint = [time: number, value: number, label: string];

export interface LogSeries {
  type: string;
  sensorType: "analog" | "bool" | "enum" | "event" | "unknown";
  points: LogPoint[];
}

export interface LogsResult {
  thingName: string;
  start: number;
  end: number;
  resolution: string;
  resolutionMs: number | null;
  retentionDays: number;
  points: number;
  series: Record<string, LogSeries>;
}

export interface LogSeriesInfo {
  name: string;
  type: string;
  sensorType: LogSeries["sensorType"];
  firstSeen: number;
  lastSeen: number;
}

export type LogResolution = "10m" | "2h" | "1d" | "events";

// ─── Calls ───────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/device/state/session · limit 5/hour.
 * ⚠ WAKES THE DEVICE. Returns a 6h pre-paid session; polling does not extend it.
 * Renew by minting a new one ~30min before expiresAt.
 */
export async function mintSession(): Promise<Session> {
  const raw = await request<Omit<Session, "expiresAt"> & { expiresAt: string }>(
    "/api/v1/device/state/session",
    { method: "POST" }
  );
  return {
    pollUrl: raw.pollUrl,
    pollToken: raw.pollToken,
    durationSeconds: raw.durationSeconds,
    pollIntervalSeconds: raw.pollIntervalSeconds,
    expiresAt: new Date(raw.expiresAt).getTime(),
  };
}

/**
 * GET {session.pollUrl} · limit 10/min · auth is the session's pollToken, not the keys.
 * 401 = token/id mismatch. 404 = auth fine but cache empty (device offline): do NOT mint.
 */
export async function getState(session: Session): Promise<StateDocument> {
  const res = await fetch(session.pollUrl, {
    cache: "no-store",
    headers: { Authorization: `Bearer ${session.pollToken}` },
  });
  if (!res.ok) throw new HydrosError("state poll", res.status, await res.text());
  return res.json() as Promise<StateDocument>;
}

/** GET /api/v1/device/overrides · limit 60/min. GUID-keyed, carries delivered/pending. */
export function getOverrides(): Promise<OverridesDocument> {
  return request("/api/v1/device/overrides");
}

/** GET /api/v1/device/overrides/metadata · limit 10/min. The name↔GUID join. Cache it;
 * refetch only when the state doc's configNum changes. */
export function getOverrideMetadata(): Promise<OverrideMetadata[]> {
  return request("/api/v1/device/overrides/metadata");
}

/** GET /api/v1/device/logs: HYDROS's own stored history (~33 days at 10m resolution). */
export function getLogs(params: {
  start: number;
  end: number;
  resolution?: LogResolution;
  name?: string;
}): Promise<LogsResult> {
  const qs = new URLSearchParams({ start: String(params.start), end: String(params.end) });
  if (params.resolution) qs.set("resolution", params.resolution);
  if (params.name) qs.set("name", params.name);
  return request(`/api/v1/device/logs?${qs}`);
}

/** GET /api/v1/device/logs/series: which series exist and their time span. */
export function listLogSeries(params?: {
  resolution?: LogResolution;
  start?: number;
  end?: number;
}): Promise<{ thingName: string; series: LogSeriesInfo[] }> {
  const qs = new URLSearchParams();
  if (params?.resolution) qs.set("resolution", params.resolution);
  if (params?.start) qs.set("start", String(params.start));
  if (params?.end) qs.set("end", String(params.end));
  const query = qs.toString();
  return request(`/api/v1/device/logs/series${query ? `?${query}` : ""}`);
}

/** Everything above, as one object: `import { hydros } from "./hydros"; await hydros.getOverrides()`. */
export const hydros = {
  mintSession,
  getState,
  getOverrides,
  getOverrideMetadata,
  getLogs,
  listLogSeries,
};

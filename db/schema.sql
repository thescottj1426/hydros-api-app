-- HYDROS Ledger schema. Applied automatically the FIRST time the Postgres container starts
-- (mounted into /docker-entrypoint-initdb.d). After that, apply changes by hand.
-- Quoted PascalCase tables, camelCase columns.

CREATE TABLE IF NOT EXISTS "Device" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "thingName" text NOT NULL UNIQUE,          -- from HYDROS, never derived from a key
  "name" text,
  "overrideMetadata" jsonb,                  -- cached; refresh only when configNum changes
  "configNum" integer,
  "lastPollAt" timestamptz,                  -- heartbeat: last successful poll of either loop
  "lastPollOk" boolean,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);

-- pollUrl + pollToken sealed together as ONE payload under ONE iv (AES-256-GCM).
-- Stored so a worker restart reuses the live session instead of minting (which wakes
-- the device and is capped at 5/hour).
CREATE TABLE IF NOT EXISTS "PollSession" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "deviceId" uuid NOT NULL REFERENCES "Device"("id") ON DELETE CASCADE,
  "encryptedPayload" bytea NOT NULL,
  "iv" bytea NOT NULL,
  "authTag" bytea NOT NULL,
  "keyVersion" integer NOT NULL DEFAULT 1,
  "mintedAt" timestamptz NOT NULL DEFAULT now(),
  "expiresAt" timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS "PollSession_deviceId_expiresAt_idx"
  ON "PollSession" ("deviceId", "expiresAt" DESC);

-- One row per mint attempt: the 5/hour budget is a SQL count, not a memory counter
-- (memory resets on restart, exactly when minting is most likely).
CREATE TABLE IF NOT EXISTS "MintAttempt" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "deviceId" uuid NOT NULL REFERENCES "Device"("id") ON DELETE CASCADE,
  "attemptedAt" timestamptz NOT NULL DEFAULT now(),
  "succeeded" boolean NOT NULL
);
CREATE INDEX IF NOT EXISTS "MintAttempt_deviceId_attemptedAt_idx"
  ON "MintAttempt" ("deviceId", "attemptedAt" DESC);

-- Raw polled state. Deduped by content hash. Pruned after 14 days except rows events point at.
CREATE TABLE IF NOT EXISTS "Snapshot" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "deviceId" uuid NOT NULL REFERENCES "Device"("id") ON DELETE CASCADE,
  "polledAt" timestamptz NOT NULL,
  "contentHash" text NOT NULL,
  "state" jsonb,
  "overrides" jsonb,
  UNIQUE ("deviceId", "contentHash")
);
CREATE INDEX IF NOT EXISTS "Snapshot_deviceId_polledAt_idx"
  ON "Snapshot" ("deviceId", "polledAt" DESC);

-- The product. Derived events: permanent, append-only. Open/close are two rows joined by
-- correlationId, never one row mutated.
CREATE TABLE IF NOT EXISTS "LedgerEvent" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "deviceId" uuid NOT NULL REFERENCES "Device"("id") ON DELETE CASCADE,
  "type" text NOT NULL,
  "source" text NOT NULL DEFAULT 'ledger',   -- 'ledger' (derived) | 'hydros' (device event log)
  "dedupeKey" text NOT NULL,
  "correlationId" text,
  "outputGuid" text,                          -- identity
  "outputName" text,                          -- label at that moment
  "inputName" text,
  "occurredAt" timestamptz NOT NULL,
  "payload" jsonb NOT NULL,
  "pending" boolean NOT NULL DEFAULT false,
  "inferredAfterGap" boolean NOT NULL DEFAULT false,
  "durationPrecisionMs" integer,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("deviceId", "dedupeKey")
);
CREATE INDEX IF NOT EXISTS "LedgerEvent_deviceId_occurredAt_idx"
  ON "LedgerEvent" ("deviceId", "occurredAt" DESC);
CREATE INDEX IF NOT EXISTS "LedgerEvent_correlationId_idx"
  ON "LedgerEvent" ("correlationId");
CREATE INDEX IF NOT EXISTS "LedgerEvent_payload_idx"
  ON "LedgerEvent" USING gin ("payload");     -- explorer filters

-- The "why": attached by a person, never derived.
CREATE TABLE IF NOT EXISTS "EventNote" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "eventId" uuid NOT NULL REFERENCES "LedgerEvent"("id") ON DELETE CASCADE,
  "body" text NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);

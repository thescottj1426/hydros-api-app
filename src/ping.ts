/**
 * First contact with the real device. Read-only and does NOT mint a session (minting
 * wakes the device). Makes 2 calls: overrides + metadata.
 *
 *   npm run ping
 */
import { getOverrideMetadata, getOverrides, HydrosError } from "./hydros.js";

try {
  const overrides = await getOverrides();
  const active = Object.values(overrides.overrides);
  console.log(`✓ auth works. Overrides status: ${overrides.status}, ${active.length} active`);
  for (const o of active) console.log(`   • ${o.name}: desired=${o.desired} reported=${o.reported}`);

  const meta = await getOverrideMetadata();
  console.log(`✓ metadata: ${meta.length} controllable outputs/channels`);
  for (const m of meta) console.log(`   • ${m.name} (${m.type}) ${m.key}`);
} catch (err) {
  if (err instanceof HydrosError && err.status === 401) {
    console.error("✗ 401: auth rejected. Try the `Bearer ` prefix in authHeader() in src/hydros.ts.");
  } else {
    console.error("✗", err);
  }
  process.exit(1);
}

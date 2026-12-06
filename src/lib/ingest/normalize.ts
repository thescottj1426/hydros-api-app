/**
 * Name <-> GUID resolution for Outputs. The state doc keys Output by display NAME; the
 * overrides doc and metadata key by stable GUID (survives renames — the name does not).
 *
 * Diffing the state doc by name fabricates a phantom close+open pair on every rename,
 * permanently, in an append-only log. Always resolve to GUID space first.
 */
import type { OverrideMetadata } from "../../hydros.js";

export interface OutputIdentity {
  guid: string;
  name: string;
}

/** name -> GUID, built fresh from metadata each poll (metadata itself is cached by the
 * caller and only refetched when configNum changes). Channel entries (key like
 * "<guid>:manualFlowRate") are included as-is — they're a separate addressable entity. */
export function buildNameIndex(metadata: OverrideMetadata[]): Map<string, OutputIdentity> {
  const byName = new Map<string, OutputIdentity>();
  for (const m of metadata) {
    byName.set(m.name, { guid: m.key, name: m.name });
  }
  return byName;
}

/** GUID -> name, for resolving the overrides doc's identities back to a label. */
export function buildGuidIndex(metadata: OverrideMetadata[]): Map<string, OutputIdentity> {
  const byGuid = new Map<string, OutputIdentity>();
  for (const m of metadata) {
    byGuid.set(m.key, { guid: m.key, name: m.name });
  }
  return byGuid;
}

/**
 * Resolves a state-doc Output name to its stable identity. Returns null when the name
 * isn't in the current metadata — this is `unresolved`, not a close: CLAUDE.md requires
 * emitting nothing and refetching metadata, never deriving a close from a missing key on
 * the state doc specifically (the overrides doc is the one place absence IS the close
 * signal — see derive.ts).
 */
export function resolveOutputName(
  name: string,
  nameIndex: Map<string, OutputIdentity>
): OutputIdentity | null {
  return nameIndex.get(name) ?? null;
}

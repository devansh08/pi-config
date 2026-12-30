import { createHash } from "node:crypto";
import type { SandboxConfig, SandboxMount } from "./schema.ts";

/**
 * Compute a normalized hash of the effective sandbox policy.
 * This hash changes when mount sources/targets, network setting, or namespace settings change,
 * but NOT when formatting/whitespace changes in the JSON file.
 *
 * The legacy `namespaces.pid` field is deliberately excluded: PID namespace
 * isolation is unconditional, so a legacy config with `pid: true` and an
 * equivalent current-format config (without `pid`) must hash identically.
 */
export function computeConfigHash(config: SandboxConfig): string {
  // Normalize mounts deterministically (sorted by target for stable ordering)
  const normalizedMounts = config.mounts
    .map(normalizeMountForHash)
    .sort((a, b) => a.target.localeCompare(b.target));

  const payload = JSON.stringify({
    v: config.version,
    mounts: normalizedMounts,
    network: config.network,
    namespaces: {
      user: config.namespaces.user,
      ipc: config.namespaces.ipc,
      uts: config.namespaces.uts,
    },
  });

  return createHash("sha256").update(payload).digest("hex");
}

function normalizeMountForHash(m: SandboxMount): { type: string; target: string; source?: string } {
  switch (m.type) {
    case "ro-bind":
      return { type: m.type, source: m.source, target: m.target };
    case "session-tmp":
      // Normalize to symbolic entry — the actual temp dir path is transient
      return { type: m.type, target: m.target };
    case "tmpfs":
      return { type: m.type, target: m.target, source: undefined };
  }
}

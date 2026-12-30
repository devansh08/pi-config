/**
 * Tests for config hashing stability and sensitivity.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { computeConfigHash } from "../config/hash.ts";
import type { SandboxConfig } from "../config/schema.ts";

function makeConfig(overrides?: Partial<SandboxConfig>): SandboxConfig {
  return {
    version: 1,
    mounts: [
      { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
      { type: "ro-bind", source: "/usr/lib", target: "/usr/lib" },
      { type: "session-tmp", target: "/tmp" },
    ],
    network: false,
    namespaces: { user: true, ipc: true, uts: true },
    ...overrides,
  };
}

describe("computeConfigHash", () => {
  it("produces a stable hash for the same config", () => {
    const cfg = makeConfig();
    const h1 = computeConfigHash(cfg);
    const h2 = computeConfigHash(cfg);
    assert.equal(h1, h2);
  });

  it("produces a hex string of consistent length (SHA-256 = 64 hex chars)", () => {
    const cfg = makeConfig();
    const hash = computeConfigHash(cfg);
    assert.match(hash, /^[a-f0-9]{64}$/);
  });

  it("changes when a mount source changes", () => {
    const cfg1 = makeConfig();
    const cfg2 = makeConfig({
      mounts: [
        ...cfg1.mounts.slice(0, 1),
        { type: "ro-bind", source: "/usr/local/bin", target: "/usr/local/bin" },
        cfg1.mounts[2],
      ],
    });
    assert.notEqual(computeConfigHash(cfg1), computeConfigHash(cfg2));
  });

  it("changes when a mount target changes", () => {
    const cfg1 = makeConfig();
    const cfg2 = makeConfig({
      mounts: [
        ...cfg1.mounts.slice(0, 1),
        { type: "ro-bind", source: "/usr/bin", target: "/usr/bin2" },
        ...cfg1.mounts.slice(2),
      ],
    });
    assert.notEqual(computeConfigHash(cfg1), computeConfigHash(cfg2));
  });

  it("is unaffected by mount ordering in the JSON (normalized by target)", () => {
    const cfg1 = makeConfig();
    const cfg2 = makeConfig({
      mounts: [...cfg1.mounts.slice(1), cfg1.mounts[0]], // swapped order
    });
    // Hashes should match because normalization sorts by target
    assert.equal(computeConfigHash(cfg1), computeConfigHash(cfg2));
  });

  it("changes when namespace settings change", () => {
    const cfg1 = makeConfig();
    const cfg2 = makeConfig({ namespaces: { ...cfg1.namespaces, user: false } });
    assert.notEqual(computeConfigHash(cfg1), computeConfigHash(cfg2));
  });

  it("is stable across object copies (formatting independence)", () => {
    const cfg = makeConfig();
    assert.equal(computeConfigHash(cfg), computeConfigHash({ ...cfg }));
  });

  it("ignores the legacy pid namespace setting", () => {
    // A legacy config with pid: true must hash identically to an equivalent
    // current-format config without pid — PID isolation is unconditional.
    const cfg = makeConfig();
    const legacy = { ...cfg, namespaces: { ...cfg.namespaces, pid: true } } as SandboxConfig;
    assert.equal(computeConfigHash(cfg), computeConfigHash(legacy));
  });
});

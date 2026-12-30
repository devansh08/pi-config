/**
 * Tests for full-config validation, with focus on backward compatibility
 * of the legacy `namespaces.pid` setting.
 *
 * PID namespace isolation is unconditional:
 *  - pid absent → accepted (current format)
 *  - pid: true  → accepted as a redundant legacy setting
 *  - pid: false → rejected with an explanatory error
 *  - any other value → rejected as invalid
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { validateConfig } from "../config/schema.ts";

function baseConfig(): Record<string, unknown> {
  return {
    version: 1,
    mounts: [{ type: "ro-bind", source: "/usr/bin", target: "/usr/bin" }],
    network: false,
    namespaces: { user: true, ipc: true, uts: true },
  };
}

describe("validateConfig — legacy pid namespace handling", () => {
  it("accepts a config without the pid setting", () => {
    assert.equal(validateConfig(baseConfig()), null);
  });

  it("accepts a legacy config with pid: true (redundant but harmless)", () => {
    const cfg = baseConfig();
    (cfg.namespaces as Record<string, unknown>).pid = true;
    assert.equal(validateConfig(cfg), null);
  });

  it("rejects a legacy config with pid: false", () => {
    const cfg = baseConfig();
    (cfg.namespaces as Record<string, unknown>).pid = false;
    const err = validateConfig(cfg);
    assert.ok(typeof err === "string", "expected a validation error");
    // The error must explain that PID isolation is mandatory / cannot be disabled
    assert.match(err!, /pid/i);
    assert.match(err!, /(mandatory|cannot be disabled|no longer)/i);
  });

  it("rejects pid: false even alongside otherwise valid settings", () => {
    const cfg = baseConfig();
    (cfg.namespaces as Record<string, unknown>).pid = false;
    // All other namespace settings are valid booleans — pid: false must still fail
    const err = validateConfig(cfg);
    assert.ok(typeof err === "string");
  });

  it("rejects non-boolean legacy pid values", () => {
    for (const value of ["true", "false", 1, 0, null, undefined, {}, []]) {
      const cfg = baseConfig();
      if (value === undefined) {
        // undefined is indistinguishable from absent in JSON — skip explicit set
        continue;
      }
      (cfg.namespaces as Record<string, unknown>).pid = value;
      const err = validateConfig(cfg);
      assert.ok(typeof err === "string", `expected rejection for pid=${JSON.stringify(value)}`);
    }
  });

  it("accepts configs where pid is absent regardless of other namespace values", () => {
    const cfg = baseConfig();
    (cfg.namespaces as Record<string, unknown>).user = false;
    assert.equal(validateConfig(cfg), null);
  });
});

describe("validateConfig — remaining namespace settings unchanged", () => {
  it("requires user, ipc and uts to be booleans", () => {
    for (const key of ["user", "ipc", "uts"]) {
      const cfg = baseConfig();
      delete (cfg.namespaces as Record<string, unknown>)[key];
      assert.ok(typeof validateConfig(cfg) === "string", `${key} missing should fail`);

      const cfg2 = baseConfig();
      (cfg2.namespaces as Record<string, unknown>)[key] = "yes";
      assert.ok(typeof validateConfig(cfg2) === "string", `${key} non-boolean should fail`);
    }
  });

  it("accepts user/ipc/uts set to false", () => {
    const cfg = baseConfig();
    (cfg.namespaces as Record<string, unknown>).user = false;
    (cfg.namespaces as Record<string, unknown>).ipc = false;
    (cfg.namespaces as Record<string, unknown>).uts = false;
    assert.equal(validateConfig(cfg), null);
  });

  it("rejects missing or non-object namespaces", () => {
    const cfg = baseConfig();
    delete cfg.namespaces;
    assert.ok(typeof validateConfig(cfg) === "string");

    const cfg2 = baseConfig();
    cfg2.namespaces = "yes";
    assert.ok(typeof validateConfig(cfg2) === "string");
  });
});

describe("validateConfig — other validation rules unchanged", () => {
  it("rejects unsupported versions", () => {
    const cfg = baseConfig();
    cfg.version = 2;
    assert.ok(typeof validateConfig(cfg) === "string");
  });

  it("rejects network: true", () => {
    const cfg = baseConfig();
    cfg.network = true;
    assert.ok(typeof validateConfig(cfg) === "string");
  });

  it("rejects non-array mounts", () => {
    const cfg = baseConfig();
    cfg.mounts = "nope";
    assert.ok(typeof validateConfig(cfg) === "string");
  });

  it("accepts a full legacy config with all namespace flags true", () => {
    const cfg = {
      version: 1,
      mounts: [
        { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
        { type: "session-tmp", target: "/tmp" },
      ],
      network: false,
      namespaces: { user: true, pid: true, ipc: true, uts: true },
    };
    assert.equal(validateConfig(cfg), null);
  });
});
// ── Protected mount sources (enforced denylist) ─────────────────────────────

import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("validateConfig — protected mount sources (enforced denylist)", () => {
  function cfgWithSource(source: string): Record<string, unknown> {
    return {
      version: 1,
      mounts: [{ type: "ro-bind", source, target: "/mnt" }],
      network: false,
      namespaces: { user: true, ipc: true, uts: true },
    };
  }

  it("rejects ro-bind of protected host paths (and their subpaths)", () => {
    for (const src of ["/proc", "/proc/sys", "/run", "/sys", "/dev", "/dev/shm"]) {
      const err = validateConfig(cfgWithSource(src));
      assert.ok(typeof err === "string", `expected rejection for source ${src}`);
      assert.match(err!, /protected host path/);
    }
  });

  it("rejects a symlink that resolves to a protected path (alias evasion)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-deny-symlink-"));
    try {
      const link = join(dir, "proc-alias");
      symlinkSync("/proc", link);
      const err = validateConfig(cfgWithSource(link));
      assert.ok(typeof err === "string", "symlink to /proc must be rejected after canonicalization");
      assert.match(err!, /protected host path/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows ordinary paths, including /home (selective mounts are intended)", () => {
    for (const src of ["/usr", "/usr/bin", "/home", "/tmp", "/var/tmp"]) {
      assert.equal(validateConfig(cfgWithSource(src)), null, `expected ${src} to be allowed`);
    }
  });
});

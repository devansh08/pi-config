/**
 * Tests for Bubblewrap argument construction.
 *
 * Focus: PID namespace isolation is unconditional — `--unshare-pid` must be
 * present exactly once in every invocation, regardless of configuration,
 * and no legacy config value (including pid: false) can disable it.
 *
 * Additional coverage for the unified mount plan: the dedicated workspace
 * read/write bind, legacy self-bind compatibility, conflict rejection, mount
 * ordering, and workspace-parent protection (see manager/mount-plan.ts).
 */

import { describe, it, after } from "node:test";
import { strict as assert } from "node:assert";
import {
  buildBubblewrapArgs,
  resolveCommandLauncherPath,
  launcherArchSuffix,
} from "../manager/sandbox-builder.ts";
import { buildMountPlan, renderMountPlanArgs } from "../manager/mount-plan.ts";
import { SECCOMP_FILTER_FD, buildHostCommandIsolationFilter } from "../seccomp/filter.ts";
import type { SandboxConfig } from "../config/schema.ts";
import type { WorkspaceIdentity } from "../workspace/identity.ts";
import { mkdtempSync, mkdirSync, statSync, realpathSync, rmSync, lstatSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

function makeConfig(nsOverrides?: Partial<SandboxConfig["namespaces"]>): SandboxConfig {
  return {
    version: 1,
    mounts: [
      { type: "tmpfs", target: "/cache" },
      { type: "session-tmp", target: "/tmp" },
    ],
    network: false,
    namespaces: { user: true, ipc: true, uts: true, ...nsOverrides },
  };
}

// The launcher mount and the command filter are required parameters; use the
// real resolved binary and a real compiled filter so the builder's validation
// passes. Negative cases below override them explicitly.
const REAL_LAUNCHER = resolveCommandLauncherPath();
const REAL_FILTER_B64 = buildHostCommandIsolationFilter().toString("base64");

function build(config: SandboxConfig): string[] {
  return buildBubblewrapArgs(
    config,
    "/home/user/project",
    "/tmp/pi-bwrap-test",
    "/opt/server.mjs",
    "/usr/bin/node",
    REAL_LAUNCHER,
    REAL_FILTER_B64,
    "testhash",
    1,
  );
}

function countOccurrences(args: string[], flag: string): number {
  return args.filter((a) => a === flag).length;
}

describe("buildBubblewrapArgs — unconditional PID isolation", () => {
  it("always includes --unshare-pid", () => {
    const args = build(makeConfig());
    assert.ok(args.includes("--unshare-pid"));
  });

  it("includes --unshare-pid exactly once", () => {
    const args = build(makeConfig());
    assert.equal(countOccurrences(args, "--unshare-pid"), 1);
  });

  it("includes --unshare-pid even when all configurable namespaces are disabled", () => {
    const args = build(makeConfig({ user: false, ipc: false, uts: false }));
    assert.equal(countOccurrences(args, "--unshare-pid"), 1);
  });

  it("cannot be disabled by a legacy pid: true config (no duplicate flag)", () => {
    const cfg = makeConfig();
    const legacy = { ...cfg, namespaces: { ...cfg.namespaces, pid: true } } as SandboxConfig;
    const args = build(legacy);
    assert.equal(countOccurrences(args, "--unshare-pid"), 1);
  });

  it("cannot be disabled by a legacy pid: false config (flag still present)", () => {
    // Validation rejects pid: false before startup, but the builder must not
    // honour it even if handed such an object — PID isolation is unconditional.
    const cfg = makeConfig();
    const legacy = { ...cfg, namespaces: { ...cfg.namespaces, pid: false } } as SandboxConfig;
    const args = build(legacy);
    assert.equal(countOccurrences(args, "--unshare-pid"), 1);
  });

  it("places --unshare-pid before the command separator", () => {
    const args = build(makeConfig());
    const sepIdx = args.indexOf("--");
    const pidIdx = args.indexOf("--unshare-pid");
    assert.ok(pidIdx !== -1 && sepIdx !== -1);
    assert.ok(pidIdx < sepIdx, "--unshare-pid must appear before the '--' separator");
  });
});

describe("buildBubblewrapArgs — other namespace flags follow configuration", () => {
  it("adds --unshare-user and --disable-userns when user is true", () => {
    const args = build(makeConfig({ user: true }));
    assert.ok(args.includes("--unshare-user"));
    assert.ok(args.includes("--disable-userns"));
  });

  it("omits user namespace flags when user is false", () => {
    const args = build(makeConfig({ user: false }));
    assert.ok(!args.includes("--unshare-user"));
    assert.ok(!args.includes("--disable-userns"));
  });

  it("adds --unshare-ipc only when ipc is true", () => {
    assert.ok(build(makeConfig({ ipc: true })).includes("--unshare-ipc"));
    assert.ok(!build(makeConfig({ ipc: false })).includes("--unshare-ipc"));
  });

  it("adds --unshare-uts only when uts is true", () => {
    assert.ok(build(makeConfig({ uts: true })).includes("--unshare-uts"));
    assert.ok(!build(makeConfig({ uts: false })).includes("--unshare-uts"));
  });

  it("always unshares the network namespace (V1 behaviour)", () => {
    const args = build(makeConfig());
    assert.equal(countOccurrences(args, "--unshare-net"), 1);
  });

  it("still drops all capabilities", () => {
    const args = build(makeConfig());
    const capDropIdx = args.indexOf("--cap-drop");
    assert.ok(capDropIdx !== -1);
    assert.equal(args[capDropIdx + 1], "ALL");
  });
});

describe("buildBubblewrapArgs — mandatory seccomp filter", () => {
  it("always includes --seccomp with the manager's filter fd", () => {
    const args = build(makeConfig());
    const seccompIdx = args.indexOf("--seccomp");
    assert.ok(seccompIdx !== -1, "--seccomp must always be present");
    assert.equal(args[seccompIdx + 1], String(SECCOMP_FILTER_FD));
  });

  it("includes --seccomp exactly once", () => {
    const args = build(makeConfig());
    assert.equal(countOccurrences(args, "--seccomp"), 1);
  });

  it("cannot be disabled by any configuration value", () => {
    // seccomp is not part of the config schema; even a config with every
    // option disabled must still get the filter.
    const args = build(makeConfig({ user: false, ipc: false, uts: false }));
    assert.ok(args.includes("--seccomp"));
  });

  it("places --seccomp before the command separator", () => {
    const args = build(makeConfig());
    const sepIdx = args.indexOf("--");
    const seccompIdx = args.indexOf("--seccomp");
    assert.ok(seccompIdx !== -1 && sepIdx !== -1);
    assert.ok(seccompIdx < sepIdx, "--seccomp must appear before the '--' separator");
  });
});

describe("buildBubblewrapArgs — command launcher mount", () => {
  it("mounts the launcher read-only at /opt/pi-bwrap/command-launcher", () => {
    const args = build(makeConfig());
    const idx = args.indexOf("--ro-bind");
    // Find the ro-bind whose target is the launcher path.
    let found = -1;
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === "--ro-bind" && args[i + 2] === "/opt/pi-bwrap/command-launcher") {
        found = i;
        break;
      }
    }
    assert.ok(found !== -1, "launcher must be ro-bound into the sandbox");
    assert.equal(args[found + 1], REAL_LAUNCHER, "launcher source must be the resolved binary");
  });

  it("places the launcher mount before the command separator", () => {
    const args = build(makeConfig());
    const sepIdx = args.indexOf("--");
    const launcherIdx = args.indexOf("/opt/pi-bwrap/command-launcher");
    assert.ok(launcherIdx !== -1 && sepIdx !== -1);
    assert.ok(launcherIdx < sepIdx, "launcher mount must appear before the '--' separator");
  });

  it("fails closed when the launcher binary is missing", () => {
    assert.throws(
      () =>
        buildBubblewrapArgs(
          makeConfig(),
          "/home/user/project",
          "/tmp/pi-bwrap-test",
          "/opt/server.mjs",
          "/usr/bin/node",
          "/nonexistent/command-launcher",
          REAL_FILTER_B64,
          "testhash",
          1,
        ),
      /command launcher binary not found/i,
    );
  });
});

describe("buildBubblewrapArgs — command-isolation filter delivery", () => {
  it("passes the compiled filter to the server via SANDBOX_COMMAND_FILTER_B64", () => {
    const args = build(makeConfig());
    const idx = args.indexOf("--setenv");
    let found = -1;
    for (let i = 0; i < args.length - 2; i++) {
      if (args[i] === "--setenv" && args[i + 1] === "SANDBOX_COMMAND_FILTER_B64") {
        found = i;
        break;
      }
    }
    assert.ok(found !== -1, "the filter must be delivered through the startup channel");
    assert.equal(args[found + 2], REAL_FILTER_B64);
  });

  it("fails closed on an empty command filter", () => {
    assert.throws(
      () =>
        buildBubblewrapArgs(
          makeConfig(),
          "/home/user/project",
          "/tmp/pi-bwrap-test",
          "/opt/server.mjs",
          "/usr/bin/node",
          REAL_LAUNCHER,
          "",
          "testhash",
          1,
        ),
      /command-isolation filter is missing or invalid/i,
    );
  });

  it("fails closed on a malformed (non-instruction-aligned) command filter", () => {
    // 13 bytes — not a whole number of 8-byte cBPF instructions.
    const malformed = Buffer.alloc(13, 0xab).toString("base64");
    assert.throws(
      () =>
        buildBubblewrapArgs(
          makeConfig(),
          "/home/user/project",
          "/tmp/pi-bwrap-test",
          "/opt/server.mjs",
          "/usr/bin/node",
          REAL_LAUNCHER,
          malformed,
          "testhash",
          1,
        ),
      /command-isolation filter is missing or invalid/i,
    );
  });
});

describe("launcherArchSuffix — architecture mapping", () => {
  it("maps the host architecture to a supported launcher suffix", () => {
    const suffix = launcherArchSuffix();
    assert.ok(["x86_64", "aarch64"].includes(suffix));
    if (process.arch === "x64") assert.equal(suffix, "x86_64");
    if (process.arch === "arm64") assert.equal(suffix, "aarch64");
  });
});
// ── Unified mount plan (workspace read/write bind) ─────────────────
//
// The workspace must live OUTSIDE /tmp (the session /tmp mount is a writable
// ancestor conflict), so scratch workspaces are created under the home
// directory — the same pattern the real-sandbox integration tests use. These
// tests inspect the generated plan/argv; they do not spawn Bubblewrap.

const planScratchDirs: string[] = [];

function makePlanScratch(): string {
  const dir = mkdtempSync(join(homedir(), ".pi-bwrap-plan-"));
  planScratchDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of planScratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

/** Build a WorkspaceIdentity for a real directory (sync, like the builder). */
function workspaceIdentityOf(dir: string): WorkspaceIdentity {
  const real = realpathSync(dir);
  const st = statSync(real);
  return { path: real, dev: st.dev, ino: st.ino };
}

function planConfig(mounts: SandboxConfig["mounts"]): SandboxConfig {
  return {
    version: 1,
    mounts,
    network: false,
    namespaces: { user: true, ipc: true, uts: true },
  };
}

function makePlan(config: SandboxConfig, workspace: WorkspaceIdentity | null) {
  return buildMountPlan({
    config,
    workspace,
    tempDirectory: "/tmp/pi-bwrap-plan-tmp",
    serverScriptPath: "/opt/server.mjs",
    launcherPath: REAL_LAUNCHER,
  });
}

/** Index of the "--bind <source> <target>" pair whose target is `target`. */
function indexOfBindTarget(args: string[], target: string): number {
  for (let i = 0; i < args.length - 2; i++) {
    if (args[i] === "--bind" && args[i + 2] === target) return i;
  }
  return -1;
}

describe("mount plan — workspace read/write bind", () => {
  it("generates exactly one workspace bind with source == target == canonical path", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const plan = makePlan(planConfig([]), ws);
    assert.deepEqual(plan.workspaceMount, { source: ws.path, target: ws.path });
    const wsBinds = plan.ops.filter((op) => op.kind === "bind" && op.source === ws.path);
    assert.equal(wsBinds.length, 1);
    assert.equal((wsBinds[0] as { target: string }).target, ws.path);
  });

  it("never mounts the workspace read-only and never mounts it twice", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const plan = makePlan(planConfig([]), ws);
    const roOnWs = plan.ops.filter(
      (op) => op.kind === "ro-bind" && (op.source === ws.path || op.target === ws.path),
    );
    assert.equal(roOnWs.length, 0, "the workspace must not be read-only mounted");
    const allWsBinds = plan.ops.filter(
      (op) => op.kind === "bind" && (op.source === ws.path || op.target === ws.path),
    );
    assert.equal(allWsBinds.length, 1, "the workspace must be mounted exactly once");
  });

  it("does not depend on the per-command cwd (projectPath is irrelevant to the bind)", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const args1 = buildBubblewrapArgs(
      planConfig([]), "/some/other/project", "/tmp/pi-bwrap-plan-tmp", "/opt/server.mjs",
      "/usr/bin/node", REAL_LAUNCHER, REAL_FILTER_B64, "h", 1, ws,
    );
    const args2 = buildBubblewrapArgs(
      planConfig([]), "/yet/another/project", "/tmp/pi-bwrap-plan-tmp", "/opt/server.mjs",
      "/usr/bin/node", REAL_LAUNCHER, REAL_FILTER_B64, "h", 1, ws,
    );
    const i1 = indexOfBindTarget(args1, ws.path);
    const i2 = indexOfBindTarget(args2, ws.path);
    assert.ok(i1 !== -1 && i2 !== -1, "the workspace bind must be present");
    assert.deepEqual(args1.slice(i1, i1 + 3), ["--bind", ws.path, ws.path]);
    assert.deepEqual(args2.slice(i2, i2 + 3), ["--bind", ws.path, ws.path]);
  });

  it("generates no workspace bind when no workspace is established (transitional state)", () => {
    const plan = makePlan(planConfig([]), null);
    assert.equal(plan.workspaceMount, null);
    assert.equal(plan.syntheticReadOnlyRoot, null);
  });
});

describe("mount plan — legacy workspace self-bind compatibility", () => {
  it("omits the recognized legacy self-bind and keeps unrelated read-only mounts", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const plan = makePlan(
      planConfig([
        { type: "ro-bind", source: ws.path, target: ws.path },
        { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
      ]),
      ws,
    );
    assert.equal(plan.legacySelfBindsOmitted, 1);
    assert.equal(
      plan.ops.filter((op) => op.kind === "ro-bind" && op.source === ws.path && op.target === ws.path)
        .length,
      0,
      "the legacy self-bind must be omitted",
    );
    assert.ok(
      plan.ops.some((op) => op.kind === "ro-bind" && op.source === "/usr/bin" && op.target === "/usr/bin"),
      "unrelated read-only mounts must be preserved",
    );
    assert.equal(plan.ops.filter((op) => op.kind === "bind" && op.source === ws.path).length, 1);
  });

  it("never produces both a read-only and a read/write mount for the workspace", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const plan = makePlan(planConfig([{ type: "ro-bind", source: ws.path, target: ws.path }]), ws);
    const roOnWs = plan.ops.filter(
      (op) => op.kind === "ro-bind" && (op.source === ws.path || op.target === ws.path),
    );
    const rwOnWs = plan.ops.filter(
      (op) => op.kind === "bind" && (op.source === ws.path || op.target === ws.path),
    );
    assert.equal(roOnWs.length, 0);
    assert.equal(rwOnWs.length, 1);
  });

  it("rejects a conflicting mount that targets the workspace root", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    assert.throws(
      () => makePlan(planConfig([{ type: "tmpfs", target: ws.path }]), ws),
      /workspace root|Conflicting mount/,
    );
    assert.throws(
      () => makePlan(planConfig([{ type: "ro-bind", source: "/usr/bin", target: ws.path }]), ws),
      /workspace root|Conflicting mount/,
    );
  });
});

describe("mount plan — ordering", () => {
  it("processes a read-only ancestor before the workspace and nested mounts after it", () => {
    const base = makePlanScratch();
    const wsDir = join(base, "proj");
    const childDir = join(wsDir, "child");
    mkdirSync(childDir, { recursive: true });
    const ws = workspaceIdentityOf(wsDir);
    const plan = makePlan(
      planConfig([
        // Containing read-only mount: target is a strict ancestor of the
        // workspace; its source (base) contains the workspace (base/proj).
        { type: "ro-bind", source: base, target: base },
        // Nested read-only mount inside the workspace; destination exists.
        { type: "ro-bind", source: childDir, target: join(ws.path, "child") },
      ]),
      ws,
    );
    const idx = (pred: (op: (typeof plan.ops)[number]) => boolean) => plan.ops.findIndex(pred);
    const containingIdx = idx((op) => op.kind === "ro-bind" && op.target === base);
    const wsBindIdx = idx((op) => op.kind === "bind" && op.source === ws.path);
    const nestedIdx = idx((op) => op.kind === "ro-bind" && op.target === join(ws.path, "child"));
    assert.ok(containingIdx !== -1 && wsBindIdx !== -1 && nestedIdx !== -1, "all mounts present");
    assert.ok(containingIdx < wsBindIdx, "read-only ancestor must precede the workspace bind");
    assert.ok(wsBindIdx < nestedIdx, "nested read-only mount must follow the workspace bind");
  });

  it("rejects same-target conflicts with the workspace", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    assert.throws(() => makePlan(planConfig([{ type: "tmpfs", target: ws.path }]), ws));
  });

  it("produces deterministic ordering for the same input", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const config = planConfig([
      { type: "ro-bind", source: "/usr/lib", target: "/usr/lib" },
      { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
      { type: "tmpfs", target: "/cache" },
    ]);
    const a = makePlan(config, ws);
    const b = makePlan(config, ws);
    assert.deepEqual(a.ops, b.ops);
    assert.deepEqual(renderMountPlanArgs(a), renderMountPlanArgs(b));
  });

  it("sets up parent directories before restricting them (remount-ro is last)", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const plan = makePlan(planConfig([]), ws);
    const remountIdx = plan.ops.findIndex((op) => op.kind === "remount-ro");
    assert.ok(remountIdx !== -1, "the synthetic root must be remounted read-only");
    // Every --dir that lives under the synthetic root precedes the remount.
    const root = plan.syntheticReadOnlyRoot as string;
    for (let i = 0; i < remountIdx; i++) {
      const op = plan.ops[i];
      if (op.kind === "dir") {
        assert.ok(op.path.startsWith(root + "/"), `dir ${op.path} should be under the synthetic root`);
      }
    }
    // The workspace bind precedes the remount.
    const wsBindIdx = plan.ops.findIndex((op) => op.kind === "bind" && op.source === ws.path);
    assert.ok(wsBindIdx < remountIdx);
  });
});

describe("mount plan — workspace parent protection", () => {
  it("creates a synthetic read-only tmpfs root over the workspace ancestors", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const plan = makePlan(planConfig([]), ws);
    const firstComponent = "/" + ws.path.split("/").filter(Boolean)[0];
    assert.equal(plan.syntheticReadOnlyRoot, firstComponent);
    assert.ok(plan.ops.some((op) => op.kind === "tmpfs" && op.target === firstComponent));
    assert.ok(plan.ops.some((op) => op.kind === "remount-ro" && op.path === firstComponent));
    // The workspace itself is never remounted read-only.
    assert.equal(plan.ops.filter((op) => op.kind === "remount-ro" && op.path === ws.path).length, 0);
  });

  it("does not remount host-backed (read-only mount) ancestors", () => {
    const base = makePlanScratch();
    const wsDir = join(base, "proj");
    mkdirSync(wsDir, { recursive: true });
    const ws = workspaceIdentityOf(wsDir);
    const plan = makePlan(planConfig([{ type: "ro-bind", source: base, target: base }]), ws);
    // The containing target (base) is host-backed — never a remount target.
    for (const op of plan.ops) {
      if (op.kind === "remount-ro") assert.notEqual(op.path, base);
    }
  });

  it("rejects a writable mount nested above the workspace", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    assert.throws(
      () => makePlan(planConfig([{ type: "tmpfs", target: homedir() }]), ws),
      /Writable-ancestor|writable parent/,
    );
  });

  it("rejects a workspace that is /tmp or nested beneath it", () => {
    const tmpWsDir = mkdtempSync(join(tmpdir(), "pi-ws-under-tmp-"));
    try {
      const ws = workspaceIdentityOf(tmpWsDir);
      assert.throws(() => makePlan(planConfig([]), ws), /nested beneath|session \/tmp/);
    } finally {
      rmSync(tmpWsDir, { recursive: true, force: true });
    }
    // workspace == /tmp exactly.
    const st = statSync("/tmp");
    const tmpIdentity: WorkspaceIdentity = { path: "/tmp", dev: st.dev, ino: st.ino };
    assert.throws(() => makePlan(planConfig([]), tmpIdentity), /cannot be \/tmp|session \/tmp/);
  });

  it("rejects a nested mount whose destination does not exist inside the workspace", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const missing = join(ws.path, "does-not-exist");
    assert.throws(
      () => makePlan(planConfig([{ type: "ro-bind", source: "/usr/bin", target: missing }]), ws),
      /does not exist inside the workspace|Nested mount destination/,
    );
  });

  it("fails closed when the workspace identity is removed or replaced", () => {
    const wsDir = makePlanScratch();
    const ws = workspaceIdentityOf(wsDir);
    // Remove the directory: validation must fail closed (never mount a substitute).
    rmSync(wsDir, { recursive: true, force: true });
    assert.throws(() => makePlan(planConfig([]), ws), /no longer exists|WorkspaceError|invalidated/i);
  });
});

describe("mount plan — existing behaviour preserved", () => {
  it("keeps /tmp a separate session-specific writable bind", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const plan = makePlan(planConfig([{ type: "session-tmp", target: "/tmp" }]), ws);
    const tmpBind = plan.ops.find((op) => op.kind === "bind" && op.target === "/tmp");
    assert.ok(tmpBind, "/tmp must be bound");
    assert.equal((tmpBind as { source: string }).source, "/tmp/pi-bwrap-plan-tmp");
    // The workspace is never the source of the /tmp bind.
    assert.equal(
      plan.ops.filter((op) => op.kind === "bind" && op.target === "/tmp" && op.source === ws.path).length,
      0,
    );
  });

  it("mounts the server and launcher read-only under /opt", () => {
    const plan = makePlan(planConfig([]), null);
    assert.ok(plan.ops.some((op) => op.kind === "ro-bind" && op.target === "/opt/pi-bwrap/server.mjs"));
    assert.ok(plan.ops.some((op) => op.kind === "ro-bind" && op.target === "/opt/pi-bwrap/command-launcher"));
  });

  it("replicates host arch-compatibility symlinks", () => {
    const plan = makePlan(planConfig([]), null);
    for (const link of ["/bin", "/lib", "/lib64"]) {
      let hostIsSymlink = false;
      try {
        hostIsSymlink = lstatSync(link).isSymbolicLink();
      } catch {}
      const hasOp = plan.ops.some((op) => op.kind === "symlink" && op.linkPath === link);
      assert.equal(hasOp, hostIsSymlink, `symlink op for ${link} should match the host layout`);
    }
  });

  it("renders well-formed argv (every multi-arg flag has its operands)", () => {
    const ws = workspaceIdentityOf(makePlanScratch());
    const args = renderMountPlanArgs(makePlan(planConfig([]), ws));
    for (let i = 0; i < args.length; i++) {
      switch (args[i]) {
        case "--bind":
        case "--ro-bind":
          assert.ok(i + 2 < args.length, `${args[i]} needs source+target`);
          i += 2;
          break;
        case "--tmpfs":
        case "--dir":
        case "--remount-ro":
          assert.ok(i + 1 < args.length, `${args[i]} needs an operand`);
          i += 1;
          break;
        case "--symlink":
          assert.ok(i + 2 < args.length, "--symlink needs target+link");
          i += 2;
          break;
        case "--dev":
          assert.ok(i + 1 < args.length);
          i += 1;
          break;
      }
    }
  });
});

/**
 * Real-Bubblewrap integration tests for the workspace mount.
 *
 * These tests start actual sandboxed sessions with the established workspace
 * identity and verify the filesystem behavior of the dedicated read/write
 * workspace bind:
 *
 *   1. Workspace writes — create / modify / mkdir / rename / remove, all
 *      persisting to the host.
 *   2. Outside-workspace protection — parent directories non-writable, the
 *      workspace root cannot be renamed or removed, sibling project
 *      directories are inaccessible, system directories stay read-only.
 *   3. Configured-mount preservation — a nested read-only mount inside the
 *      workspace rejects writes; a read-only parent can contain the writable
 *      workspace; session /tmp stays writable and isolated.
 *   4. Startup failures — conflicting workspace mounts, missing nested
 *      destinations, and writable ancestors all fail closed with no fallback.
 *
 * XDG_CONFIG_HOME must be redirected before the config/manager modules are
 * loaded (CONFIG_ROOT is computed at module load time), hence the dynamic
 * imports below. Each test file runs in its own process under `node --test`.
 */

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";

import { runPreflight, skipReasons } from "./preflight.ts";

const preflight = await runPreflight();
const preflightSkips = skipReasons(preflight);

// ── Redirect the config root before importing project modules ───────────────

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-sandbox-wsmount-cfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

const { SandboxManager } = await import("../manager/sandbox-manager.ts");
const { projectConfigPath } = await import("../config/config.ts");
const { initializeWorkspace } = await import("../workspace/identity.ts");
const { resolveNvmBinDir } = await import("../manager/sandbox-builder.ts");

const SERVER_SCRIPT = new URL("../server/sandbox-server.mjs", import.meta.url).pathname;
const NVM_BIN = resolveNvmBinDir();

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Project/workspace directories must live OUTSIDE /tmp: the sandbox binds the
 * session temp dir over /tmp, which would shadow any project mount under /tmp
 * (and a workspace under /tmp is a writable-ancestor conflict by design).
 */
const projectDirs: string[] = [];
function makeProjectDir(): string {
  const dir = realpathSync(mkdtempSync(join(homedir(), ".pi-sandbox-wsmount-proj-")));
  writeFileSync(join(dir, "marker.txt"), "integration-test\n");
  projectDirs.push(dir);
  return dir;
}

function baseMounts(projectDir: string): Array<Record<string, unknown>> {
  const mounts: Array<Record<string, unknown>> = [
    { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
    { type: "ro-bind", source: "/usr/lib", target: "/usr/lib" },
  ];
  if (existsSync("/usr/share")) {
    mounts.push({ type: "ro-bind", source: "/usr/share", target: "/usr/share" });
  }
  if (NVM_BIN && existsSync(NVM_BIN)) {
    mounts.push({ type: "ro-bind", source: NVM_BIN, target: NVM_BIN });
  }
  const execBinDir = dirname(process.execPath);
  if (existsSync(execBinDir) && !mounts.some((m) => m.target === execBinDir)) {
    mounts.push({ type: "ro-bind", source: execBinDir, target: execBinDir });
  }
  mounts.push({ type: "session-tmp", target: "/tmp" });
  return mounts;
}

/** Write a config WITHOUT the project self-bind (the workspace bind covers it). */
function writeConfig(projectDir: string, extraMounts: Array<Record<string, unknown>> = []): void {
  const cfg = {
    version: 1,
    mounts: [...baseMounts(projectDir), ...extraMounts],
    network: false,
    namespaces: { user: true, ipc: true, uts: true },
  };
  const cfgPath = projectConfigPath(projectDir);
  mkdirSync(join(cfgPath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

/** Write an arbitrary config (for startup-failure cases). */
function writeRawConfig(projectDir: string, mounts: Array<Record<string, unknown>>): void {
  const cfg = {
    version: 1,
    mounts,
    network: false,
    namespaces: { user: true, ipc: true, uts: true },
  };
  const cfgPath = projectConfigPath(projectDir);
  mkdirSync(join(cfgPath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function collectOutput(): { chunks: string[]; text: () => string; onData: (b: Buffer) => void } {
  const chunks: string[] = [];
  return { chunks, text: () => chunks.join(""), onData: (b: Buffer) => chunks.push(b.toString("utf-8")) };
}

/** Start a manager with the workspace established on `workspaceDir`. */
async function managerFor(workspaceDir: string) {
  const m = new SandboxManager(SERVER_SCRIPT);
  m.setWorkspace(await initializeWorkspace(workspaceDir));
  return m;
}

// ── Tests ────────────────────────────────────────────────────────────────────

const skip = preflightSkips.bwrap ?? preflightSkips.detach;

after(async () => {
  for (const dir of [...projectDirs, CONFIG_HOME]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("workspace mount — real sandbox writes", { skip }, () => {
  it("creates, modifies, nests, renames, and removes files; changes persist to the host", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const m = await managerFor(projectDir);
    try {
      // Create a new file.
      let out = collectOutput();
      const r1 = await m.exec("echo hello > new-file.txt", projectDir, { onData: out.onData });
      assert.equal(r1.exitCode, 0);
      assert.equal(readFileSync(join(projectDir, "new-file.txt"), "utf-8").trim(), "hello");

      // Modify an existing file.
      out = collectOutput();
      await m.exec("echo modified > marker.txt", projectDir, { onData: out.onData });
      assert.equal(readFileSync(join(projectDir, "marker.txt"), "utf-8").trim(), "modified");

      // Create nested directories + a file inside.
      out = collectOutput();
      await m.exec("mkdir -p a/b/c && echo deep > a/b/c/file.txt", projectDir, { onData: out.onData });
      assert.equal(readFileSync(join(projectDir, "a/b/c/file.txt"), "utf-8").trim(), "deep");

      // Rename within the workspace.
      out = collectOutput();
      await m.exec("mv a/b/c/file.txt a/b/c/renamed.txt", projectDir, { onData: out.onData });
      assert.ok(!existsSync(join(projectDir, "a/b/c/file.txt")));
      assert.ok(existsSync(join(projectDir, "a/b/c/renamed.txt")));

      // Remove a file.
      out = collectOutput();
      await m.exec("rm new-file.txt", projectDir, { onData: out.onData });
      assert.ok(!existsSync(join(projectDir, "new-file.txt")));
    } finally {
      await m.dispose();
    }
  });

  it("the persistent server remains functional after workspace writes", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const m = await managerFor(projectDir);
    try {
      const out1 = collectOutput();
      await m.exec("echo first > f.txt", projectDir, { onData: out1.onData });
      // A subsequent command on the SAME instance sees the write (persistence
      // + a still-functional server).
      const out2 = collectOutput();
      const r2 = await m.exec("cat f.txt", projectDir, { onData: out2.onData });
      assert.equal(r2.exitCode, 0);
      assert.ok(out2.text().includes("first"));
      // And the host sees it too.
      assert.equal(readFileSync(join(projectDir, "f.txt"), "utf-8").trim(), "first");
    } finally {
      await m.dispose();
    }
  });
});

describe("workspace mount — outside-workspace protection", { skip }, () => {
  it("parent directories are non-writable from inside the sandbox", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const workspace = await initializeWorkspace(projectDir);
    const parent = dirname(workspace.path);
    const m = await managerFor(projectDir);
    try {
      // Attempt to write into the (synthetic, read-only) parent.
      const out = collectOutput();
      await m.exec(
        `echo x > ${JSON.stringify(join(parent, "should-fail.txt"))} 2>/dev/null && echo WRITE-OK || echo WRITE-DENIED`,
        projectDir,
        { onData: out.onData },
      );
      assert.ok(out.text().includes("WRITE-DENIED"), `expected parent write denied, got: ${out.text()}`);
      // The host parent is untouched.
      assert.ok(!existsSync(join(parent, "should-fail.txt")));
    } finally {
      await m.dispose();
    }
  });

  it("the workspace root cannot be renamed from inside the sandbox", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const workspace = await initializeWorkspace(projectDir);
    const m = await managerFor(projectDir);
    try {
      const out = collectOutput();
      await m.exec(
        `mv ${JSON.stringify(workspace.path)} ${JSON.stringify(workspace.path + "-renamed")} 2>/dev/null && echo RENAMED || echo RENAME-DENIED`,
        projectDir,
        { onData: out.onData },
      );
      assert.ok(out.text().includes("RENAME-DENIED"), `expected rename denied, got: ${out.text()}`);
      assert.ok(existsSync(workspace.path), "the workspace must still exist");
      assert.ok(!existsSync(workspace.path + "-renamed"));
    } finally {
      await m.dispose();
    }
  });

  it("the workspace root cannot be removed from inside the sandbox", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const workspace = await initializeWorkspace(projectDir);
    const m = await managerFor(projectDir);
    try {
      const out = collectOutput();
      await m.exec(
        `rmdir ${JSON.stringify(workspace.path)} 2>/dev/null && echo RMDIR-OK || echo RMDIR-DENIED`,
        projectDir,
        { onData: out.onData },
      );
      assert.ok(out.text().includes("RMDIR-DENIED"), `expected rmdir denied, got: ${out.text()}`);
      assert.ok(existsSync(workspace.path), "the workspace must still exist");
    } finally {
      await m.dispose();
    }
  });

  it("sibling project directories are inaccessible (synthetic empty parent)", async () => {
    const projectDir = makeProjectDir();
    const sibling = realpathSync(mkdtempSync(join(homedir(), ".pi-sandbox-wsmount-sib-")));
    projectDirs.push(sibling);
    writeFileSync(join(sibling, "secret.txt"), "sibling-secret\n");
    writeConfig(projectDir);
    const workspace = await initializeWorkspace(projectDir);
    const m = await managerFor(projectDir);
    try {
      const out = collectOutput();
      await m.exec(
        `test -e ${JSON.stringify(join(dirname(workspace.path), basenameSafe(sibling)))} && echo SIBLING-VISIBLE || echo SIBLING-HIDDEN`,
        projectDir,
        { onData: out.onData },
      );
      assert.ok(out.text().includes("SIBLING-HIDDEN"), `sibling must not be visible, got: ${out.text()}`);
      // The sibling's content is not exposed either.
      const out2 = collectOutput();
      await m.exec(`cat ${JSON.stringify(join(dirname(workspace.path), basenameSafe(sibling), "secret.txt"))} 2>/dev/null && echo LEAKED || echo NOT-LEAKED`, projectDir, { onData: out2.onData });
      assert.ok(out2.text().includes("NOT-LEAKED"));
    } finally {
      await m.dispose();
    }
  });

  it("system directories remain read-only", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const m = await managerFor(projectDir);
    try {
      const out = collectOutput();
      await m.exec(
        "echo x > /usr/bin/should-fail 2>/dev/null && echo WRITE-OK || echo WRITE-DENIED",
        projectDir,
        { onData: out.onData },
      );
      assert.ok(out.text().includes("WRITE-DENIED"), `expected /usr/bin write denied, got: ${out.text()}`);
      assert.ok(!existsSync("/usr/bin/should-fail"));
    } finally {
      await m.dispose();
    }
  });

  it("the host configuration is inaccessible and unmodified", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const cfgPath = projectConfigPath(projectDir);
    const before = readFileSync(cfgPath, "utf-8");
    const m = await managerFor(projectDir);
    try {
      // The config root is not mounted into the sandbox.
      const out = collectOutput();
      await m.exec(`test -e ${JSON.stringify(CONFIG_HOME)} && echo CFG-VISIBLE || echo CFG-HIDDEN`, projectDir, { onData: out.onData });
      assert.ok(out.text().includes("CFG-HIDDEN"), `config root must be hidden, got: ${out.text()}`);
    } finally {
      await m.dispose();
    }
    // And the host config file is byte-identical after the session.
    assert.equal(readFileSync(cfgPath, "utf-8"), before);
  });
});

describe("workspace mount — configured mounts preserved", { skip }, () => {
  it("a nested read-only mount inside the workspace rejects writes", async () => {
    const projectDir = makeProjectDir();
    // A read-only source directory mounted at a subdirectory of the workspace.
    const roSource = realpathSync(mkdtempSync(join(homedir(), ".pi-sandbox-wsmount-src-")));
    projectDirs.push(roSource);
    writeFileSync(join(roSource, "ro-file.txt"), "read-only-content\n");
    const subDest = join(projectDir, "ro-subdir");
    mkdirSync(subDest); // destination must already exist inside the workspace
    writeConfig(projectDir, [{ type: "ro-bind", source: roSource, target: subDest }]);
    const m = await managerFor(projectDir);
    try {
      // Writing into the workspace still works.
      const out1 = collectOutput();
      await m.exec("echo ws-write > ws-file.txt", projectDir, { onData: out1.onData });
      assert.ok(existsSync(join(projectDir, "ws-file.txt")));
      // The nested read-only mount is visible and read-only.
      const out2 = collectOutput();
      const r2 = await m.exec(`cat ${JSON.stringify(join(subDest, "ro-file.txt"))}`, projectDir, { onData: out2.onData });
      assert.equal(r2.exitCode, 0);
      assert.ok(out2.text().includes("read-only-content"));
      // Writing through the nested mount is denied.
      const out3 = collectOutput();
      await m.exec(
        `echo x > ${JSON.stringify(join(subDest, "new.txt"))} 2>/dev/null && echo SUB-WRITE-OK || echo SUB-WRITE-DENIED`,
        projectDir,
        { onData: out3.onData },
      );
      assert.ok(out3.text().includes("SUB-WRITE-DENIED"), `expected nested write denied, got: ${out3.text()}`);
      // Writing through a symlink that resolves into the nested mount is denied.
      const out4 = collectOutput();
      await m.exec(
        `ln -s ${JSON.stringify(subDest)} link-to-sub 2>/dev/null; echo x > link-to-sub/via 2>/dev/null && echo SYMLINK-WRITE-OK || echo SYMLINK-WRITE-DENIED`,
        projectDir,
        { onData: out4.onData },
      );
      assert.ok(out4.text().includes("SYMLINK-WRITE-DENIED"), `expected symlink write denied, got: ${out4.text()}`);
      // Host: the nested mount's source is unmodified.
      assert.ok(!existsSync(join(roSource, "new.txt")));
      assert.ok(!existsSync(join(roSource, "via")));
    } finally {
      await m.dispose();
    }
  });

  it("a read-only parent mount can contain the writable workspace", async () => {
    // base/ (ro-mounted) contains proj/ (the workspace, rw-mounted).
    const base = realpathSync(mkdtempSync(join(homedir(), ".pi-sandbox-wsmount-base-")));
    projectDirs.push(base);
    const wsDir = join(base, "proj");
    mkdirSync(wsDir);
    writeFileSync(join(wsDir, "seed.txt"), "seed\n");
    // Config for the workspace project: the ro-mount of base CONTAINS the
    // workspace; the workspace itself is the dedicated rw bind.
    writeRawConfig(wsDir, [
      { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
      { type: "ro-bind", source: "/usr/lib", target: "/usr/lib" },
      ...(NVM_BIN && existsSync(NVM_BIN) ? [{ type: "ro-bind", source: NVM_BIN, target: NVM_BIN }] : []),
      { type: "ro-bind", source: base, target: base },
      { type: "session-tmp", target: "/tmp" },
    ]);
    const m = await managerFor(wsDir);
    try {
      // Writing inside the workspace works.
      const out1 = collectOutput();
      const r1 = await m.exec("echo inside > inside.txt", wsDir, { onData: out1.onData });
      assert.equal(r1.exitCode, 0);
      assert.ok(existsSync(join(wsDir, "inside.txt")));
      // Writing into the read-only parent (outside the workspace) is denied.
      const out2 = collectOutput();
      await m.exec(
        `echo x > ${JSON.stringify(join(base, "outside.txt"))} 2>/dev/null && echo PARENT-WRITE-OK || echo PARENT-WRITE-DENIED`,
        wsDir,
        { onData: out2.onData },
      );
      assert.ok(out2.text().includes("PARENT-WRITE-DENIED"), `expected parent write denied, got: ${out2.text()}`);
      assert.ok(!existsSync(join(base, "outside.txt")));
    } finally {
      await m.dispose();
    }
  });

  it("session /tmp remains writable and independent of the workspace", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const m = await managerFor(projectDir);
    try {
      const out = collectOutput();
      const r = await m.exec("echo tmp-work > /tmp/t.txt && cat /tmp/t.txt", projectDir, { onData: out.onData });
      assert.equal(r.exitCode, 0);
      assert.ok(out.text().includes("tmp-work"));
      // /tmp is NOT the workspace (a workspace file is not in /tmp).
      const out2 = collectOutput();
      await m.exec("echo ws-file > ws.txt && test -e /tmp/ws.txt && echo TMP-IS-WS || echo TMP-IS-NOT-WS", projectDir, { onData: out2.onData });
      assert.ok(out2.text().includes("TMP-IS-NOT-WS"));
      assert.ok(existsSync(join(projectDir, "ws.txt")));
    } finally {
      await m.dispose();
    }
  });

  it("session /tmp is isolated between sandbox instances", async () => {
    const projectA = makeProjectDir();
    const projectB = makeProjectDir();
    writeConfig(projectA);
    writeConfig(projectB);
    const mA = await managerFor(projectA);
    try {
      const out = collectOutput();
      await mA.exec("echo instance-a > /tmp/isolation-marker", projectA, { onData: out.onData });
    } finally {
      await mA.dispose();
    }
    // A second, independent sandbox must not see the first one's /tmp.
    const mB = await managerFor(projectB);
    try {
      const out = collectOutput();
      await mB.exec("test -e /tmp/isolation-marker && echo LEAKED || echo ISOLATED", projectB, { onData: out.onData });
      assert.ok(out.text().includes("ISOLATED"), `expected isolated /tmp, got: ${out.text()}`);
    } finally {
      await mB.dispose();
    }
  });
});

describe("workspace mount — startup failures (fail closed)", { skip }, () => {
  it("a conflicting mount targeting the workspace root fails startup", async () => {
    const projectDir = makeProjectDir();
    // tmpfs at the workspace root (no self-bind to collide at the schema level).
    writeRawConfig(projectDir, [
      { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
      { type: "tmpfs", target: projectDir },
      { type: "session-tmp", target: "/tmp" },
    ]);
    const m = await managerFor(projectDir);
    try {
      const out = collectOutput();
      await assert.rejects(
        m.exec("echo must-not-run", projectDir, { onData: out.onData }),
        /workspace root|Conflicting mount/,
      );
      assert.ok(!out.text().includes("must-not-run"));
    } finally {
      await m.dispose();
    }
  });

  it("a nested mount with a missing destination fails startup (never creates it)", async () => {
    const projectDir = makeProjectDir();
    const missing = join(projectDir, "missing-subdir");
    writeRawConfig(projectDir, [
      { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
      { type: "ro-bind", source: "/usr/lib", target: "/usr/lib" },
      { type: "ro-bind", source: "/usr/bin", target: missing },
      { type: "session-tmp", target: "/tmp" },
    ]);
    const m = await managerFor(projectDir);
    try {
      const out = collectOutput();
      await assert.rejects(
        m.exec("echo must-not-run", projectDir, { onData: out.onData }),
        /does not exist inside the workspace|Nested mount destination/,
      );
      assert.ok(!out.text().includes("must-not-run"));
      // The missing destination was NOT created on the host.
      assert.ok(!existsSync(missing));
    } finally {
      await m.dispose();
    }
  });

  it("a writable ancestor of the workspace fails startup", async () => {
    const projectDir = makeProjectDir();
    // tmpfs at the home directory — a strict ancestor of the workspace.
    writeRawConfig(projectDir, [
      { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
      { type: "tmpfs", target: homedir() },
      { type: "session-tmp", target: "/tmp" },
    ]);
    const m = await managerFor(projectDir);
    try {
      const out = collectOutput();
      await assert.rejects(
        m.exec("echo must-not-run", projectDir, { onData: out.onData }),
        /Writable-ancestor|writable parent/,
      );
      assert.ok(!out.text().includes("must-not-run"));
    } finally {
      await m.dispose();
    }
  });

  it("a removed workspace fails startup (never mounts a substitute)", async () => {
    // Use a SEPARATE workspace directory so the command's cwd still resolves:
    // the failure must come from the workspace identity validation, not from
    // a missing working directory.
    const projectDir = makeProjectDir();
    const workspaceDir = makeProjectDir();
    writeConfig(projectDir);
    const workspace = await initializeWorkspace(workspaceDir);
    const m = new SandboxManager(SERVER_SCRIPT);
    try {
      m.setWorkspace(workspace);
      rmSync(workspaceDir, { recursive: true, force: true });
      const out = collectOutput();
      await assert.rejects(
        m.exec("echo must-not-run", projectDir, { onData: out.onData }),
        /no longer exists|WorkspaceError|replaced|invalidated/i,
      );
      assert.ok(!out.text().includes("must-not-run"));
    } finally {
      await m.dispose();
    }
  });
});

/** Last path component, robust to trailing slashes. */
function basenameSafe(p: string): string {
  return p.split("/").filter(Boolean).pop() ?? "";
}
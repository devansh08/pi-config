/**
 * Integration tests for the sandbox lifecycle.
 *
 * These tests start real Bubblewrap sandboxes and verify:
 *  1. A newly generated configuration starts successfully (ready handshake,
 *     command execution).
 *  2. A legacy configuration containing `pid: true` also starts successfully.
 *  3. Command cancellation (abort) works.
 *  4. Graceful shutdown / forced cleanup via dispose() works.
 *  5. A legacy configuration containing `pid: false` fails validation and is
 *     never silently overwritten.
 *  6. A Bubblewrap startup failure does not trigger an unisolated fallback.
 *
 * XDG_CONFIG_HOME must be redirected before the config/manager modules are
 * loaded (CONFIG_ROOT is computed at module load time), hence the dynamic
 * imports below. Each test file runs in its own process under `node --test`.
 */

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

import { runPreflight, skipReasons } from "./preflight.ts";

const preflight = await runPreflight();
const preflightSkips = skipReasons(preflight);

// ── Redirect the config root before importing project modules ───────────────

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-sandbox-int-cfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

const { SandboxManager } = await import("../manager/sandbox-manager.ts");
const { readProjectConfig, projectConfigPath } = await import("../config/config.ts");
const { validateConfig } = await import("../config/schema.ts");
const { resolveNvmBinDir } = await import("../manager/sandbox-builder.ts");

const NVM_BIN = resolveNvmBinDir();
const SERVER_SCRIPT = new URL("../server/sandbox-server.mjs", import.meta.url).pathname;

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Project directories must live OUTSIDE /tmp: the sandbox binds the session
 * temp dir over /tmp last, which would shadow any project mount under /tmp.
 */
function makeProjectDir(): string {
  const dir = mkdtempSync(join(homedir(), ".pi-sandbox-int-proj-"));
  writeFileSync(join(dir, "marker.txt"), "integration-test\n");
  return dir;
}

function baseMounts(projectDir: string) {
  const mounts: Array<Record<string, unknown>> = [
    { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
    { type: "ro-bind", source: "/usr/lib", target: "/usr/lib" },
  ];
  if (NVM_BIN && existsSync(NVM_BIN)) {
    mounts.push({ type: "ro-bind", source: NVM_BIN, target: NVM_BIN });
  }
  mounts.push({ type: "ro-bind", source: projectDir, target: projectDir });
  mounts.push({ type: "session-tmp", target: "/tmp" });
  return mounts;
}

function writeConfig(projectDir: string, namespaces: Record<string, unknown>): void {
  const cfg = {
    version: 1,
    mounts: baseMounts(projectDir),
    network: false,
    namespaces,
  };
  // Sanity: the config we write must be valid per the current schema rules
  // (except in the negative tests below, which assert otherwise).
  const cfgPath = projectConfigPath(projectDir);
  mkdirSync(join(cfgPath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function collectOutput(): { chunks: string[]; onData: (b: Buffer) => void } {
  const chunks: string[] = [];
  return { chunks, onData: (b: Buffer) => chunks.push(b.toString("utf-8")) };
}

// ── Tests ────────────────────────────────────────────────────────────────────

let manager: InstanceType<typeof SandboxManager>;
const projectDirs: string[] = [];

before(async () => {
  manager = new SandboxManager(SERVER_SCRIPT);
});

after(async () => {
  await manager.dispose();
  for (const dir of [...projectDirs, CONFIG_HOME]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("integration — new-format configuration", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("starts the sandbox, completes the handshake and runs commands", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);

    // Current format: no `pid` property at all.
    writeConfig(projectDir, { user: true, ipc: true, uts: true });

    // Validation must accept it.
    const read = await readProjectConfig(projectDir);
    assert.ok(!("error" in read), `expected valid config, got: ${JSON.stringify(read)}`);

    const out = collectOutput();
    const result = await manager.exec(
      "echo hello-from-sandbox && cat marker.txt",
      projectDir,
      { onData: out.onData },
    );

    assert.equal(result.exitCode, 0);
    const output = out.chunks.join("");
    assert.match(output, /hello-from-sandbox/);
    assert.match(output, /integration-test/);
    assert.ok(manager.getInstanceCount() >= 1, "sandbox instance should be registered");
  });

  it("runs a second command on the same live instance", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir, { user: true, ipc: true, uts: true });

    const out1 = collectOutput();
    await manager.exec("echo first", projectDir, { onData: out1.onData });
    const out2 = collectOutput();
    const result = await manager.exec("echo second", projectDir, { onData: out2.onData });

    assert.equal(result.exitCode, 0);
    assert.match(out1.chunks.join(""), /first/);
    assert.match(out2.chunks.join(""), /second/);
  });
});

describe("integration — legacy configuration with pid: true", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("is accepted and starts successfully", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);

    // Legacy format: explicit pid: true (redundant, must be accepted).
    writeConfig(projectDir, { user: true, pid: true, ipc: true, uts: true });

    const read = await readProjectConfig(projectDir);
    assert.ok(!("error" in read), `legacy config should validate, got: ${JSON.stringify(read)}`);

    const out = collectOutput();
    const result = await manager.exec("echo legacy-pid-ok", projectDir, { onData: out.onData });

    assert.equal(result.exitCode, 0);
    assert.match(out.chunks.join(""), /legacy-pid-ok/);
  });
});

describe("integration — cancellation", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("aborting an in-flight command rejects with 'aborted'", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir, { user: true, ipc: true, uts: true });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 700);

    const out = collectOutput();
    await assert.rejects(
      manager.exec("sleep 30", projectDir, { onData: out.onData, signal: controller.signal }),
      (err: Error) => /aborted/i.test(err.message),
    );
    clearTimeout(timer);
  });
});

describe("integration — shutdown and cleanup", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("dispose() shuts down instances and is idempotent", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir, { user: true, ipc: true, uts: true });

    // Start a sandbox via a command.
    const out = collectOutput();
    await manager.exec("echo shutdown-setup", projectDir, { onData: out.onData });
    assert.ok(manager.getInstanceCount() >= 1);

    // Graceful + forced cleanup.
    await manager.dispose();
    assert.equal(manager.getInstanceCount(), 0);

    // Idempotent.
    await manager.dispose();
    assert.equal(manager.getInstanceCount(), 0);
  });
});

describe("integration — legacy configuration with pid: false", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("fails validation with an explanatory error", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir, { user: true, pid: false, ipc: true, uts: true });

    // Direct validation rejects it.
    assert.ok(typeof validateConfig(JSON.parse(readFileSync(projectConfigPath(projectDir), "utf-8"))) === "string");

    const read = await readProjectConfig(projectDir);
    assert.ok("error" in read, "expected a config error");
    const errObj = read as { error: string; code: string };
    assert.equal(errObj.code, "invalid");
    assert.match(errObj.error, /pid/i);
    assert.match(errObj.error, /(mandatory|cannot be disabled|no longer)/i);
  });

  it("manager.exec refuses to run and does not overwrite the config", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir, { user: true, pid: false, ipc: true, uts: true });

    const cfgPath = projectConfigPath(projectDir);
    const before = readFileSync(cfgPath, "utf-8");

    await assert.rejects(
      manager.exec("echo should-not-run", projectDir, { onData: () => {} }),
      (err: Error) => /pid/i.test(err.message),
    );

    // The invalid legacy config must be left untouched (no silent rewrite).
    const after = readFileSync(cfgPath, "utf-8");
    assert.equal(before, after);
    assert.match(after, /"pid": false/);
  });
});

describe("integration — no unisolated fallback on startup failure", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("a Bubblewrap startup failure rejects without falling back to host bash", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);

    // Config that omits the project directory mount: --chdir will point at a
    // path that does not exist inside the sandbox, so Bubblewrap exits before
    // the server can send its ready message.
    writeConfig(projectDir, { user: true, ipc: true, uts: true });
    const cfgPath = projectConfigPath(projectDir);
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
    cfg.mounts = cfg.mounts.filter((m: { target?: string }) => m.target !== projectDir);
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });

    const out = collectOutput();
    await assert.rejects(
      manager.exec("echo fallback-should-not-happen", projectDir, { onData: out.onData }),
      (err: Error) => /startup failed/i.test(err.message),
    );

    // No output from any command may have been produced unsandboxed.
    assert.equal(out.chunks.join(""), "");
  });
});

describe("integration — startup failure cleanup and recovery", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("missing server script fails startup without leaking the session temp dir", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir, { user: true, ipc: true, uts: true });

    // Redirect tmpdir() to a dedicated directory for the duration of this
    // test so the leak check is immune to other test files' sandboxes
    // (node:test runs files concurrently). os.tmpdir() reads TMPDIR live.
    const dedicatedTmp = mkdtempSync(join(tmpdir(), "pi-tmpcheck-"));
    const originalTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = dedicatedTmp;

    // A manager pointed at a nonexistent server script: startSandbox creates
    // the session temp dir, then fails the server-script existence check.
    const bogusManager = new SandboxManager(join(dedicatedTmp, "missing-server.mjs"));
    try {
      await assert.rejects(
        bogusManager.exec("echo x", projectDir, { onData: () => {} }),
        (err: Error) => /server script not found/i.test(err.message),
      );
      // startSandbox created a session temp dir (pi-bwrap-*) before failing;
      // it must have been removed, leaving nothing behind.
      const leaked = readdirSync(dedicatedTmp).filter((n) => n.startsWith("pi-bwrap-"));
      assert.deepEqual(leaked, [], "failed startup must not leak a session temp dir");
    } finally {
      try {
        await bogusManager.dispose();
      } catch {}
      if (originalTmpdir === undefined) {
        delete process.env.TMPDIR;
      } else {
        process.env.TMPDIR = originalTmpdir;
      }
      rmSync(dedicatedTmp, { recursive: true, force: true });
    }
  });

  it("a failed startup does not poison later attempts (a config fix is retried)", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);

    // First config fails startup: omit the project mount so --chdir targets a
    // path that does not exist inside the sandbox and Bubblewrap exits early.
    writeConfig(projectDir, { user: true, ipc: true, uts: true });
    const cfgPath = projectConfigPath(projectDir);
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
    cfg.mounts = cfg.mounts.filter((m: { target?: string }) => m.target !== projectDir);
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });

    await assert.rejects(
      manager.exec("echo should-fail", projectDir, { onData: () => {} }),
      (err: Error) => /startup failed/i.test(err.message),
    );

    // Repair the config and retry. The manager must attempt a FRESH startup
    // instead of replaying the rejection cached from the first attempt
    // (regression guard: a failed startup must not poison the project).
    writeConfig(projectDir, { user: true, ipc: true, uts: true });
    const out = collectOutput();
    const result = await manager.exec("echo recovered-ok", projectDir, { onData: out.onData });

    assert.equal(result.exitCode, 0);
    assert.match(out.chunks.join(""), /recovered-ok/);
  });
});
// ── Dead-server recovery (review finding #1) ────────────────────────────────

describe("integration — dead-server recovery", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("replaces a dead server instance automatically on the next exec", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir, { user: true, ipc: true, uts: true });

    // Start an instance and verify it is live.
    const out1 = collectOutput();
    await manager.exec("echo first-instance", projectDir, { onData: out1.onData });
    const instance = manager.getInstance(realpathSync(projectDir));
    assert.ok(instance, "instance should be registered");
    assert.equal(instance.state.state, "ready");
    // NOTE: the manager is shared across this file's tests, so assert the
    // count RELATIVE to now — recovery must replace, not accumulate.
    const countBefore = manager.getInstanceCount();

    // Kill the sandbox process from the HOST — the in-sandbox server dies
    // with it. Nothing on the protocol reports this death; recovery must be
    // driven by the process-exit notification.
    instance.process.kill("SIGKILL");

    // Give the exit event time to be delivered to the client.
    await new Promise((r) => setTimeout(r, 300));

    // The next exec MUST recover (dispose the dead instance, start a fresh
    // one) instead of rejecting forever on the dead instance.
    const out2 = collectOutput();
    const result = await manager.exec("echo recovered-instance", projectDir, { onData: out2.onData });
    assert.equal(result.exitCode, 0);
    assert.match(out2.chunks.join(""), /recovered-instance/);
    assert.equal(
      manager.getInstanceCount(),
      countBefore,
      "dead instance must be replaced, not accumulated",
    );
  });

  it("concurrent execs after server death produce exactly one replacement", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir, { user: true, ipc: true, uts: true });

    const out1 = collectOutput();
    await manager.exec("echo setup", projectDir, { onData: out1.onData });
    const instance = manager.getInstance(realpathSync(projectDir));
    assert.ok(instance);
    const countBefore = manager.getInstanceCount();
    instance.process.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 300));

    // Two concurrent execs on the dead project: the per-project mutex
    // serializes them, and the startup dedupe must prevent two replacements.
    const outA = collectOutput();
    const outB = collectOutput();
    const results = await Promise.all([
      manager.exec("echo concurrent-a", projectDir, { onData: outA.onData }),
      manager.exec("echo concurrent-b", projectDir, { onData: outB.onData }),
    ]);
    assert.equal(results[0].exitCode, 0);
    assert.equal(results[1].exitCode, 0);
    assert.equal(
      manager.getInstanceCount(),
      countBefore,
      "exactly one replacement instance",
    );
  });
});

// ── Timeout semantics (review finding #4) ───────────────────────────────────

describe("integration — timeout cancellation semantics", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("timeout cancels server-side: late output is suppressed and serialization holds", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir, { user: true, ipc: true, uts: true });

    const chunks: string[] = [];
    const onData = (b: Buffer) => chunks.push(b.toString("utf-8"));

    // The command emits output only AFTER the 1 s timeout fires.
    await assert.rejects(
      manager.exec("sleep 2 && echo LATE-OUTPUT", projectDir, { onData, timeout: 1 }),
      (err: Error) => /timeout:1/.test(err.message),
    );

    // Wait past the command's natural completion, then assert that nothing
    // produced after the timeout reached the settled tool call's handler.
    await new Promise((r) => setTimeout(r, 2500));
    assert.ok(
      !chunks.join("").includes("LATE-OUTPUT"),
      "output produced after the timeout must not be delivered to the caller",
    );

    // The per-project mutex was held until server-side completion: a
    // subsequent command runs on a healthy sandbox and returns normally.
    const out2 = collectOutput();
    const result = await manager.exec("echo second-after-timeout", projectDir, { onData: out2.onData });
    assert.equal(result.exitCode, 0);
    assert.match(out2.chunks.join(""), /second-after-timeout/);
  });
});

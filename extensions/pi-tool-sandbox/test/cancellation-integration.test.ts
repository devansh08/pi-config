/**
 * End-to-end Bubblewrap integration tests for AbortSignal cancellation.
 *
 * These tests run REAL Bubblewrap sandboxes with the production seccomp
 * filter enabled and verify the cancellation guarantees:
 *
 *  Part A (manager-driven, through the full production stack):
 *   1. start the sandbox;
 *   2. execute a long-running Bash command with an AbortSignal;
 *   3. trigger the abort → the host-side operation rejects with "aborted";
 *   4. the server receives and processes the cancellation (the command is
 *      verifiably terminated — sandbox processes are visible in the host
 *      /proc);
 *   5. submit another command → the SAME persistent server still works
 *      (no restart);
 *   6. repeat with a command that ignores SIGTERM → SIGKILL escalation
 *      after the 3 s grace period terminates it;
 *   7. an already-aborted signal never reaches the sandbox at all;
 *   8. dispose() cleans everything up (and is idempotent).
 *
 *  Part B (protocol-level, same real sandbox + seccomp):
 *   - aborting during the working-directory validation phase: exec and
 *     abort fire in the same tick, so the cancel message lands while the
 *     server is still validating the cwd. The command must never start,
 *     and the persistent server must survive. This is done at the client
 *     level because the manager's own pre-flight checks would consume an
 *     already-aborted signal before the request is ever sent — which is
 *     itself the desired behaviour for the "abort before execution" case.
 *
 * Process termination is verified from the HOST by scanning /proc for the
 * command marker: the sandbox's PID namespace hides processes from the
 * sandbox itself (no /proc inside), but the host sees every sandboxed
 * process. The scan runs in JS (the test process), so the marker pattern
 * never appears in any scanned command line by accident.
 *
 * XDG_CONFIG_HOME must be redirected before the config/manager modules are
 * loaded (CONFIG_ROOT is computed at module load time), hence the dynamic
 * imports below. Each test file runs in its own process under `node --test`.
 */

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";

import { runPreflight, skipReasons } from "./preflight.ts";

const preflight = await runPreflight();
const preflightSkips = skipReasons(preflight);
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  chmodSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

// ── Redirect the config root before importing project modules ───────────────

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-sandbox-cancel-cfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

const { SandboxManager } = await import("../manager/sandbox-manager.ts");
const { projectConfigPath } = await import("../config/config.ts");
const { buildBubblewrapArgs, discoverNodeBinary, resolveCommandLauncherPath, resolveNvmBinDir } = await import(
  "../manager/sandbox-builder.ts"
);
const {
  buildHostSeccompFilter,
  buildHostCommandIsolationFilter,
  SECCOMP_FILTER_FD,
} = await import("../seccomp/filter.ts");
const { SandboxClient } = await import("../transport/client.ts");

const NVM_BIN = resolveNvmBinDir();
const SERVER_SCRIPT = new URL("../server/sandbox-server.mjs", import.meta.url).pathname;
// Real launcher binary + compiled command filter for the builder's required
// parameters (the server needs both to accept commands).
const LAUNCHER_PATH = resolveCommandLauncherPath();
const COMMAND_FILTER_B64 = buildHostCommandIsolationFilter().toString("base64");

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Project directories must live OUTSIDE /tmp: the sandbox binds the session
 * temp dir over /tmp last, which would shadow any project mount under /tmp.
 */
function makeProjectDir(): string {
  const dir = mkdtempSync(join(homedir(), ".pi-sandbox-cancel-proj-"));
  writeFileSync(join(dir, "marker.txt"), "cancel-e2e\n");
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

function writeConfig(projectDir: string): void {
  const cfg = {
    version: 1,
    mounts: baseMounts(projectDir),
    network: false,
    namespaces: { user: true, ipc: true, uts: true },
  };
  const cfgPath = projectConfigPath(projectDir);
  mkdirSync(join(cfgPath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function collectOutput(): { chunks: string[]; onData: (b: Buffer) => void } {
  const chunks: string[] = [];
  return { chunks, onData: (b: Buffer) => chunks.push(b.toString("utf-8")) };
}

/**
 * Check from the host whether any process whose command line contains
 * `marker` exists. Sandbox processes live in a private PID namespace but
 * are fully visible in the host's /proc.
 */
function hostProcessExists(marker: string): boolean {
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmdline = readFileSync(`/proc/${name}/cmdline`, "utf-8");
      if (cmdline.includes(marker)) return true;
    } catch {
      // Process vanished mid-scan — treat as gone.
    }
  }
  return false;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function run(
  manager: InstanceType<typeof SandboxManager>,
  command: string,
  projectDir: string,
): Promise<{ exitCode: number | null; output: string }> {
  const out = collectOutput();
  const result = await manager.exec(command, projectDir, { onData: out.onData });
  return { exitCode: result.exitCode, output: out.chunks.join("") };
}

// ── Part A: manager-driven end-to-end cancellation ──────────────────────────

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

describe("integration — AbortSignal cancellation end-to-end (real Bubblewrap + seccomp)", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  let sharedDir: string;

  before(async () => {
    sharedDir = makeProjectDir();
    projectDirs.push(sharedDir);
    writeConfig(sharedDir);
    // Warm up the persistent sandbox instance.
    const warm = await run(manager, "echo warmup", sharedDir);
    assert.equal(warm.exitCode, 0);
    assert.match(warm.output, /warmup/);
  });

  it("abort while running: host rejects, server cancels, command terminates, sandbox persists", async () => {
    const controller = new AbortController();
    const out = collectOutput();
    const marker = "pi-cancel-e2e-term-marker";
    const timer = setTimeout(() => controller.abort(), 700);

    await assert.rejects(
      manager.exec(`sleep 30 # ${marker}`, sharedDir, {
        onData: out.onData,
        signal: controller.signal,
      }),
      (err: Error) => /aborted/i.test(err.message),
    );
    clearTimeout(timer);

    // The server received and processed the cancellation: the command was
    // SIGTERM'd through its own cancellation path (the only entity that can
    // kill sandboxed commands). Give the kill a moment to land, then verify
    // from the host that no matching process survives.
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(
      hostProcessExists(marker),
      false,
      "the cancelled command must be terminated inside the sandbox",
    );

    // The SAME persistent server keeps working — no restart, no broken
    // protocol state after the cancellation.
    const alive = await run(manager, "echo post-cancel-alive", sharedDir);
    assert.equal(alive.exitCode, 0);
    assert.match(alive.output, /post-cancel-alive/);
    assert.ok(manager.getInstanceCount() >= 1, "instance must be reused, not replaced");
  });

  it("SIGTERM-ignoring command: SIGKILL escalation after the grace period terminates it; sandbox persists", async () => {
    const controller = new AbortController();
    const out = collectOutput();
    const marker = "pi-cancel-e2e-kill-marker";
    const timer = setTimeout(() => controller.abort(), 700);

    await assert.rejects(
      manager.exec(
        `echo starting; trap '' TERM; while :; do sleep 0.2; done # ${marker}`,
        sharedDir,
        { onData: out.onData, signal: controller.signal },
      ),
      (err: Error) => /aborted/i.test(err.message),
    );
    clearTimeout(timer);

    // The command started before being cancelled.
    assert.match(out.chunks.join(""), /starting/);

    // The 3 s SIGKILL escalation grace period (+ margin) must have elapsed:
    // SIGTERM was ignored, so only the escalation can have ended it.
    await new Promise((r) => setTimeout(r, 4500));
    assert.equal(
      hostProcessExists(marker),
      false,
      "a SIGTERM-ignoring command must be terminated by SIGKILL escalation",
    );

    // The persistent server still works after the escalation.
    const alive = await run(manager, "echo post-kill-alive", sharedDir);
    assert.equal(alive.exitCode, 0);
    assert.match(alive.output, /post-kill-alive/);
  });

  it("an already-aborted signal never reaches the sandbox (no instance is started)", async () => {
    const controller = new AbortController();
    controller.abort();

    const freshDir = makeProjectDir();
    projectDirs.push(freshDir);
    writeConfig(freshDir);

    const instancesBefore = manager.getInstanceCount();
    await assert.rejects(
      manager.exec("echo never-runs", freshDir, {
        onData: () => {},
        signal: controller.signal,
      }),
      (err: Error) => /aborted/i.test(err.message),
    );
    assert.equal(
      manager.getInstanceCount(),
      instancesBefore,
      "an already-aborted request must not start a sandbox",
    );
  });

  it("dispose() cleans up all sandboxes and is idempotent", async () => {
    await manager.dispose();
    assert.equal(manager.getInstanceCount(), 0);
    await manager.dispose(); // idempotent
    assert.equal(manager.getInstanceCount(), 0);
  });
});

// ── Part B: cancellation during working-directory validation ────────────────

describe("integration — abort during working-directory validation (real Bubblewrap + seccomp)", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("exec+abort in the same tick: cancel lands in the validation window; command never starts; server survives", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);
    writeConfig(projectDir);

    const tempDir = mkdtempSync(join(tmpdir(), "pi-bwrap-cancel-e2e-"));
    chmodSync(tempDir, 0o700);

    const config = {
      version: 1,
      mounts: baseMounts(projectDir),
      network: false,
      namespaces: { user: true, ipc: true, uts: true },
    };
    const hash = "cancel-e2e-validation";

    // Start a real Bubblewrap sandbox with the production seccomp filter,
    // exactly as the manager does.
    const args = buildBubblewrapArgs(
      config,
      projectDir,
      tempDir,
      SERVER_SCRIPT,
      discoverNodeBinary(),
      LAUNCHER_PATH,
      COMMAND_FILTER_B64,
      hash,
      1,
    );
    const child = spawn("/usr/bin/bwrap", args, {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });

    const blob = buildHostSeccompFilter();
    const fd = child.stdio[SECCOMP_FILTER_FD]!;
    fd.write(blob);
    fd.end();

    let stderrText = "";
    child.stderr!.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf-8");
    });

    const client = new SandboxClient({
      childProcess: child,
      expectedConfigHash: hash,
      generation: 1,
    });

    try {
      await client.waitForReady();

      // Exec and abort in the SAME tick: the client writes the exec message
      // and the cancel message back-to-back on one stream, so the cancel
      // arrives while the server is still validating the working directory
      // (the exact window in which cancellation used to be lost).
      const controller = new AbortController();
      const out = collectOutput();
      const promise = client.exec(
        "echo pwned > /tmp/validation-e2e.txt; sleep 30",
        projectDir,
        out.onData,
        controller.signal,
      );
      controller.abort();

      await assert.rejects(promise, (err: Error) => /aborted/i.test(err.message));

      // The server processed the cancellation during validation and reported
      // the command's exit; the client's internal tracking must be cleaned
      // up (no stale pending request).
      await waitFor(
        () => (client as unknown as { pending: Map<string, unknown> }).pending.size === 0,
        8000,
        "pending-request cleanup after validation-phase cancellation",
      );

      // The server explicitly recorded the validation-phase cancellation…
      assert.match(
        stderrText,
        /accepted during validation/,
        "server should report the cancellation it accepted during validation",
      );

      // …and the actual command never started: the marker file (which would
      // land in the session temp dir, writable from inside the sandbox)
      // must not exist.
      assert.equal(
        existsSync(join(tempDir, "validation-e2e.txt")),
        false,
        "a command cancelled during validation must never start",
      );

      // The persistent sandbox remains fully operational — no restart.
      const out2 = collectOutput();
      const result = await client.exec("echo post-validation-alive", projectDir, out2.onData);
      assert.equal(result.exitCode, 0);
      assert.match(out2.chunks.join(""), /post-validation-alive/);

      // Graceful shutdown for cleanup.
      await client.shutdown(2000).catch(() => {});
      if (!child.closed && !child.killed) {
        child.kill("SIGKILL");
      }
    } finally {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  });
});
/**
 * End-to-end Bubblewrap integration tests for process-group cleanup after
 * command completion.
 *
 * These tests run REAL Bubblewrap sandboxes with both production seccomp
 * filters and the native command launcher enabled, and verify:
 *
 *   - simple foreground commands and pipelines complete normally;
 *   - `sleep 300 &` + shell exit → the background process is TERMINATED
 *     (verified from the HOST via /proc scanning — the exit code alone is
 *     never accepted as proof of cleanup);
 *   - multiple background children are all terminated;
 *   - a SIGTERM-ignoring background child is killed by the SIGKILL
 *     escalation after the 3 s grace period;
 *   - the Bash leader's exit code is preserved (0 and 1) even when
 *     background processes needed termination;
 *   - output written by a background child AFTER the leader exited is
 *     delivered to the host;
 *   - a background child that closes its output pipes is still detected
 *     by the process-group check;
 *   - explicit AbortSignal cancellation and command timeouts keep their
 *     existing behaviour through the shared cleanup mechanism;
 *   - the SAME persistent server remains operational after cleanup;
 *   - dispose() during in-flight cleanup stays bounded and tears the
 *     sandbox (and every sandboxed process) down.
 *
 * Host-side process inspection: sandbox processes live in a private PID
 * namespace but are fully visible in the host's /proc. Markers are made
 * visible in a process's command line via `exec -a MARKER sleep 300`
 * (argv[0]) or via the command string itself (background bash subshells
 * inherit the leader's argv). The test process's own cmdline never
 * contains a marker.
 *
 * XDG_CONFIG_HOME must be redirected before the config/manager modules are
 * loaded (CONFIG_ROOT is computed at module load time), hence the dynamic
 * imports below. Each test file runs in its own process under `node --test`.
 */

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

import { runPreflight, skipReasons } from "./preflight.ts";

const preflight = await runPreflight();
const preflightSkips = skipReasons(preflight);

// ── Redirect the config root before importing project modules ───────────────

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-sandbox-cleanup-cfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

const { SandboxManager } = await import("../manager/sandbox-manager.ts");
const { projectConfigPath } = await import("../config/config.ts");
const { resolveNvmBinDir } = await import("../manager/sandbox-builder.ts");

const NVM_BIN = resolveNvmBinDir();
const SERVER_SCRIPT = new URL("../server/sandbox-server.mjs", import.meta.url).pathname;

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Project directories must live OUTSIDE /tmp: the sandbox binds the session
 * temp dir over /tmp last, which would shadow any project mount under /tmp.
 */
function makeProjectDir(): string {
  const dir = mkdtempSync(join(homedir(), ".pi-sandbox-cleanup-proj-"));
  writeFileSync(join(dir, "marker.txt"), "cleanup-e2e\n");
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
 * `marker` still exists. Sandbox processes are visible in the host /proc
 * despite the private PID namespace.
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
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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

// ── Tests ───────────────────────────────────────────────────────────────────

let manager: InstanceType<typeof SandboxManager>;
const projectDirs: string[] = [];
let sharedDir: string;

before(async () => {
  manager = new SandboxManager(SERVER_SCRIPT);
  sharedDir = makeProjectDir();
  projectDirs.push(sharedDir);
  writeConfig(sharedDir);
  // Warm up the persistent sandbox instance.
  const warm = await run(manager, "echo warmup", sharedDir);
  assert.equal(warm.exitCode, 0);
  assert.match(warm.output, /warmup/);
});

after(async () => {
  await manager.dispose();
  for (const dir of [...projectDirs, CONFIG_HOME]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("integration — process-group cleanup after normal command completion (real Bubblewrap + seccomp)", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("simple foreground command completes normally", async () => {
    const result = await run(manager, "echo simple-foreground-ok", sharedDir);
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /simple-foreground-ok/);
  });

  it("foreground pipeline completes normally", async () => {
    const result = await run(manager, "echo alpha | tr 'a-z' 'A-Z' | cat", sharedDir);
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /ALPHA/);
  });

  it("`sleep 300 &` + shell exit: background process terminated, exit code 0 preserved", async () => {
    const marker = "pi-cleanup-e2e-bg";
    // The leader exits immediately; the renamed sleep survives in the group
    // until cleanup SIGTERMs it.
    const result = await run(manager, `( exec -a ${marker} sleep 300 ) & exit 0`, sharedDir);

    // The Bash leader's result is preserved despite the cleanup.
    assert.equal(result.exitCode, 0, "leader exit code must be preserved");

    // Host-side proof: the background process is actually gone (the exit
    // message is only reported after the group disappears, but give the
    // reaping a moment and verify independently of the exit code).
    await waitFor(() => !hostProcessExists(marker), 5000, `background ${marker} to be terminated`);

    // The SAME persistent server remains operational.
    const alive = await run(manager, "echo post-bg-alive", sharedDir);
    assert.equal(alive.exitCode, 0);
    assert.match(alive.output, /post-bg-alive/);
    assert.ok(manager.getInstanceCount() >= 1, "instance must be reused, not replaced");
  });

  it("multiple background children: all terminated, exit code preserved", async () => {
    const markerA = "pi-cleanup-e2e-multi-a";
    const markerB = "pi-cleanup-e2e-multi-b";
    const result = await run(
      manager,
      `( exec -a ${markerA} sleep 300 ) & ( exec -a ${markerB} sleep 300 ) & exit 0`,
      sharedDir,
    );

    assert.equal(result.exitCode, 0);
    await waitFor(() => !hostProcessExists(markerA), 5000, `background ${markerA} to be terminated`);
    await waitFor(() => !hostProcessExists(markerB), 5000, `background ${markerB} to be terminated`);
  });

  it("background child ignoring SIGTERM: killed by SIGKILL escalation after the grace period", async () => {
    const marker = "pi-cleanup-e2e-glacier";
    // The subshell ignores SIGTERM (the 0.2 s leader head start guarantees
    // the trap is set before the group SIGTERM lands) and loops forever;
    // only the escalation can end it.
    const t0 = Date.now();
    const result = await run(
      manager,
      `( trap '' TERM; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`,
      sharedDir,
    );
    const elapsed = Date.now() - t0;

    assert.equal(result.exitCode, 0, "leader exit code preserved through escalation cleanup");
    // The grace period must be honoured (~3 s) before the SIGKILL lands.
    assert.ok(elapsed >= 2500, `SIGKILL fired after only ${elapsed} ms — grace period not honoured`);
    // Host-side proof the survivor was actually killed.
    await waitFor(() => !hostProcessExists(marker), 5000, `glacier ${marker} to be killed`);

    // The persistent server still works after the escalation.
    const alive = await run(manager, "echo post-glacier-alive", sharedDir);
    assert.equal(alive.exitCode, 0);
    assert.match(alive.output, /post-glacier-alive/);
  });

  it("bash exits with code 1 and a background child: exit code 1 preserved", async () => {
    const marker = "pi-cleanup-e2e-code1";
    const result = await run(manager, `( exec -a ${marker} sleep 300 ) & exit 1`, sharedDir);

    assert.equal(result.exitCode, 1, "the leader's exit code (1) must be preserved");
    await waitFor(() => !hostProcessExists(marker), 5000, `background ${marker} to be terminated`);
  });

  it("background child writes output after leader exit: output delivered to the host", async () => {
    const marker = "pi-cleanup-e2e-late";
    const lateNeedle = "LATE-E2E-OUTPUT-XYZ";
    // Deterministic ~1 s delay (bounded sleep loop), then echo to the pipe
    // the exited leader left open, then keep running until the escalation.
    const result = await run(
      manager,
      `( trap '' TERM; end=$((SECONDS + 1)); while (( SECONDS < end )); do sleep 0.1; done; ` +
        `echo ${lateNeedle}; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`,
      sharedDir,
    );

    assert.equal(result.exitCode, 0, "leader exit code preserved");
    // The output written AFTER the leader exited reached the host.
    assert.match(result.output, new RegExp(lateNeedle), "late output must be delivered during cleanup");
    await waitFor(() => !hostProcessExists(marker), 5000, `background ${marker} to be killed`);
  });

  it("background child closes output pipes: cleanup still detects it via the process group", async () => {
    const marker = "pi-cleanup-e2e-nostream";
    // The child closes stdout/stderr (so the server's streams see EOF
    // independent of any process) but keeps running, ignoring SIGTERM.
    // Completion must be driven by the process-group check.
    const t0 = Date.now();
    const result = await run(
      manager,
      `( trap '' TERM; exec >&- 2>&-; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`,
      sharedDir,
    );
    const elapsed = Date.now() - t0;

    assert.equal(result.exitCode, 0, "leader exit code preserved");
    assert.ok(elapsed >= 2500, `expected grace-period escalation, took ${elapsed} ms`);
    await waitFor(() => !hostProcessExists(marker), 5000, `background ${marker} to be killed`);
  });
});

describe("integration — existing cancellation and timeout behaviour through the shared cleanup", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("explicit AbortSignal cancellation still terminates the command; sandbox persists", async () => {
    const controller = new AbortController();
    const out = collectOutput();
    const marker = "pi-cleanup-e2e-abort";
    const timer = setTimeout(() => controller.abort(), 700);

    await assert.rejects(
      manager.exec(`( exec -a ${marker} sleep 300 ) & wait`, sharedDir, {
        onData: out.onData,
        signal: controller.signal,
      }),
      (err: Error) => /aborted/i.test(err.message),
    );
    clearTimeout(timer);

    // The cancellation path SIGTERMs the whole group (leader + background
    // child); give it a moment and verify from the host.
    await sleep(1500);
    assert.equal(
      hostProcessExists(marker),
      false,
      "the cancelled command's processes must be terminated inside the sandbox",
    );

    // The SAME persistent server keeps working.
    const alive = await run(manager, "echo post-abort-cleanup-alive", sharedDir);
    assert.equal(alive.exitCode, 0);
    assert.match(alive.output, /post-abort-cleanup-alive/);
    assert.ok(manager.getInstanceCount() >= 1, "instance must be reused, not replaced");
  });

  it("command timeout keeps its existing behaviour (host rejects; server stays operational)", async () => {
    // The timeout rejects the HOST promise after `timeout` seconds; the
    // command itself keeps running server-side and finishes on its own.
    const t0 = Date.now();
    await assert.rejects(
      manager.exec("sleep 4", sharedDir, { onData: () => {}, timeout: 1 }),
      (err: Error) => /timeout:1/.test(err.message),
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 900 && elapsed < 3500, `timeout fired at an unexpected time: ${elapsed} ms`);

    // The server remains operational (the timed-out command drains on its
    // own; the next command runs on the same instance).
    const alive = await run(manager, "echo post-timeout-alive", sharedDir);
    assert.equal(alive.exitCode, 0);
    assert.match(alive.output, /post-timeout-alive/);
  });
});

describe("integration — sandbox disposal during in-flight cleanup", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("dispose() during automatic cleanup stays bounded and tears everything down", async () => {
    const marker = "pi-cleanup-e2e-dispose";
    // A dedicated project/instance so disposing it does not disturb the
    // shared one used by earlier tests.
    const dir = makeProjectDir();
    projectDirs.push(dir);
    writeConfig(dir);
    // Warm up this instance first: dispose() must race the in-flight
    // CLEANUP, not sandbox startup (a disposing-while-starting instance is
    // not yet registered and would not be disposed).
    const warm = await run(manager, "echo warmup-dispose", dir);
    assert.equal(warm.exitCode, 0);

    // Start a command whose cleanup will be in flight for ~3 s (SIGTERM-
    // ignoring background child; the leader exits immediately).
    const execPromise = manager
      .exec(`( trap '' TERM; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`, dir, {
        onData: () => {},
      })
      .catch(() => {
        // Disposal tears the transport down mid-cleanup: the pending
        // request is failed — that is the expected bounded outcome.
      });

    // Let the command start and automatic cleanup enter its grace period.
    await sleep(800);

    const t0 = Date.now();
    await manager.dispose();
    const disposeElapsed = Date.now() - t0;

    // Bounded shutdown: graceful attempt + force kill + brief wait.
    assert.ok(disposeElapsed < 8000, `dispose() took ${disposeElapsed} ms — must stay bounded`);
    assert.equal(manager.getInstanceCount(), 0);

    // The pending request settles (rejected by transport teardown).
    await execPromise;

    // Host-side proof: namespace teardown killed every sandboxed process,
    // including the background child that was mid-cleanup.
    await waitFor(() => !hostProcessExists(marker), 5000, `background ${marker} to be gone after dispose`);
  });
});
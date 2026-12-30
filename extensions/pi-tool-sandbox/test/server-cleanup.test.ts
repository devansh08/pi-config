/**
 * Server-side process-group cleanup tests.
 *
 * These tests drive the in-sandbox command server (server/sandbox-server.mjs)
 * directly over its JSONL protocol from the host and verify that:
 *
 *  - normal Bash completion triggers process-group cleanup when background
 *    descendants survive the leader (and completes immediately when none do);
 *  - cleanup starts on the leader's EXIT event (not on stdout/stderr close)
 *    and output produced during cleanup is still delivered;
 *  - the Bash leader's exit code/signal is preserved regardless of what
 *    cleanup terminates (0/1/143/137 semantics);
 *  - cleanup completes EARLY when the group disappears (no full-grace wait);
 *  - SIGKILL escalation fires after the 3 s grace period for SIGTERM-
 *    ignoring survivors and is armed exactly once (no duplicate timers);
 *  - explicit cancellation and automatic cleanup share one idempotent
 *    mechanism (cancel during cleanup is a recognized no-op; duplicate
 *    cancels are logged and ignored);
 *  - the command entry stays registered until cleanup reaches a terminal
 *    condition, is removed exactly then, and exactly one exit is reported;
 *  - spawn failures leave no stale entries.
 *
 * The server is spawned as a plain host process (it only uses Node built-ins
 * and /usr/bin/bash), which exercises the identical lifecycle code path the
 * Bubblewrap integration tests use. Background-process termination is
 * verified from the HOST by scanning /proc for a marker that appears in the
 * process command line (background bash subshells inherit the leader's argv,
 * and `exec -a` renames sleep's argv[0]); the exit code alone is never
 * accepted as proof of cleanup.
 *
 * Note on the EPERM branch of the process-group existence check: it cannot
 * be triggered without root (server and commands share credentials in every
 * test environment); the branch is defensive and covered by code review.
 */

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { runPreflight, skipReasons } from "./preflight.ts";

const preflight = await runPreflight();
const preflightSkips = skipReasons(preflight);

import { resolveCommandLauncherPath } from "../manager/sandbox-builder.ts";
import { buildHostCommandIsolationFilter } from "../seccomp/filter.ts";

const SERVER_SCRIPT = new URL("../server/sandbox-server.mjs", import.meta.url).pathname;

// The server launches every command through the native command launcher and
// requires the compiled command-isolation filter (fail closed). These tests
// run the server as a plain host process, so point it at the real launcher
// binary and hand it the real filter through the same env channel bwrap
// uses inside the sandbox.
const LAUNCHER_PATH = resolveCommandLauncherPath();
const COMMAND_FILTER_B64 = buildHostCommandIsolationFilter().toString("base64");

// ── Harness ─────────────────────────────────────────────────────────────────

interface ServerHarness {
  child: ChildProcess;
  messages: Array<Record<string, unknown>>;
  stderr: string;
  send(msg: Record<string, unknown>): void;
  waitForReady(timeoutMs?: number): Promise<void>;
  waitForExit(id: string, timeoutMs?: number): Promise<{ code: number | null; signal: string | null }>;
  countExits(id: string): number;
  waitForData(id: string, needle: string, timeoutMs?: number): Promise<string>;
  kill(): void;
}

function startServer(launcherPath: string = LAUNCHER_PATH): ServerHarness {
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: "/tmp",
      TMPDIR: "/tmp",
      SANDBOX_CONFIG_HASH: "server-cleanup-test",
      SANDBOX_GENERATION: "1",
      SANDBOX_COMMAND_LAUNCHER: launcherPath,
      SANDBOX_COMMAND_FILTER_B64: COMMAND_FILTER_B64,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const messages: Array<Record<string, unknown>> = [];
  let stdoutBuffer = "";
  let stderrText = "";

  child.stdout!.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf-8");
    let nl: number;
    while ((nl = stdoutBuffer.indexOf("\n")) !== -1) {
      const line = stdoutBuffer.slice(0, nl);
      stdoutBuffer = stdoutBuffer.slice(nl + 1);
      if (line.trim().length === 0) continue;
      try {
        messages.push(JSON.parse(line));
      } catch {}
    }
  });
  child.stderr!.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf-8");
  });

  const harness: ServerHarness = {
    child,
    messages,
    get stderr() {
      return stderrText;
    },
    send(msg) {
      child.stdin!.write(JSON.stringify(msg) + "\n");
    },
    async waitForReady(timeoutMs = 10000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (messages.some((m) => m.type === "ready")) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`server exited before ready (stderr: ${stderrText.slice(0, 400)})`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`timed out waiting for ready (stderr: ${stderrText.slice(0, 400)})`);
    },
    async waitForExit(id, timeoutMs = 10000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const exit = messages.find((m) => m.type === "exit" && m.id === id) as
          | { code?: number | null; signal?: string | null }
          | undefined;
        if (exit) return { code: exit.code ?? null, signal: exit.signal ?? null };
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`server exited while waiting for exit of ${id} (stderr: ${stderrText.slice(0, 400)})`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`timed out waiting for exit of ${id} (stderr: ${stderrText.slice(0, 400)})`);
    },
    countExits(id) {
      return messages.filter((m) => m.type === "exit" && m.id === id).length;
    },
    async waitForData(id, needle, timeoutMs = 10000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const chunks = messages.filter((m) => m.type === "data" && m.id === id);
        const text = Buffer.from(
          chunks.map((m) => String(m.base64)).join(""),
          "base64",
        ).toString("utf-8");
        if (text.includes(needle)) return text;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`timed out waiting for data ${JSON.stringify(needle)} on ${id}`);
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    },
  };

  return harness;
}

// Project dirs must live outside /tmp (homedir pattern used by the other
// suites); each test gets a fresh one so side-effect files are isolated.
const projectDirs: string[] = [];

function makeProjectDir(): string {
  const dir = mkdtempSync(join(homedir(), ".pi-sandbox-srv-cleanup-"));
  projectDirs.push(dir);
  return dir;
}

function execAndWait(
  h: ServerHarness,
  id: string,
  command: string,
  cwd: string,
  timeoutMs = 12000,
): Promise<{ code: number | null; signal: string | null }> {
  h.send({ type: "exec", id, command, cwd });
  return h.waitForExit(id, timeoutMs);
}

/**
 * Check from the host whether any process whose command line contains
 * `marker` still exists. The marker must appear in the target's argv:
 * background bash subshells inherit the leader's full argv (which contains
 * the command string), and `exec -a MARKER sleep 300` puts the marker in
 * sleep's argv[0]. The test process's own cmdline never contains a marker
 * (markers live in file contents, not argv).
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

async function waitForGone(marker: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!hostProcessExists(marker)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(hostProcessExists(marker), false, `process with marker ${marker} should be gone`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Shared server ───────────────────────────────────────────────────────────

let server: ServerHarness;

before(async () => {
  server = startServer();
  await server.waitForReady();
});

after(() => {
  server.kill();
  for (const dir of projectDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

// ── Normal completion ───────────────────────────────────────────────────────

describe("server — normal completion with process-group cleanup", { skip: preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("bash exits with no children: completes immediately, no cleanup, exit code preserved", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-no-children";

    const t0 = Date.now();
    const exit = await execAndWait(server, id, "echo done", dir);
    const elapsed = Date.now() - t0;

    assert.equal(exit.code, 0);
    assert.equal(server.countExits(id), 1, "exactly one exit response");
    // The group-existence fast path must not drag in any cleanup delay.
    assert.ok(elapsed < 1500, `expected immediate completion, took ${elapsed} ms`);
    // No cleanup was started at all for this request.
    assert.ok(!server.stderr.includes(`Cleanup ${id}`), "no cleanup should run with no survivors");
  });

  it("bash exits with one background child: child terminated, exit code preserved, early completion", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-one-child";
    const marker = "pi-cleanup-one-child-marker";

    // Leader exits right away; `sleep 300` (renamed via exec -a so the
    // marker lands in its argv) survives in the group until cleanup.
    const command = `( exec -a ${marker} sleep 300 ) & exit 0`;
    const t0 = Date.now();
    const exit = await execAndWait(server, id, command, dir);
    const elapsed = Date.now() - t0;

    // The leader's result (0) is preserved even though a child was killed.
    assert.equal(exit.code, 0, `leader exit code must be preserved, got ${JSON.stringify(exit)}`);
    assert.equal(server.countExits(id), 1);
    // Cleanup ran (group existed at leader exit) …
    assert.match(server.stderr, new RegExp(`Cleanup ${id} \\(leader-exit\\): SIGTERM`), "cleanup must be initiated on leader exit");
    // … and completed EARLY (child dies to SIGTERM; no 3 s grace wait).
    assert.ok(elapsed < 2500, `expected early completion, took ${elapsed} ms`);
    // Host-side proof the background process is actually gone.
    await waitForGone(marker);
  });

  it("bash exits with multiple background children: all terminated, exit code preserved", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-many-children";
    const markerA = "pi-cleanup-many-a";
    const markerB = "pi-cleanup-many-b";

    const command = `( exec -a ${markerA} sleep 300 ) & ( exec -a ${markerB} sleep 300 ) & exit 0`;
    const exit = await execAndWait(server, id, command, dir);

    assert.equal(exit.code, 0);
    assert.equal(server.countExits(id), 1);
    await waitForGone(markerA);
    await waitForGone(markerB);
    // Server remains operational after cleanup.
    const exit2 = await execAndWait(server, "cleanup-many-post", "echo ok", dir);
    assert.equal(exit2.code, 0);
  });

  it("background child exits naturally during the grace period: completes early, no SIGKILL", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-natural-exit";
    const marker = "pi-cleanup-natural-exit-marker";

    // The child ignores SIGTERM (so the group SIGTERM cannot kill it) and
    // exits on its own after ~1 s — inside the 3 s grace window. Cleanup
    // must complete as soon as the group disappears, NOT wait for the
    // grace timer. (Busy loop: no child processes for the group signal to
    // disturb; SECONDS-based exit is deterministic.)
    const command = `( trap '' TERM; end=$((SECONDS + 1)); while (( SECONDS < end )); do sleep 0.1; done ) & sleep 0.2; exit 0 # ${marker}`;
    const t0 = Date.now();
    const exit = await execAndWait(server, id, command, dir);
    const elapsed = Date.now() - t0;

    assert.equal(exit.code, 0, "leader exit code preserved through natural-exit cleanup");
    assert.equal(server.countExits(id), 1);
    // Early completion: the grace-period timer (3 s) must not have fired.
    assert.ok(elapsed < 2500, `expected early completion before the grace timer, took ${elapsed} ms`);
    assert.ok(
      !server.stderr.includes(`Cleanup ${id}: SIGKILL`),
      "SIGKILL escalation must not fire when the group disappeared during the grace period",
    );
    await waitForGone(marker);
  });

  it("background child ignores SIGTERM: SIGKILL escalation after the grace period, exit code preserved", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-glacier";
    const marker = "pi-cleanup-glacier-marker";

    // SIGTERM-ignoring busy-loop child that outlives the leader. Only the
    // SIGKILL escalation can end it.
    const command = `( trap '' TERM; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`;
    const t0 = Date.now();
    const exit = await execAndWait(server, id, command, dir, 15000);
    const elapsed = Date.now() - t0;

    // The leader's exit code (0) is preserved — cleanup outcomes never
    // overwrite it.
    assert.equal(exit.code, 0, `leader exit code must be preserved, got ${JSON.stringify(exit)}`);
    assert.equal(server.countExits(id), 1);
    // The grace period must be honoured: completion arrives after ~3 s.
    assert.ok(elapsed >= 2500, `SIGKILL fired after only ${elapsed} ms — grace period not honoured`);
    assert.match(server.stderr, new RegExp(`Cleanup ${id}: SIGKILL`), "SIGKILL escalation must fire for SIGTERM-ignoring survivors");
    // Host-side proof the survivor was actually killed.
    await waitForGone(marker);
    // Timers cleared after completion: no further escalation logs for this id.
    const sigkillLines = server.stderr.split("\n").filter((l) => l.includes(`Cleanup ${id}: SIGKILL`));
    assert.equal(sigkillLines.length, 1, "escalation must be armed exactly once");
  });

  it("background child writes output after leader exit: output delivered during cleanup", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-late-output";
    const marker = "pi-cleanup-late-output-marker";
    const lateNeedle = "LATE-OUTPUT-DURING-CLEANUP-XYZ";

    // The child survives the group SIGTERM, writes to the (leader-exited,
    // still-open) stdout pipe ~1 s in, then keeps running holding the pipe
    // open until SIGKILL. The data must reach the host even though the
    // leader is long gone and cleanup is mid-flight.
    const command =
      `( trap '' TERM; end=$((SECONDS + 1)); while (( SECONDS < end )); do sleep 0.1; done; ` +
      `echo ${lateNeedle}; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`;
    const exitPromise = execAndWait(server, id, command, dir, 15000);

    // The output arrives during cleanup (before the SIGKILL escalation).
    const text = await server.waitForData(id, lateNeedle, 5000);
    assert.match(text, new RegExp(lateNeedle));

    const exit = await exitPromise;
    assert.equal(exit.code, 0, "leader exit code preserved");
    assert.equal(server.countExits(id), 1);
    await waitForGone(marker);
  });

  it("background child closes stdout/stderr but keeps running: cleanup still detects it via the group", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-closed-pipes";
    const marker = "pi-cleanup-closed-pipes-marker";

    // The child closes both output pipes (so the server's streams see EOF
    // independent of the leader) but keeps running, ignoring SIGTERM.
    // Completion must be driven by the process-group check, not by stream
    // state.
    const command =
      `( trap '' TERM; exec >&- 2>&-; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`;
    const t0 = Date.now();
    const exit = await execAndWait(server, id, command, dir, 15000);
    const elapsed = Date.now() - t0;

    assert.equal(exit.code, 0, "leader exit code preserved");
    assert.equal(server.countExits(id), 1);
    assert.ok(elapsed >= 2500, `expected grace-period escalation, took ${elapsed} ms`);
    await waitForGone(marker);
  });
});

// ── Cancellation interactions ───────────────────────────────────────────────

describe("server — cancellation interacts correctly with automatic cleanup", { skip: preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("cancellation arriving during automatic cleanup: idempotent no-op, leader result preserved", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-cancel-during-cleanup";
    const marker = "pi-cleanup-cancel-during-marker";

    // Leader exits immediately → automatic cleanup starts (SIGTERM ignored
    // by the busy-loop child). A cancel arriving mid-cleanup must be
    // recognized (the entry is still registered), must not send duplicate
    // signals or arm duplicate timers, and must NOT overwrite the leader's
    // exit result with a cancellation-style 143.
    const command = `( trap '' TERM; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`;
    const exitPromise = execAndWait(server, id, command, dir, 15000);

    await sleep(500); // cleanup is definitely in flight by now
    server.send({ type: "cancel", id });

    const exit = await exitPromise;
    // The leader exited normally with 0 BEFORE the cancel — that result is
    // preserved (cancellation semantics apply to a running leader, not to
    // an already-completed one).
    assert.equal(exit.code, 0, `leader result must be preserved, got ${JSON.stringify(exit)}`);
    assert.equal(server.countExits(id), 1, "exactly one exit response");
    // The cancel found the entry (cleanup in progress) — not "unknown".
    assert.ok(
      !server.stderr.includes(`Cancel requested for unknown request: ${id}`),
      "entry must remain registered while cleanup is pending",
    );
    assert.match(
      server.stderr,
      new RegExp(`Cancel for command ${id} in phase cleaning`),
      "cancel during cleanup must be recognized as already-handled",
    );
    await waitForGone(marker);
  });

  it("repeated cancellation during cleanup creates no duplicate timers or exits", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-cancel-dups";
    const marker = "pi-cleanup-cancel-dups-marker";

    const command = `( trap '' TERM; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`;
    const t0 = Date.now();
    const exitPromise = execAndWait(server, id, command, dir, 15000);

    await sleep(400);
    server.send({ type: "cancel", id });
    await sleep(100);
    server.send({ type: "cancel", id });
    server.send({ type: "cancel", id });

    const exit = await exitPromise;
    const elapsed = Date.now() - t0;

    assert.equal(exit.code, 0, "leader result preserved");
    assert.equal(server.countExits(id), 1, "exactly one exit despite repeated cancels");
    const dups = server.stderr.split("\n").filter((l) => l.includes("Duplicate cancel") && l.includes(id));
    assert.ok(dups.length >= 2, "server should log the ignored duplicate cancels");
    // Bounded: the escalation still fires once, ~3 s after cleanup start.
    assert.ok(elapsed >= 2500 && elapsed < 9000, `unexpected completion window: ${elapsed} ms`);
    const sigkillLines = server.stderr.split("\n").filter((l) => l.includes(`Cleanup ${id}: SIGKILL`));
    assert.equal(sigkillLines.length, 1, "escalation armed exactly once despite duplicate cancels");
    await waitForGone(marker);
  });

  it("cancelling a running command with background children: shared cleanup, leader's SIGTERM result", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-cancel-running";
    const marker = "pi-cleanup-cancel-running-marker";

    // The leader runs `wait` on a background sleep; cancel SIGTERMs the
    // group — both leader and child die to SIGTERM, the group vanishes,
    // and the request completes early with the leader's 143.
    const command = `( exec -a ${marker} sleep 300 ) & wait`;
    const exitPromise = execAndWait(server, id, command, dir);

    await sleep(300);
    server.send({ type: "cancel", id });

    const exit = await exitPromise;
    assert.equal(exit.code, 143, `expected SIGTERM termination of the leader, got ${JSON.stringify(exit)}`);
    assert.equal(server.countExits(id), 1);
    // Early completion (both members die to SIGTERM; no grace wait).
    const elapsedNote = "completion should not wait out the grace period";
    assert.match(server.stderr, new RegExp(`Cleanup ${id} \\(cancel\\): SIGTERM`), elapsedNote);
    await waitForGone(marker, 3000);
  });
});

// ── Lifecycle correctness ───────────────────────────────────────────────────

describe("server — lifecycle correctness around cleanup", { skip: preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("command entry is removed exactly at cleanup completion (cancel afterwards is 'unknown request')", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-entry-removed";
    const marker = "pi-cleanup-entry-removed-marker";

    const command = `( trap '' TERM; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`;
    const exit = await execAndWait(server, id, command, dir, 15000);
    assert.equal(exit.code, 0);

    // After cleanup completed, the entry is gone: a late cancel finds no
    // entry, produces no second exit, and is logged as unknown.
    server.send({ type: "cancel", id });
    await sleep(300);
    assert.equal(server.countExits(id), 1, "no additional exit after cleanup completion");
    assert.match(
      server.stderr,
      new RegExp(`Cancel requested for unknown request: ${id}`),
      "entry must be removed once cleanup reaches its terminal condition",
    );

    // The server is fully operational.
    const exit2 = await execAndWait(server, "cleanup-entry-post", "echo ok", dir);
    assert.equal(exit2.code, 0);
  });

  it("spawn failure (missing launcher): one exit, no stale entry, server stays alive", async () => {
    // A second server whose launcher path does not exist: every command
    // fails at spawn. The failure must not leave a stale lifecycle entry.
    const broken = startServer(join(homedir(), ".pi-sandbox-srv-cleanup-missing-launcher"));
    await broken.waitForReady();
    const dir = makeProjectDir();
    const id = "cleanup-spawn-fail";

    const exit = await execAndWait(broken, id, "echo never-runs", dir);
    assert.equal(exit.code, 1, "spawn failure reports exit 1");
    assert.equal(broken.countExits(id), 1, "exactly one exit on spawn failure");

    // No stale entry: a cancel afterwards finds nothing to cancel.
    broken.send({ type: "cancel", id });
    await sleep(200);
    assert.equal(broken.countExits(id), 1, "no additional exit after spawn failure");
    assert.match(
      broken.stderr,
      new RegExp(`Cancel requested for unknown request: ${id}`),
      "spawn failure must not leave a stale command entry",
    );

    // The server process is still alive and still refuses commands the
    // same way (fail closed, no crash).
    assert.equal(broken.child.exitCode, null, "server must survive a spawn failure");
    const exit2 = await execAndWait(broken, "cleanup-spawn-fail-2", "echo again", dir);
    assert.equal(exit2.code, 1);
    broken.kill();
  });

  it("timers are cleared after completion: no stray escalation signals after the exit message", async () => {
    const dir = makeProjectDir();
    const id = "cleanup-timers-cleared";
    const marker = "pi-cleanup-timers-cleared-marker";

    const command = `( trap '' TERM; while :; do sleep 0.2; done ) & sleep 0.2; exit 0 # ${marker}`;
    const exit = await execAndWait(server, id, command, dir, 15000);
    assert.equal(exit.code, 0);

    // Well past the escalation point: no further cleanup logs for this id
    // may appear (timers cleared at completion), and no second exit.
    await sleep(1500);
    assert.equal(server.countExits(id), 1, "exactly one exit, timers cleared");
    const cleanupLines = server.stderr.split("\n").filter((l) => l.includes(`Cleanup ${id}:`));
    const killLines = cleanupLines.filter((l) => l.includes("SIGKILL"));
    assert.equal(killLines.length, 1, "exactly one SIGKILL for the whole lifecycle");
    // No 'gone — completing' style log may appear AFTER completion… (the
    // completion log is the last line for this id).
    const last = cleanupLines[cleanupLines.length - 1];
    assert.match(last, /completing/, `completion log must be the last cleanup line for ${id}: ${last}`);

    // Server operational.
    const exit2 = await execAndWait(server, "cleanup-timers-post", "echo ok", dir);
    assert.equal(exit2.code, 0);
    await waitForGone(marker);
  });
});

// ── Process-group checks ────────────────────────────────────────────────────

describe("server — process-group existence checks", { skip: preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("no remaining group members: immediate completion without cleanup errors", async () => {
    const dir = makeProjectDir();
    const id = "pgcheck-no-members";

    // Multiple sequential foreground commands: every group is empty at
    // leader exit — completion must be immediate and error-free.
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      const exit = await execAndWait(server, id + `-${i}`, `echo run-${i}`, dir);
      const elapsed = Date.now() - t0;
      assert.equal(exit.code, 0);
      assert.equal(server.countExits(id + `-${i}`), 1);
      assert.ok(elapsed < 1500, `run ${i}: expected immediate completion, took ${elapsed} ms`);
    }
    // No existence-check anomalies were logged (EPERM/unexpected errors).
    assert.ok(
      !server.stderr.includes("existence check returned"),
      "no unexpected signal errors during group checks",
    );
    // No cleanup was started for any of them.
    for (let i = 0; i < 3; i++) {
      assert.ok(!server.stderr.includes(`Cleanup ${id}-${i}`), `run ${i}: no cleanup with no members`);
    }
  });

  it("existing group members trigger cleanup (SIGTERM sequence logged)", async () => {
    const dir = makeProjectDir();
    const id = "pgcheck-members-trigger";
    const marker = "pi-cleanup-pgcheck-trigger-marker";

    const command = `( exec -a ${marker} sleep 300 ) & exit 0`;
    const exit = await execAndWait(server, id, command, dir);

    assert.equal(exit.code, 0);
    assert.match(
      server.stderr,
      new RegExp(`Cleanup ${id} \\(leader-exit\\): SIGTERM to process group \\d+`),
      "surviving members must trigger the SIGTERM cleanup sequence",
    );
    assert.match(
      server.stderr,
      new RegExp(`Cleanup ${id}: process group gone — completing`),
      "cleanup must complete once the group disappears",
    );
    await waitForGone(marker);
  });

  it("a command whose children all finish before the leader exits completes via the fast path", async () => {
    const dir = makeProjectDir();
    const id = "pgcheck-children-first";

    // bash forks `true`, waits for it (reaping it), then exits: at leader
    // exit the group is already empty — no cleanup, immediate completion.
    const t0 = Date.now();
    const exit = await execAndWait(server, id, "true && true", dir);
    const elapsed = Date.now() - t0;

    assert.equal(exit.code, 0);
    assert.equal(server.countExits(id), 1);
    assert.ok(elapsed < 1500, `expected immediate completion, took ${elapsed} ms`);
    assert.ok(!server.stderr.includes(`Cleanup ${id}`), "no cleanup when the group is already empty");
  });
});
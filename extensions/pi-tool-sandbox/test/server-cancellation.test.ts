/**
 * Server-side cancellation lifecycle tests.
 *
 * These tests drive the in-sandbox command server (server/sandbox-server.mjs)
 * directly over its JSONL protocol from the host and verify the cancellation lifecycle:
 *
 *  - cancellation during working-directory validation cannot be lost
 *    (the regression window: exec accepted → validator spawned → cancel
 *    arrives → command must NOT start);
 *  - cancellation immediately after Bash spawns and of a running command;
 *  - duplicate cancellation messages are idempotent;
 *  - normal command exit racing with cancellation;
 *  - SIGTERM termination (exit 143) and SIGKILL escalation after the 3 s
 *    grace period (exit 137);
 *  - process-group cleanup: SIGKILL reaches group members that ignore
 *    SIGTERM AND that outlive the Bash leader (the old implementation
 *    dropped the command from activeCommands on the leader's exit, which
 *    skipped surviving group members);
 *  - exactly one exit response per execution request.
 *
 * The server is spawned as a plain host process (it only uses Node built-ins
 * and /usr/bin/bash), which exercises the identical cancellation code path
 * the Bubblewrap integration tests use.
 */

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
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
  sendRaw(text: string): void;
  waitForReady(timeoutMs?: number): Promise<void>;
  waitForExit(id: string, timeoutMs?: number): Promise<{ code: number | null; signal: string | null }>;
  countExits(id: string): number;
  waitForData(id: string, needle: string, timeoutMs?: number): Promise<string>;
  kill(): void;
}

function startServer(): ServerHarness {
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: "/tmp",
      TMPDIR: "/tmp",
      SANDBOX_CONFIG_HASH: "server-cancel-test",
      SANDBOX_GENERATION: "1",
      SANDBOX_COMMAND_LAUNCHER: LAUNCHER_PATH,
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
    sendRaw(text) {
      child.stdin!.write(text);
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
  const dir = mkdtempSync(join(homedir(), ".pi-sandbox-srv-cancel-"));
  projectDirs.push(dir);
  return dir;
}

function execAndWait(
  h: ServerHarness,
  id: string,
  command: string,
  cwd: string,
  timeoutMs = 10000,
): Promise<{ code: number | null; signal: string | null }> {
  h.send({ type: "exec", id, command, cwd });
  return h.waitForExit(id, timeoutMs);
}

/** Read the state char of a process from /proc (null if gone). */
function procState(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    // The comm field can contain spaces/parens; the state is the first
    // field after the final ')'.
    const afterComm = stat.slice(stat.lastIndexOf(")") + 1);
    return afterComm.split(" ")[0].trim();
  } catch {
    return null;
  }
}

/** Alive = exists in /proc and is not a zombie awaiting reaping. */
function isAlive(pid: number): boolean {
  const s = procState(pid);
  return s !== null && s !== "Z";
}

// ── Tests ───────────────────────────────────────────────────────────────────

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

describe("server — cancellation during working-directory validation", { skip: preflightSkips.detach }, () => {
  it("exec+cancel in one batch: the command never starts (regression: cancellation was lost in the validation window)", async () => {
    const dir = makeProjectDir();
    const id = "cancel-during-validation";

    // Both messages are written in a SINGLE batch, so the server processes
    // the exec (registering the entry and spawning the cwd validator
    // asynchronously) and then the cancel — while the validator is still in
    // flight. This deterministically hits the exact window in which the old
    // implementation lost the cancellation (no activeCommands entry yet).
    server.sendRaw(
      JSON.stringify({ type: "exec", id, command: "echo pwned > pwned.txt", cwd: dir }) + "\n" +
      JSON.stringify({ type: "cancel", id }) + "\n",
    );

    const exit = await server.waitForExit(id, 10000);
    // Cancellation accepted during validation is reported as a SIGTERM
    // termination, mirroring a running command.
    assert.equal(exit.code, 143, `expected 143 (SIGTERM), got ${JSON.stringify(exit)}`);
    assert.equal(exit.signal, "SIGTERM");
    assert.equal(server.countExits(id), 1, "exactly one exit response");

    // The actual Bash command must never have started.
    assert.equal(existsSync(join(dir, "pwned.txt")), false, "cancelled-during-validation command must not start");
    assert.match(server.stderr, /accepted during validation/, "server should report the validation-phase cancellation");

    // The server remains fully operational.
    const exit2 = await execAndWait(server, "post-validation", "echo alive", dir);
    assert.equal(exit2.code, 0);
    assert.equal(server.countExits("post-validation"), 1);
  });

  it("cancellation arriving while the validator is in flight cannot start the command (separate batches)", async () => {
    const dir = makeProjectDir();
    const id = "cancel-validation-batched-separately";

    // A long-running command: whichever phase the cancel lands in
    // (validation or running), the outcome must be a SIGTERM-style
    // termination (143) — never a normal completion.
    server.send({ type: "exec", id, command: "echo started > started.txt; sleep 30", cwd: dir });
    // Give the validator a head start, then cancel while it may still run.
    await new Promise((r) => setTimeout(r, 5));
    server.send({ type: "cancel", id });

    const exit = await server.waitForExit(id, 10000);
    assert.equal(exit.code, 143, `expected SIGTERM-style exit (143), got ${JSON.stringify(exit)}`);
    assert.equal(server.countExits(id), 1, "exactly one exit response");

    // If the server reports the cancellation was accepted during validation,
    // the command provably never started and left no side effect.
    if (server.stderr.includes(`Cancel ${id}: accepted during validation`)) {
      assert.equal(existsSync(join(dir, "started.txt")), false);
    }
  });
});

describe("server — cancellation of a running command", { skip: preflightSkips.detach }, () => {
  it("cancel immediately after Bash spawns terminates via SIGTERM (exit 143, exactly one exit)", async () => {
    const dir = makeProjectDir();
    const id = "cancel-after-spawn";

    const exitPromise = execAndWait(server, id, "sleep 30", dir);
    // The validator completes in a few ms; by 150 ms the Bash command is
    // definitely running.
    await new Promise((r) => setTimeout(r, 150));
    server.send({ type: "cancel", id });

    const exit = await exitPromise;
    assert.equal(exit.code, 143, `expected SIGTERM exit (143), got ${JSON.stringify(exit)}`);
    assert.equal(server.countExits(id), 1, "exactly one exit response per request");
  });

  it("cancelling a running command that already streamed output still reports SIGTERM termination", async () => {
    const dir = makeProjectDir();
    const id = "cancel-with-output";

    const exitPromise = execAndWait(server, id, "echo starting; sleep 30", dir);
    const text = await server.waitForData(id, "starting");
    assert.match(text, /starting/);

    server.send({ type: "cancel", id });
    const exit = await exitPromise;
    assert.equal(exit.code, 143);
    assert.equal(server.countExits(id), 1);
  });

  it("duplicate cancellation messages are idempotent (one exit, no duplicate escalation)", async () => {
    const dir = makeProjectDir();
    const id = "cancel-dup";

    const exitPromise = execAndWait(server, id, "sleep 30", dir);
    await new Promise((r) => setTimeout(r, 150));
    server.send({ type: "cancel", id });
    server.send({ type: "cancel", id });
    server.send({ type: "cancel", id });

    const exit = await exitPromise;
    assert.equal(exit.code, 143);
    assert.equal(server.countExits(id), 1, "still exactly one exit response");

    // The duplicate cancels were recognized and ignored.
    const duplicates = server.stderr.split("\n").filter((l) => l.includes("Duplicate cancel") && l.includes(id));
    assert.ok(duplicates.length >= 2, "server should log the ignored duplicate cancels");

    // Server remains operational.
    const exit2 = await execAndWait(server, "post-dup", "echo ok", dir);
    assert.equal(exit2.code, 0);
  });
});

describe("server — normal exit racing with cancellation", { skip: preflightSkips.detach }, () => {
  it("cancel after the command completed is a no-op with exactly one exit", async () => {
    const dir = makeProjectDir();
    const id = "race-normal-exit";

    const exit = await execAndWait(server, id, "true", dir);
    assert.equal(exit.code, 0);
    assert.equal(server.countExits(id), 1);

    // Cancel after completion: no second exit, no crash.
    server.send({ type: "cancel", id });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(server.countExits(id), 1, "no additional exit message");
    assert.match(server.stderr, /Cancel requested for unknown request/, "completed command is no longer tracked");

    // Server still operational.
    const exit2 = await execAndWait(server, "post-race", "echo ok", dir);
    assert.equal(exit2.code, 0);
  });

  it("cancel for an unknown request id does not disturb the server", async () => {
    server.send({ type: "cancel", id: "req-never-existed" });
    await new Promise((r) => setTimeout(r, 100));

    const dir = makeProjectDir();
    const exit = await execAndWait(server, "post-unknown-cancel", "echo ok", dir);
    assert.equal(exit.code, 0);
  });
});

describe("server — SIGKILL escalation after the 3 s grace period", { skip: preflightSkips.detach }, () => {
  it("a command ignoring SIGTERM is SIGKILLed after ~3 s (exit 137, exactly one exit)", async () => {
    const dir = makeProjectDir();
    const id = "cancel-kill-escalation";

    // bash traps (ignores) SIGTERM; only SIGKILL can stop it.
    const exitPromise = execAndWait(
      server,
      id,
      "trap '' TERM; while :; do sleep 0.2; done",
      dir,
      15000,
    );
    await new Promise((r) => setTimeout(r, 150));

    const cancelAt = Date.now();
    server.send({ type: "cancel", id });

    const exit = await exitPromise;
    assert.equal(exit.code, 137, `expected SIGKILL escalation (137), got ${JSON.stringify(exit)}`);
    assert.equal(server.countExits(id), 1, "exactly one exit response");

    // The escalation must respect the grace period — not be instantaneous.
    const elapsed = Date.now() - cancelAt;
    assert.ok(elapsed >= 2500, `SIGKILL fired after only ${elapsed} ms — grace period not honoured`);
  });
});

describe("server — process-group cleanup", { skip: preflightSkips.detach }, () => {
  it("SIGKILL reaches group members that outlive the Bash leader (completion waits for cleanup)", async () => {
    const dir = makeProjectDir();
    const id = "cancel-group-survivor";

    // The Bash leader will die immediately on SIGTERM (no trap), but a
    // group member that ignores SIGTERM survives until the SIGKILL
    // escalation. The old implementation removed the command from
    // activeCommands on the leader's exit, so the escalation timer found
    // nothing and skipped the survivor. The survivor keeps looping (fresh
    // sleep children keep dying to the group SIGTERM, but the subshell
    // itself ignores it) so it is still alive when escalation fires.
    const command = `( echo $BASHPID > "$PWD/gracier.pid"; trap '' TERM; while :; do sleep 0.2; done ) & wait`;
    const exitPromise = execAndWait(server, id, command, dir, 10000);

    await new Promise((r) => setTimeout(r, 150));
    const cancelAt = Date.now();
    server.send({ type: "cancel", id });

    // The survivor recorded its pid. The Bash leader dies via SIGTERM well
    // before the escalation, but the survivor ignores SIGTERM — at
    // cancel+600 ms it must still be alive: the leader's exit alone must
    // not skip it.
    const glacierFile = join(dir, "gracier.pid");
    await new Promise((r) => setTimeout(r, 450));
    assert.ok(existsSync(glacierFile), "survivor should have recorded its pid");
    const glacierPid = Number(readFileSync(glacierFile, "utf-8").trim());
    assert.ok(glacierPid > 0);
    assert.ok(isAlive(glacierPid), `group survivor (pid ${glacierPid}) should still be running before escalation`);

    // Completion now waits for process-group cleanup: the exit message is
    // only reported once the survivor has been killed by the SIGKILL
    // escalation — so it arrives AFTER the 3 s grace period, carrying the
    // leader's SIGTERM result (143).
    const exit = await exitPromise;
    assert.equal(exit.code, 143, `leader's SIGTERM result must be preserved, got ${JSON.stringify(exit)}`);
    const elapsed = Date.now() - cancelAt;
    assert.ok(
      elapsed >= 2500,
      `exit must not be reported before cleanup completed (elapsed ${elapsed} ms — escalation grace not honoured)`,
    );
    assert.equal(server.countExits(id), 1, "exactly one exit response");

    // The surviving group member was killed by the SIGKILL escalation
    // targeting the process GROUP — even though the leader exited long ago.
    assert.ok(!isAlive(glacierPid), `group survivor (pid ${glacierPid}) must be killed by the escalation`);

    // The server tracks the command as done and remains operational.
    const exit2 = await execAndWait(server, "post-group", "echo ok", dir);
    assert.equal(exit2.code, 0);
  });
});

describe("server — exactly one exit response per execution request", { skip: preflightSkips.detach }, () => {
  it("normal command: one exit", async () => {
    const dir = makeProjectDir();
    const id = "one-exit-normal";
    await execAndWait(server, id, "echo hi", dir);
    assert.equal(server.countExits(id), 1);
  });

  it("invalid (relative) cwd: one exit, no hang, server operational", async () => {
    const id = "one-exit-relative-cwd";
    // A relative cwd is rejected synchronously by the absolute-path check.
    server.send({ type: "exec", id, command: "echo x", cwd: "relative/dir" });
    const ex = await server.waitForExit(id, 5000);
    assert.equal(ex.code, 126);
    assert.equal(server.countExits(id), 1);
    const exit2 = await execAndWait(server, "post-relative", "echo ok", makeProjectDir());
    assert.equal(exit2.code, 0);
  });

  it("nonexistent absolute cwd: one exit (126), server operational", async () => {
    const dir = makeProjectDir();
    const id = "one-exit-bad-cwd";
    server.send({ type: "exec", id, command: "echo x", cwd: join(dir, "does-not-exist") });
    const ex = await server.waitForExit(id, 5000);
    assert.equal(ex.code, 126);
    assert.equal(server.countExits(id), 1);
    const exit2 = await execAndWait(server, "post-bad-cwd", "echo ok", dir);
    assert.equal(exit2.code, 0);
  });

  it("cancelled command: exactly one exit even with repeated cancels during escalation", async () => {
    const dir = makeProjectDir();
    const id = "one-exit-cancelled";
    const exitPromise = execAndWait(
      server,
      id,
      "trap '' TERM; while :; do sleep 0.2; done",
      dir,
      15000,
    );
    await new Promise((r) => setTimeout(r, 150));
    server.send({ type: "cancel", id });
    // Fire more cancels while the escalation timer is armed.
    await new Promise((r) => setTimeout(r, 1000));
    server.send({ type: "cancel", id });
    server.send({ type: "cancel", id });

    const exit = await exitPromise;
    assert.equal(exit.code, 137);
    assert.equal(server.countExits(id), 1, "exactly one exit across all cancellations");
  });
});

describe("server — shutdown lifecycle with cancellations", { skip: preflightSkips.detach }, () => {
  it("server exits cleanly on shutdown after a cancelled command", async () => {
    const h = startServer();
    await h.waitForReady();
    const dir = makeProjectDir();

    const exitPromise = h.waitForExit("shutdown-cancel", 10000);
    h.send({ type: "exec", id: "shutdown-cancel", command: "sleep 30", cwd: dir });
    await new Promise((r) => setTimeout(r, 150));
    h.send({ type: "cancel", id: "shutdown-cancel" });
    const exit = await exitPromise;
    assert.equal(exit.code, 143);

    // Graceful shutdown: the server drains and exits.
    h.send({ type: "shutdown" });
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), 8000);
      h.child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    assert.equal(code, 0, "server should exit cleanly after draining");
    rmSync(dir, { recursive: true, force: true });
  });
});
// ── cwd validation: no shell injection, legitimate paths work (finding #2) ──

describe("server — cwd validation (fs.stat, no shell interpolation)", { skip: preflightSkips.detach }, () => {
  it("runs commands in legitimate directories containing shell metacharacters", async () => {
    const base = mkdtempSync(join(tmpdir(), "pi-cwd-meta-"));
    const weird = join(base, 'we"ird-$(name);dir`x');
    mkdirSync(weird);
    const h = startServer();
    try {
      await h.waitForReady();
      h.send({ type: "exec", id: "req-meta-1", command: "pwd", cwd: weird });
      const exit = await h.waitForExit("req-meta-1");
      assert.equal(exit.code, 0, `command in a path with quotes/metacharacters must run (got ${JSON.stringify(exit)})`);
      const data = await h.waitForData("req-meta-1", weird);
      assert.ok(data.includes(weird), "pwd must report the exact directory");
    } finally {
      h.kill();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("never evaluates command substitution embedded in the cwd", async () => {
    const base = mkdtempSync(join(tmpdir(), "pi-cwd-inject-"));
    const marker = join(base, "INJECTED");
    const h = startServer();
    try {
      await h.waitForReady();
      // A cwd that a shell would expand: the directory does not exist, and
      // (with the old bash -c probe) the substitution would have executed.
      const evilCwd = `/tmp/$(touch ${marker})`;
      h.send({ type: "exec", id: "req-inject-1", command: "echo SHOULD-NOT-RUN", cwd: evilCwd });
      const exit = await h.waitForExit("req-inject-1");
      assert.equal(exit.code, 126, "invalid cwd must be reported as 126");

      // Give any (erroneous) injected process time to run, then prove it
      // never did.
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(!existsSync(marker), "shell substitution in cwd must NEVER execute");
    } finally {
      h.kill();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("rejects a cwd that exists but is not a directory", async () => {
    const base = mkdtempSync(join(tmpdir(), "pi-cwd-file-"));
    const filePath = join(base, "afile");
    writeFileSync(filePath, "x");
    const h = startServer();
    try {
      await h.waitForReady();
      h.send({ type: "exec", id: "req-file-1", command: "echo SHOULD-NOT-RUN", cwd: filePath });
      const exit = await h.waitForExit("req-file-1");
      assert.equal(exit.code, 126, "a regular file is not a valid cwd");
    } finally {
      h.kill();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

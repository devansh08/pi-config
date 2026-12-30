/**
 * Tests for the native command launcher (launcher/command-launcher.c).
 *
 * These tests exercise the launcher binary directly — independently of the
 * full Bubblewrap integration — and verify the launcher's fail-closed behavior:
 *
 *  1. A valid filter is accepted (bash executes).
 *  2. An empty filter is rejected (bash does NOT execute).
 *  3. A malformed filter is rejected (bash does NOT execute).
 *  4. A kernel-rejected program (valid length, invalid structure) causes the
 *     launcher to exit without executing bash.
 *  5. A missing/unreadable filter descriptor causes failure.
 *  6. The launcher preserves the supplied working directory and environment.
 *  7. The launcher preserves the original argument boundaries (no
 *     reconstruction, no other shell).
 *  8. The launcher does not fork.
 *  9. Bash retains the launcher's PID, PGID and SID after execve() — the
 *     property the server's activeCommands tracking and process-group
 *     cancellation depend on.
 *
 * Additionally verified here: the installed filter is actually ENFORCED
 * (setsid/setpgid denied inside the executed bash) — otherwise tests 1-9
 * could pass with a launcher that silently skips installation.
 *
 * The launcher is spawned the same way the in-sandbox server spawns it:
 * detached (own session/process group), fourth stdio pipe = filter fd, with
 * the compiled command-isolation filter written to the pipe and closed.
 */

import { describe, it, after } from "node:test";
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

import { runPreflight, skipReasons } from "./preflight.ts";

const preflight = await runPreflight();
const preflightSkips = skipReasons(preflight);

import { resolveCommandLauncherPath } from "../manager/sandbox-builder.ts";
import { buildHostCommandIsolationFilter } from "../seccomp/filter.ts";

const LAUNCHER_PATH = resolveCommandLauncherPath();
const VALID_FILTER = buildHostCommandIsolationFilter();

// ── Harness ──────────────────────────────────────────────────────────────────

interface RunOptions {
  /** Filter bytes to deliver on fd 3. null ⇒ fd 3 closed in the child. */
  filter: Buffer | null;
  cwd?: string;
  env?: Record<string, string>;
  /** Extra argv passed to the launcher before the default bash command. */
  bashArgs?: string[];
}

interface RunResult {
  code: number | null;
  signal: string | null;
  out: string;
  err: string;
  pid: number;
}

/**
 * Spawn the launcher with a command delivered over a per-command filter
 * pipe (mirroring the server's spawn exactly) and collect its output.
 */
function runLauncher(
  command: string,
  opts: RunOptions = { filter: VALID_FILTER },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const stdio: unknown[] =
      opts.filter === null
        ? ["ignore", "pipe", "pipe", null] // fd 3 closed in the child
        : ["ignore", "pipe", "pipe", "pipe"];

    const child: ChildProcess = spawn(
      LAUNCHER_PATH,
      [
        "--filter-fd",
        "3",
        "--",
        "/usr/bin/bash",
        "--noprofile",
        "--norc",
        "-c",
        command,
        ...(opts.bashArgs ?? []),
      ],
      {
        cwd: opts.cwd,
        env: opts.env ?? { PATH: "/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp" },
        detached: true,
        stdio: stdio as ["ignore", "pipe", "pipe", "pipe"],
      },
    );

    let out = "";
    let err = "";
    child.stdout!.on("data", (c: Buffer) => (out += c.toString()));
    child.stderr!.on("data", (c: Buffer) => (err += c.toString()));

    if (opts.filter !== null) {
      const fd = child.stdio[3]!;
      fd.on("error", () => {});
      if (opts.filter.length > 0) {
        fd.write(opts.filter);
      }
      fd.end();
    }

    child.on("error", reject);
    child.on("exit", (code, signal) =>
      resolve({ code, signal, out, err, pid: child.pid as number }),
    );
  });
}

// Scratch directory for cwd-preservation checks (outside /tmp so the
// sandbox-style session-temp shadowing concerns of other suites don't apply;
// these tests run the launcher on the host anyway).
const scratchDir = mkdtempSync(join(homedir(), ".pi-sandbox-launcher-"));
writeFileSync(join(scratchDir, "marker.txt"), "launcher-test\n");

after(() => {
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {}
});

// ── 1. Valid filter ─────────────────────────────────────────────────────────

describe("launcher — valid filter", { skip: preflightSkips.detach }, () => {
  it("executes bash successfully", async () => {
    const r = await runLauncher("echo launcher-works; cat marker.txt", {
      filter: VALID_FILTER,
      cwd: scratchDir,
    });
    assert.equal(r.code, 0, `bash should run; stderr: ${r.err}`);
    assert.match(r.out, /launcher-works/);
    assert.match(r.out, /launcher-test/);
  });

  it("the installed filter is actually enforced (setsid/setpgid denied)", async () => {
    // Without enforcement this test passes vacuously — so probe the raw
    // syscalls AND the setsid utility inside the executed bash.
    const script = [
      "setsid true 2>setsid.err; echo \"setsid-util-rc=$?\"",
      "grep -q 'Operation not permitted' setsid.err && echo setsid-util-err=eperm",
      "python3 - <<'PY'",
      "import ctypes, os",
      "libc = ctypes.CDLL('libc.so.6', use_errno=True)",
      "nr_setsid, nr_setpgid = 112, 109  # x86_64 (host arch under test)",
      "r = libc.syscall(nr_setsid)",
      "print(f'raw-setsid rc={r} errno={os.strerror(ctypes.get_errno()) if r == -1 else \"\"}')",
      "r = libc.syscall(nr_setpgid, 0, 0)",
      "print(f'raw-setpgid rc={r} errno={os.strerror(ctypes.get_errno()) if r == -1 else \"\"}')",
      "PY",
      "rm -f setsid.err",
    ].join("\n");

    // The probe above hard-codes x86_64 numbers; skip the raw probes on
    // other architectures (the setsid-utility check is arch-independent).
    if (process.arch !== "x64") {
      const r = await runLauncher("setsid true 2>&1; echo rc=$?", {
        filter: VALID_FILTER,
        cwd: scratchDir,
      });
      assert.match(r.out, /Operation not permitted/);
      return;
    }

    const r = await runLauncher(script, { filter: VALID_FILTER, cwd: scratchDir });
    assert.match(r.out, /setsid-util-rc=1/, "setsid utility must fail");
    assert.match(r.out, /setsid-util-err=eperm/);
    assert.match(r.out, /raw-setsid rc=-1 errno=Operation not permitted/);
    assert.match(r.out, /raw-setpgid rc=-1 errno=Operation not permitted/);
    assert.equal(r.code, 0);
  });
});

// ── 2/3/4. Invalid filters: bash must NEVER execute ────────────────────────

describe("launcher — invalid filters fail closed", { skip: preflightSkips.detach }, () => {
  const SHOULD_NOT_RUN = "echo SHOULD-NOT-RUN > /dev/null; echo SHOULD-NOT-RUN";

  it("empty filter is rejected", async () => {
    const r = await runLauncher(SHOULD_NOT_RUN, { filter: Buffer.alloc(0) });
    assert.notEqual(r.code, 0, "launcher must exit non-zero");
    assert.doesNotMatch(r.out, /SHOULD-NOT-RUN/, "bash must not execute");
    assert.match(r.err, /empty program/);
  });

  it("malformed filter (not a whole number of instructions) is rejected", async () => {
    const malformed = Buffer.concat([VALID_FILTER, Buffer.from([0xde, 0xad, 0xbe])]);
    const r = await runLauncher(SHOULD_NOT_RUN, { filter: malformed });
    assert.notEqual(r.code, 0);
    assert.doesNotMatch(r.out, /SHOULD-NOT-RUN/);
    assert.match(r.err, /not a whole number of instructions/);
  });

  it("kernel-rejected program (valid length, invalid structure) fails without executing bash", async () => {
    // Structurally valid length but the kernel's cBPF verifier rejects it:
    // a JEQ whose false branch jumps outside the program. The launcher must
    // report the prctl failure and NOT execute bash.
    const bad = Buffer.alloc(16);
    // inst0: JEQ K, jt=0, jf=5 (out of bounds for a 2-instruction program)
    bad.writeUInt16LE(0x15, 0);
    bad.writeUInt8(0, 2);
    bad.writeUInt8(5, 3);
    bad.writeUInt32LE(0, 4);
    // inst1: RET ALLOW
    bad.writeUInt16LE(0x06, 8);
    bad.writeUInt32LE(0x7fff0000, 12);

    const r = await runLauncher(SHOULD_NOT_RUN, { filter: bad });
    assert.notEqual(r.code, 0);
    assert.doesNotMatch(r.out, /SHOULD-NOT-RUN/, "bash must not execute");
    assert.match(r.err, /PR_SET_SECCOMP/);
  });

  it("missing filter descriptor (closed fd 3) causes failure", async () => {
    const r = await runLauncher(SHOULD_NOT_RUN, { filter: null });
    assert.notEqual(r.code, 0);
    assert.doesNotMatch(r.out, /SHOULD-NOT-RUN/);
    assert.match(r.err, /cannot read the seccomp filter descriptor/);
  });

  it("descriptor mapped to 'ignore' is unreadable and rejected", async () => {
    // Node maps "ignore" on fd ≥ 3 to a closed descriptor (observed: the
    // launcher's read fails with EBADF). Either way — closed fd or EOF —
    // the launcher must refuse to execute bash.
    const r = await new Promise<RunResult>((resolve, reject) => {
      const child = spawn(
        LAUNCHER_PATH,
        ["--filter-fd", "3", "--", "/usr/bin/bash", "-c", SHOULD_NOT_RUN],
        { stdio: ["ignore", "pipe", "pipe", "ignore"], detached: true },
      );
      let out = "";
      let err = "";
      child.stdout!.on("data", (c: Buffer) => (out += c));
      child.stderr!.on("data", (c: Buffer) => (err += c));
      child.on("error", reject);
      child.on("exit", (code, signal) => resolve({ code, signal, out, err, pid: child.pid! }));
    });
    assert.notEqual(r.code, 0);
    assert.doesNotMatch(r.out, /SHOULD-NOT-RUN/);
    assert.match(r.err, /cannot read the seccomp filter descriptor|empty program/);
  });

  it("bad argument shapes are rejected", async () => {
    // No --filter-fd.
    const r1 = await new Promise<RunResult>((resolve, reject) => {
      const child = spawn(LAUNCHER_PATH, ["--", "/usr/bin/bash", "-c", "echo x"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let err = "";
      child.stderr!.on("data", (c: Buffer) => (err += c));
      child.on("error", reject);
      child.on("exit", (code) => resolve({ code, signal: null, out: "", err, pid: child.pid! }));
    });
    assert.notEqual(r1.code, 0);
    assert.match(r1.err, /--filter-fd/);
  });
});

// ── 6. Working directory and environment preservation ───────────────────────

describe("launcher — cwd and environment preservation", { skip: preflightSkips.detach }, () => {
  it("preserves the supplied working directory", async () => {
    const r = await runLauncher("pwd", { filter: VALID_FILTER, cwd: scratchDir });
    assert.equal(r.code, 0);
    assert.equal(r.out.trim(), scratchDir);
  });

  it("preserves the controlled environment", async () => {
    const r = await runLauncher("echo FOO=$FOO HOME=$HOME LANG=$LANG", {
      filter: VALID_FILTER,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/tmp",
        TMPDIR: "/tmp",
        LANG: "C",
        FOO: "bar-value",
      },
    });
    assert.equal(r.code, 0);
    assert.match(r.out, /FOO=bar-value/, "custom env var must reach bash");
    assert.match(r.out, /HOME=\/tmp/, "HOME must be preserved");
    assert.match(r.out, /LANG=C/, "LANG must be preserved");
  });

  it("preserves the original bash argument boundaries (no reconstruction)", async () => {
    // Special characters, spaces and quotes must survive verbatim: the
    // launcher must not re-quote, re-parse, or invoke another shell.
    // bashArgs land after `-c <command>`, so $0="_", $1 and $2 are the
    // quoted strings.
    const r = await runLauncher('printf "[%s][%s]\\n" "$1" "$2"', {
      filter: VALID_FILTER,
      bashArgs: ["_", "arg with spaces", 'arg"with"quotes'],
    });
    assert.equal(r.code, 0);
    assert.match(r.out, /\[arg with spaces\]\[arg"with"quotes\]/);
  });
});

// ── 7/8/9. No fork; PID/PGID/SID preserved across execve ───────────────────

describe("launcher — process identity preservation (cancellation contract)", { skip: preflightSkips.detach }, () => {
  it("bash keeps the launcher's PID, PGID and SID after execve (no fork)", async () => {
    // /proc/self/stat fields: 1=pid 2=comm 3=state 4=ppid 5=pgrp 6=sid.
    // $$ is bash's pid; if the launcher had forked, $$ would differ from
    // the pid the parent spawned, and pgrp/sid would no longer match it.
    const script = [
      'read -r f1 f2 f3 f4 pgrp sid rest < /proc/$$/stat',
      'echo "pid=$$ pgrp=$pgrp sid=$sid f1=$f1"',
    ].join("\n");

    const r = await runLauncher(script, {
      filter: VALID_FILTER,
      cwd: scratchDir,
    });
    assert.equal(r.code, 0, `bash should run; stderr: ${r.err}`);

    const m = r.out.match(/pid=(\d+) pgrp=(\d+) sid=(\d+) f1=(\d+)/);
    assert.ok(m, `expected pid/pgrp/sid line, got: ${JSON.stringify(r.out)}`);
    const [, pidStr, pgrpStr, sidStr, statPidStr] = m!;

    // The pid the PARENT spawned is the launcher's pid; after execve it is
    // bash's pid. All three identities must be equal and match it.
    const spawnedPid = r.pid;
    assert.equal(Number(pidStr), spawnedPid, "bash pid must equal the spawned pid (no fork)");
    assert.equal(Number(statPidStr), spawnedPid, "/proc/$$/stat pid must match");
    assert.equal(Number(pgrpStr), spawnedPid, "pgid must be preserved across execve");
    assert.equal(Number(sidStr), spawnedPid, "sid must be preserved across execve");
  });

  it("the launcher creates no additional persistent processes", async () => {
    // The command records its pid; the parent spawned pid must equal it.
    // (A forking launcher would leave an extra process behind or report a
    // different $$.)
    const r = await runLauncher("echo $BASHPID", {
      filter: VALID_FILTER,
      cwd: scratchDir,
    });
    assert.equal(r.code, 0);
    assert.equal(Number(r.out.trim()), r.pid, "BASHPID must equal the spawned pid");
  });
});
// ── Note: process-topology invariant (pid == pgid == sid) ───────────────────
//
// The launcher verifies the detached-spawn topology invariant (pid == pgid ==
// sid) before installing the filter or exec'ing Bash, failing closed with a
// distinct exit code (127) if setsid() failed silently during the spawn.
// There is no portable way to DENY setsid() to a child of the test process
// itself (that would require the child to already run under a seccomp filter
// denying setsid — which is exactly the scenario being protected against), so
// the violation path is not unit-testable here. Its runtime coverage is:
//   - the server-side post-spawn group-existence check (exit 127, see
//     server/sandbox-server.mjs startCommand) which is the observable
//     backstop for the same failure mode;
//   - the preflight detached-spawn check (test/preflight.ts), which detects
//     environments where setsid is denied and skips the suites that depend
//     on it, with an explicit reason.

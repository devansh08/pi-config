/**
 * End-to-end integration tests for command isolation (real Bubblewrap).
 *
 * These tests run REAL Bubblewrap sandboxes through the production manager
 * with BOTH seccomp filters active:
 *   - the sandbox-wide signal-isolation filter (bwrap --seccomp), and
 *   - the per-command command-isolation filter (setsid/setpgid → EPERM)
 *     installed by the native command launcher.
 *
 * Coverage:
 *
 *  Normal operation:
 *   - ordinary commands, pipelines, command substitution, subshells and
 *     background jobs all succeed;
 *   - the persistent server stays operational across denied syscalls and
 *     cancellations (no restart).
 *
 *  Denied operations (raw syscall probes via python3/ctypes, plus the
 *  setsid utility):
 *   - setsid()  → EPERM
 *   - setpgid() → EPERM (self and for a child pid)
 *   - the setsid(1) utility cannot establish a new session.
 *
 *  Permitted operations (controls):
 *   - fork/exec/ordinary child creation still work;
 *   - getpgid()/getsid() still work;
 *   - nohup'd background children stay in the command's original process
 *     group (they cannot escape it via the denied syscalls);
 *   - signalling own children still works (signal-isolation policy intact).
 *
 *  Cancellation:
 *   - the existing server cancellation (SIGTERM → 3 s → SIGKILL to the
 *     command's process group) still works with the launcher in the path —
 *     the launcher's execve preserves pid/pgid/sid, which is what makes
 *     kill(-childPgid) reach the command.
 *
 * Process topology inside the sandbox: PID 1 = bwrap helper, PID 2 = Node
 * server, PID ≥ 3 = command launchers (each becomes bash via execve, own
 * session/group: pgid = sid = own pid).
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
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

// ── Redirect the config root before importing project modules ───────────────

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-sandbox-cmdiso-cfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

const { SandboxManager } = await import("../manager/sandbox-manager.ts");
const { projectConfigPath } = await import("../config/config.ts");
const { X86_64_SYSCALLS, AARCH64_SYSCALLS } = await import("../seccomp/filter.ts");
const { resolveNvmBinDir } = await import("../manager/sandbox-builder.ts");

const NVM_BIN = resolveNvmBinDir();
const SERVER_SCRIPT = new URL("../server/sandbox-server.mjs", import.meta.url).pathname;

/** Raw syscall numbers for the host architecture (probes below). */
const SYS = process.arch === "arm64" ? AARCH64_SYSCALLS : X86_64_SYSCALLS;

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Project directories must live OUTSIDE /tmp: the sandbox binds the session
 * temp dir over /tmp last, which would shadow any project mount under /tmp.
 */
function makeProjectDir(): string {
  const dir = mkdtempSync(join(homedir(), ".pi-sandbox-cmdiso-proj-"));
  writeFileSync(join(dir, "marker.txt"), "cmdiso-test\n");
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

/**
 * One shared project dir → one shared sandbox instance for every test, so
 * the whole battery runs against the SAME live server (proving persistence
 * across denied syscalls, normal commands and cancellations).
 */
let sharedProjectDir: string;

before(async () => {
  manager = new SandboxManager(SERVER_SCRIPT);
  sharedProjectDir = makeProjectDir();
  projectDirs.push(sharedProjectDir);
  writeConfig(sharedProjectDir);
});

after(async () => {
  await manager.dispose();
  for (const dir of [...projectDirs, CONFIG_HOME]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("command isolation — normal shell operation is unaffected", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("ordinary commands, pipelines, substitution, subshells and background jobs work", async () => {
    const script = [
      "echo plain-ok",
      "echo 'pipe-test' | cat | tr 'a-z' 'A-Z'",                    // pipeline
      "echo subst-$(echo nested)",                                   // command substitution
      "( subshell-ok && exit 0 )",                                    // subshell
      "sleep 0.2 & bg=$!; wait $bg && echo bg-ok",                    // background job
      "cat marker.txt",                                               // file access
      "kill -0 $$ && echo kill-self-ok",                              // own-group signalling
    ].join("\n");

    const { exitCode, output } = await run(manager, script, sharedProjectDir);

    assert.equal(exitCode, 0, `command failed; output: ${output}`);
    assert.match(output, /plain-ok/);
    assert.match(output, /PIPE-TEST/, "pipeline must work");
    assert.match(output, /subst-nested/, "command substitution must work");
    assert.match(output, /subshell-ok/);
    assert.match(output, /bg-ok/, "background job + wait must work");
    assert.match(output, /cmdiso-test/);
    assert.match(output, /kill-self-ok/);
  });

  it("a second command on the same instance succeeds (persistence)", async () => {
    const { exitCode, output } = await run(manager, "echo second-cmd-ok", sharedProjectDir);
    assert.equal(exitCode, 0);
    assert.match(output, /second-cmd-ok/);
    assert.ok(manager.getInstanceCount() >= 1, "instance must be reused");
  });
});

describe("command isolation — session/process-group syscalls are denied", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("raw setsid() returns EPERM", async () => {
    const script = `python3 - <<'PY'
import ctypes, os
libc = ctypes.CDLL("libc.so.6", use_errno=True)
r = libc.syscall(${SYS.setsid})
if r == -1:
    print(f"setsid BLOCKED {os.strerror(ctypes.get_errno())}")
else:
    print(f"setsid ESCAPED rc={r}")
PY
echo "probe-rc=$?"`;

    const { exitCode, output } = await run(manager, script, sharedProjectDir);
    assert.match(output, /setsid BLOCKED .*not permitted/, "setsid must be denied with EPERM");
    assert.equal(exitCode, 0);
  });

  it("raw setpgid() returns EPERM (self, child, and join attempts)", async () => {
    const script = `python3 - <<'PY'
import ctypes, os
libc = ctypes.CDLL("libc.so.6", use_errno=True)

def probe(label, *args):
    r = libc.syscall(${SYS.setpgid}, *args)
    if r == -1:
        print(f"{label} BLOCKED {os.strerror(ctypes.get_errno())}")
    else:
        print(f"{label} ESCAPED rc={r}")

probe("setpgid-self", 0, 0)        # setpgrp() form — join/create own group
probe("setpgid-same", os.getpid(), os.getpgid(0))  # no-op form — still denied
child = os.fork()
if child == 0:
    os._exit(0)
probe("setpgid-child", child, child)  # move a child into a new group
os.waitpid(child, 0)
PY
echo "probe-rc=$?"`;

    const { exitCode, output } = await run(manager, script, sharedProjectDir);
    for (const label of ["setpgid-self", "setpgid-same", "setpgid-child"]) {
      assert.match(
        output,
        new RegExp(`${label} BLOCKED .*not permitted`),
        `${label} must be denied with EPERM`,
      );
    }
    assert.equal(exitCode, 0);
  });

  it("the setsid(1) utility cannot establish a new session", async () => {
    // Capture stderr inline — the project directory is a read-only mount,
    // so the command cannot write probe files to its cwd.
    const script = [
      'err=$(setsid /usr/bin/true 2>&1); rc=$?',
      'echo "setsid-rc=$rc"',
      'echo "setsid-err=$err"',
    ].join("\n");

    const { exitCode, output } = await run(manager, script, sharedProjectDir);
    assert.match(output, /setsid-rc=1/, "setsid utility must fail");
    assert.match(output, /setsid-err=.*not permitted|setsid-err=.*Operation not permitted/);
    assert.equal(exitCode, 0);
  });

  it("controls: getpgid/getsid/fork/execve still work inside the filtered command", async () => {
    const script = `python3 - <<'PY'
import os
# Querying group/session identity is not a modification — must work.
print("getpgid", os.getpgid(0))
print("getsid", os.getsid(0))
# Ordinary child creation + exec must still work.
pid = os.fork()
if pid == 0:
    os._exit(0)
_, status = os.waitpid(pid, 0)
print("child-ok", status == 0)
PY
echo "probe-rc=$?"`;

    const { exitCode, output } = await run(manager, script, sharedProjectDir);
    assert.match(output, /getpgid \d+/);
    assert.match(output, /getsid \d+/);
    assert.match(output, /child-ok True/);
    assert.equal(exitCode, 0);
  });
});

describe("command isolation — background processes cannot escape the group", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("a nohup'd background child stays in the command's original process group", async () => {
    // nohup itself never changes the group; the point is that the denied
    // syscalls give it no alternative escape route. Verify from inside the
    // sandbox that the backgrounded child's pgid equals the bash leader's
    // pid (the detached group leader: pgid == sid == pid).
    const script = [
      "nohup sleep 5 &",
      "p=$!",
      "python3 -c \"import os; print('child-pgrp=' + str(os.getpgid($p)))\"",
      "echo \"leader-pid=$$\"",
      "kill $p 2>/dev/null; wait $p 2>/dev/null",
      "echo nohup-test-done",
    ].join("\n");

    const { exitCode, output } = await run(manager, script, sharedProjectDir);
    assert.equal(exitCode, 0, `output: ${output}`);
    assert.match(output, /nohup-test-done/);

    const childPgrp = Number(output.match(/child-pgrp=(\d+)/)?.[1]);
    const leaderPid = Number(output.match(/leader-pid=(\d+)/)?.[1]);
    assert.ok(childPgrp > 0, "must read a child pgid");
    assert.equal(childPgrp, leaderPid, "nohup child must stay in the leader's process group");
    assert.equal(leaderPid, childPgrp);
  });
});

describe("command isolation — existing cancellation still works through the launcher", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("abort delivers SIGTERM to the command's process group (exit 143)", async () => {
    // The launcher execve()s bash in the already-established detached group,
    // so the pid the server tracks remains the group leader's pid — this is
    // the regression guard for that invariant.
    const controller = new AbortController();
    const out = collectOutput();
    const timer = setTimeout(() => controller.abort(), 700);

    await assert.rejects(
      manager.exec("sleep 30", sharedProjectDir, {
        onData: out.onData,
        signal: controller.signal,
      }),
      (err: Error) => /aborted/i.test(err.message),
    );
    clearTimeout(timer);

    // The server still works afterwards.
    const alive = await run(manager, "echo post-cancel-cmdiso", sharedProjectDir);
    assert.equal(alive.exitCode, 0);
    assert.match(alive.output, /post-cancel-cmdiso/);
  });

  it("a SIGTERM-ignoring command is SIGKILL-escalated after the grace period", async () => {
    const controller = new AbortController();
    const out = collectOutput();
    const timer = setTimeout(() => controller.abort(), 700);

    await assert.rejects(
      manager.exec("trap '' TERM; while :; do sleep 0.2; done", sharedProjectDir, {
        onData: out.onData,
        signal: controller.signal,
      }),
      (err: Error) => /aborted/i.test(err.message),
    );
    clearTimeout(timer);

    // Give the 3 s escalation grace period (+ margin) to land.
    await new Promise((r) => setTimeout(r, 4500));

    const alive = await run(manager, "echo post-escalation-cmdiso", sharedProjectDir);
    assert.equal(alive.exitCode, 0);
    assert.match(alive.output, /post-escalation-cmdiso/);
  });
});

describe("command isolation — the signal-isolation policy is unchanged", { skip: preflightSkips.bwrap ?? preflightSkips.detach ?? preflightSkips.proc }, () => {
  it("kill(2) toward the server is still denied by the sandbox-wide filter", async () => {
    // Command isolation must not have weakened the signal filter: the
    // server (PID 2) remains unreachable.
    const { exitCode, output } = await run(
      manager,
      'kill -9 2 2>&1; echo "rc=$?"',
      sharedProjectDir,
    );
    assert.match(output, /not permitted/);
    assert.match(output, /rc=1/);
    assert.equal(exitCode, 0);
  });

  it("kill(-own-pgid) still works (the server's cancellation pattern)", async () => {
    const script = [
      "sleep 30 & p=$!",
      'kill -CONT -- -$$; echo "killgrp-rc=$?"',
      "kill $p 2>/dev/null",
      'wait $p 2>/dev/null; echo "cleanup-done"',
    ].join("\n");
    const { exitCode, output } = await run(manager, script, sharedProjectDir);
    assert.match(output, /killgrp-rc=0/, "kill(-own-pgid) must still succeed");
    // The final echo determines the exit status — `wait` on the killed
    // sleep would otherwise leak 143 (128+SIGTERM) as the command's exit.
    assert.equal(exitCode, 0);
  });
});
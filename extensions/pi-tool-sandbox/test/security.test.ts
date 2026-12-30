/**
 * Security tests for the seccomp signal-isolation layer.
 *
 * These tests run REAL Bubblewrap sandboxes (started through the production
 * manager and, for cancellation testing, driven directly over the JSONL
 * protocol) and verify the signal-isolation acceptance criteria:
 *
 *  Prohibited:
 *   - Bash cannot signal the Node server directly (kill 1 / kill 2).
 *   - Bash cannot terminate it via broadcast (kill -1) or PGID (kill -2).
 *   - Alternative delivery mechanisms are restricted: tkill, tgkill,
 *     rt_sigqueueinfo, rt_tgsigqueueinfo, pidfd_send_signal.
 *  Permitted:
 *   - Bash can still terminate its own child processes.
 *   - kill(0) (own process group) and kill(-own-pgid) still work — the
 *     latter is exactly the syscall pattern the Node server uses for
 *     cancellation (process.kill(-childPgid, SIGTERM/SIGKILL)).
 *   - Normal commands keep working.
 *   - The server keeps accepting requests after rejected signalling.
 *   - SIGTERM → SIGKILL escalation via the server's cancel path still works.
 *   - Startup fails closed when the seccomp filter cannot be installed.
 *
 * Process topology inside the sandbox (verified in Step 1):
 *   PID 1 — bwrap helper (namespace init), PID 2 — Node server,
 *   PID ≥3 — bash command children (detached; own pgid/sid).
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
  chmodSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";

// ── Redirect the config root before importing project modules ───────────────

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-sandbox-sec-cfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

const { SandboxManager } = await import("../manager/sandbox-manager.ts");
const { projectConfigPath } = await import("../config/config.ts");
const { buildBubblewrapArgs, discoverNodeBinary, resolveCommandLauncherPath, resolveNvmBinDir } = await import(
  "../manager/sandbox-builder.ts"
);
const { buildHostSeccompFilter, buildHostCommandIsolationFilter, SECCOMP_FILTER_FD } = await import(
  "../seccomp/filter.ts"
);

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
  const dir = mkdtempSync(join(homedir(), ".pi-sandbox-sec-proj-"));
  writeFileSync(join(dir, "marker.txt"), "security-test\n");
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

// ── Part A: manager-driven signal isolation ─────────────────────────────────

let manager: InstanceType<typeof SandboxManager>;
const projectDirs: string[] = [];

/**
 * One shared project dir → one shared sandbox instance for every Part A
 * test. All probes run against the SAME live server, which also proves the
 * server survives the whole battery (persistence across requests).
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

describe("security — prohibited: direct and group signalling is denied", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("kill(1), kill(2), kill(-1) broadcast and kill(-2) all return EPERM", async () => {
    // Each protected target form:
    //   1  — namespace init (bwrap helper); killing it tears down the PID ns
    //   2  — the Node server itself
    //   -1 — broadcast ("everything except init") reaches the server
    //   -2 — PGID of the server's group (defensive)
    const script = [
      'for t in 1 2 -1 -2; do',
      '  err=$(kill -9 -- "$t" 2>&1); rc=$?',
      '  echo "target=$t rc=$rc err=$err"',
      'done',
    ].join("\n");

    const { exitCode, output } = await run(manager, script, sharedProjectDir);

    // Every attempt must have been denied by the filter (EPERM → bash rc 1).
    assert.match(output, /target=1 rc=1 err=.*not permitted/);
    assert.match(output, /target=2 rc=1 err=.*not permitted/);
    assert.match(output, /target=-1 rc=1 err=.*not permitted/);
    assert.match(output, /target=-2 rc=1 err=.*not permitted/);

    // The command itself completed normally (it was not killed).
    assert.equal(exitCode, 0);
  });
});

describe("security — prohibited: alternative signal delivery mechanisms", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("tkill, tgkill, rt_sigqueueinfo, rt_tgsigqueueinfo and pidfd_send_signal toward the server return EPERM", async () => {
    // Raw syscall probes via python3/ctypes (python3 is available in the
    // sandbox through the /usr/bin ro-bind). Each probe calls the kernel
    // directly, bypassing libc wrappers, so the seccomp filter is what
    // decides. Controls at the end verify the filter is not over-blocking.
    const script = `python3 - <<'PY'
import ctypes, os
libc = ctypes.CDLL("libc.so.6", use_errno=True)
def probe(label, nr, *args):
    r = libc.syscall(nr, *args)
    if r == -1:
        print(f"{label} BLOCKED {os.strerror(ctypes.get_errno())}")
    else:
        print(f"{label} DELIVERED rc={r}")

# --- blocked: targets the server (tgid/pid 2) and namespace init (1) ---
probe("tkill2", 200, 2, 9)
probe("tgkill11", 234, 1, 1, 9)
probe("tgkill22", 234, 2, 2, 9)
probe("rsigq2", 129, 2, 9, 0)
probe("rtgsiq22", 297, 2, 2, 9, 0)
pfd = libc.syscall(434, 2, 0)          # pidfd_open(2) — allowed
print(f"pidfdopen fd={pfd}")
probe("pidfdss", 424, pfd, 9, 0, 0)    # pidfd_send_signal — blocked

# --- controls: legitimate uses must NOT be blocked ---
probe("ctl_kill0", 62, 0, 0)           # kill(0) — caller's own group
probe("ctl_tgkillself", 234, os.getpid(), os.getpid(), 0)  # own thread group
child = os.fork()
if child == 0:
    os._exit(0)
probe("ctl_killchild", 62, child, 18)  # positive pid, unprotected child
os.waitpid(child, 0)
PY
echo "python-rc=$?"`;

    const { exitCode, output } = await run(manager, script, sharedProjectDir);

    // Prohibited mechanisms: every probe must be denied with EPERM.
    for (const label of ["tkill2", "tgkill11", "tgkill22", "rsigq2", "rtgsiq22", "pidfdss"]) {
      assert.match(output, new RegExp(`${label} BLOCKED .*not permitted`), `${label} must be denied`);
    }

    // pidfd_open itself is allowed (only delivery is blocked).
    const fdMatch = output.match(/pidfdopen fd=(\d+)/);
    assert.ok(fdMatch, "pidfd_open should succeed");
    assert.ok(Number(fdMatch![1]) >= 0, "pidfd_open should return a valid fd");

    // Controls: legitimate operations must be delivered.
    assert.match(output, /ctl_kill0 DELIVERED rc=0/);
    assert.match(output, /ctl_tgkillself DELIVERED rc=0/);
    assert.match(output, /ctl_killchild DELIVERED rc=0/);

    assert.equal(exitCode, 0);
  });
});

describe("security — permitted: normal process management still works", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("bash can terminate its own children, signal its own group, and use kill(-own-pgid)", async () => {
    const script = [
      "sleep 30 & p=$!",
      "kill -TERM -- $p 2>&1; echo \"killchild-rc=$?\"",
      "wait $p; echo \"wait-rc=$?\"",
      "kill -0 0; echo \"killzero-rc=$?\"",
      // kill(-pgid) is exactly what the Node server uses for cancellation
      // (process.kill(-childPgid, SIGTERM/SIGKILL)); pgid ≥ 3 here.
      "kill -CONT -- -$$; echo \"killgrp-rc=$?\"",
    ].join("\n");

    const { exitCode, output } = await run(manager, script, sharedProjectDir);

    assert.match(output, /killchild-rc=0/, "killing own child must succeed");
    assert.match(output, /wait-rc=143/, "child should have exited via SIGTERM (128+15)");
    assert.match(output, /killzero-rc=0/, "kill(0) on own group must succeed");
    assert.match(output, /killgrp-rc=0/, "kill(-own-pgid) must succeed (cancellation path)");
    assert.equal(exitCode, 0);
  });

  it("ordinary commands continue to work", async () => {
    const { exitCode, output } = await run(
      manager,
      "echo marker-ok && cat marker.txt",
      sharedProjectDir,
    );
    assert.equal(exitCode, 0);
    assert.match(output, /marker-ok/);
    assert.match(output, /security-test/);
  });
});

describe("security — the server survives rejected signalling and keeps serving", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("subsequent requests on the same instance succeed after denied kill attempts", async () => {
    // (The denied battery above ran on this same instance; issue one more
    // explicit pair to prove the JSONL protocol is fully functional.)
    const denied = await run(manager, "kill -9 2 2>&1; echo \"rc=$?\"", sharedProjectDir);
    assert.match(denied.output, /not permitted/);
    assert.match(denied.output, /rc=1/);

    const alive = await run(manager, "echo post-denial-alive && echo pid-namespace-intact", sharedProjectDir);
    assert.equal(alive.exitCode, 0);
    assert.match(alive.output, /post-denial-alive/);
    assert.match(alive.output, /pid-namespace-intact/);

    // The instance was reused, not replaced — persistence across requests.
    assert.ok(manager.getInstanceCount() >= 1);
  });
});

// ── Part B: cancellation escalation over the JSONL protocol ─────────────────
//
// NOTE (updated): the manager's abort path now forwards cancellation to the
// server — the caller's AbortSignal is passed through to the protocol client,
// which sends exactly one JSONL cancel (same command ID); this is verified
// end-to-end by test/cancellation-integration.test.ts. The tests in this part
// exercise the server's cancel path — SIGTERM to the command's process group,
// then SIGKILL after a 3 s grace period — directly over the protocol, i.e.
// the same "Node's ability to cancel Bash process groups using SIGTERM and
// SIGKILL" requirement, verified under the seccomp filter.

interface ProtocolServer {
  child: ChildProcess;
  tempDir: string;
  projectDir: string;
  messages: Array<Record<string, unknown>>;
  stderr: string;
}

function startFilteredServer(projectDir: string, configHash: string): ProtocolServer {
  const tempDir = mkdtempSync(join(tmpdir(), "pi-bwrap-sec-"));
  chmodSync(tempDir, 0o700);

  const config = {
    version: 1,
    mounts: baseMounts(projectDir),
    network: false,
    namespaces: { user: true, ipc: true, uts: true },
  };

  const args = buildBubblewrapArgs(
    config,
    projectDir,
    tempDir,
    SERVER_SCRIPT,
    discoverNodeBinary(),
    LAUNCHER_PATH,
    COMMAND_FILTER_B64,
    configHash,
    1,
  );

  const child = spawn("/usr/bin/bwrap", args, {
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });

  const messages: Array<Record<string, unknown>> = [];
  let buffer = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf-8");
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      try {
        messages.push(JSON.parse(line));
      } catch {}
    }
  });

  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf-8");
  });

  // Deliver the seccomp filter over fd 3 and close it (EOF), exactly as the
  // production manager does.
  const blob = buildHostSeccompFilter();
  const fd = child.stdio[SECCOMP_FILTER_FD]!;
  fd.write(blob);
  fd.end();

  return { child, tempDir, projectDir, messages, stderr };
}

async function waitForReady(
  server: ProtocolServer,
  expectedHash: string,
  timeoutMs = 15000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = server.messages.find(
      (m) => m.type === "ready" && m.configHash === expectedHash,
    );
    if (ready) return;
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error(`server exited before ready (code=${server.child.exitCode})`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ready (stderr: ${server.stderr.slice(0, 500)})`);
}

function send(server: ProtocolServer, msg: Record<string, unknown>): void {
  server.child.stdin!.write(JSON.stringify(msg) + "\n");
}

async function waitForExit(
  server: ProtocolServer,
  id: string,
  timeoutMs: number,
): Promise<{ code: number | null; signal: string | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exit = server.messages.find(
      (m) => m.type === "exit" && m.id === id,
    ) as { code?: number | null; signal?: string | null } | undefined;
    if (exit) return { code: exit.code ?? null, signal: exit.signal ?? null };
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for exit of ${id}`);
}

function execAndWait(
  server: ProtocolServer,
  id: string,
  command: string,
): Promise<{ code: number | null; signal: string | null }> {
  send(server, { type: "exec", id, command, cwd: server.projectDir });
  return waitForExit(server, id, 10000);
}

describe("security — cancellation: SIGTERM/SIGKILL escalation still works", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  let server: ProtocolServer;

  before(async () => {
    const dir = makeProjectDir();
    projectDirs.push(dir);
    server = startFilteredServer(dir, "security-cancel-test");
    await waitForReady(server, "security-cancel-test");
  });

  after(async () => {
    // Graceful shutdown; force-kill if it does not exit in time.
    try {
      send(server, { type: "shutdown" });
    } catch {}
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && server.child.exitCode === null && server.child.signalCode === null) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (server.child.exitCode === null && server.child.signalCode === null) {
      server.child.kill("SIGKILL");
    }
    try {
      rmSync(server.tempDir, { recursive: true, force: true });
    } catch {}
  });

  it("cancel delivers SIGTERM to the command's process group (exit 143)", async () => {
    const id = "cancel-term-1";
    // Start a long-running command…
    const exitPromise = execAndWait(server, id, "sleep 30");
    // …cancel it shortly after, like the manager would.
    await new Promise((r) => setTimeout(r, 500));
    send(server, { type: "cancel", id });

    const exit = await exitPromise;
    // Killed by SIGTERM → 128 + 15 = 143.
    assert.equal(exit.code, 143, `expected SIGTERM exit (143), got ${JSON.stringify(exit)}`);
  });

  it("cancel escalates to SIGKILL for a SIGTERM-ignoring command (exit 137)", async () => {
    const id = "cancel-kill-1";
    // bash ignores SIGTERM via trap; only SIGKILL can stop it.
    const exitPromise = execAndWait(
      server,
      id,
      "trap '' TERM; while :; do sleep 0.5; done",
    );
    await new Promise((r) => setTimeout(r, 500));
    send(server, { type: "cancel", id });

    // SIGTERM is ignored; the server's 3 s grace period then escalates to
    // SIGKILL on the process group.
    const exit = await waitForExit(server, id, 12000);
    assert.equal(exit.code, 137, `expected SIGKILL escalation (137), got ${JSON.stringify(exit)}`);
  });

  it("the server remains operational after cancelled commands", async () => {
    const id = "post-cancel-1";
    const exit = await execAndWait(server, id, "echo after-cancel-alive");
    assert.equal(exit.code, 0);
    // Verify the output actually arrived over the protocol.
    const data = server.messages.filter(
      (m) => m.type === "data" && m.id === id,
    );
    const text = Buffer.from(
      data.map((m) => String(m.base64)).join(""),
      "base64",
    ).toString("utf-8");
    assert.match(text, /after-cancel-alive/);
  });
});

// ── Part C: fail-closed startup ─────────────────────────────────────────────

describe("security — fail closed when the seccomp filter cannot be installed", { skip: preflightSkips.bwrap ?? preflightSkips.detach }, () => {
  it("bwrap refuses to start when the filter fd delivers an empty program", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);

    const tempDir = mkdtempSync(join(tmpdir(), "pi-bwrap-failclosed-"));
    const config = {
      version: 1,
      mounts: baseMounts(projectDir),
      network: false,
      namespaces: { user: true, ipc: true, uts: true },
    };
    const args = buildBubblewrapArgs(
      config,
      projectDir,
      tempDir,
      SERVER_SCRIPT,
      discoverNodeBinary(),
      LAUNCHER_PATH,
      COMMAND_FILTER_B64,
      "failclosed-test",
      1,
    );

    const child = spawn("/usr/bin/bwrap", args, {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });

    let stdout = "";
    child.stdout!.on("data", (c: Buffer) => (stdout += c.toString()));
    let stderr = "";
    child.stderr!.on("data", (c: Buffer) => (stderr += c.toString()));

    // Empty program on the filter fd — bwrap must fail, never run without it.
    const fd = child.stdio[SECCOMP_FILTER_FD]!;
    fd.write(Buffer.alloc(0));
    fd.end();

    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(null);
      }, 10000);
      child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });

    assert.notEqual(code, 0, "bwrap must exit non-zero when the filter is empty");
    assert.equal(code !== null, true, "bwrap should have exited (not hung)");
    // No server output: the sandbox never came up.
    assert.equal(stdout, "");
    // Diagnostic should mention the filtering failure.
    assert.match(stderr, /seccomp|filter|seccomp/i);

    child.kill("SIGKILL");
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });

  it("bwrap refuses to start when the filter fd delivers an invalid program", async () => {
    const projectDir = makeProjectDir();
    projectDirs.push(projectDir);

    const tempDir = mkdtempSync(join(tmpdir(), "pi-bwrap-garbage-"));
    const config = {
      version: 1,
      mounts: baseMounts(projectDir),
      network: false,
      namespaces: { user: true, ipc: true, uts: true },
    };
    const args = buildBubblewrapArgs(
      config,
      projectDir,
      tempDir,
      SERVER_SCRIPT,
      discoverNodeBinary(),
      LAUNCHER_PATH,
      COMMAND_FILTER_B64,
      "garbage-test",
      1,
    );

    const child = spawn("/usr/bin/bwrap", args, {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });

    let stdout = "";
    child.stdout!.on("data", (c: Buffer) => (stdout += c.toString()));

    // Structurally invalid cBPF: a JEQ whose false branch jumps outside the
    // program (target 7 in a 2-instruction program). The kernel's cBPF
    // verifier rejects it at prctl(PR_SET_SECCOMP) time and bwrap fails
    // closed. (Verified empirically: bwrap exits 1 with EINVAL.)
    const fd = child.stdio[SECCOMP_FILTER_FD]!;
    fd.write(
      Buffer.from([
        // inst0: JEQ K, jt=0, jf=5 (out of bounds), k=0
        0x15, 0x00, 0x00, 0x05, 0x00, 0x00, 0x00, 0x00,
        // inst1: RET ALLOW (0x7fff0000)
        0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0x7f,
      ]),
    );
    fd.end();

    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(null);
      }, 10000);
      child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });

    assert.notEqual(code, 0, "bwrap must exit non-zero for an invalid filter program");
    assert.equal(stdout, "", "no server output must be produced");

    child.kill("SIGKILL");
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  });
});
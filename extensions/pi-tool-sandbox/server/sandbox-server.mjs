/**
 * In-sandbox command server.
 * Runs inside the Bubblewrap sandbox as a long-lived Node.js process.
 * Uses only Node built-in modules.
 * Protocol: JSON Lines on stdin/stdout. Diagnostics on stderr.
 */

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { constants as osConstants } from "node:os";

// ── Controlled environment for child bash processes ────────────────────────

// The server's own PATH is assembled by the builder from the discovered Node
// installation (bwrap --setenv PATH: system dirs plus the Node bin dir), so
// child commands inherit exactly the environment the sandbox was built for.
// Deriving it from our own env keeps the server free of host-specific
// hardcoded paths (the Node installation layout is host-dependent).
const CONTROLLED_ENV = {
  PATH: process.env.PATH || "/usr/bin:/bin",
  HOME: "/tmp",
  TMPDIR: "/tmp",
  LANG: "C",
  TERM: "dumb",
};

// ── Command launcher and command-isolation filter ─────────────────────────

/**
 * The native launcher (launcher/command-launcher.c), mounted read-only at
 * /opt/pi-bwrap/command-launcher inside the sandbox. Every command is
 * spawned through it instead of /usr/bin/bash directly: it installs the
 * command-isolation seccomp filter (setsid/setpgid → EPERM) and then
 * execve()s bash. It never forks, so the PID recorded for a command
 * remains the PID of bash after execution — the process-group cancellation
 * path (kill(-pid, SIGTERM/SIGKILL)) keeps working.
 *
 * The ordering invariant that makes this safe: the spawn below uses
 * detached: true, so Node establishes the command's session/process group
 * BEFORE the launcher's exec — while only the sandbox-wide signal-isolation
 * filter is active. The command filter is installed afterwards and cannot
 * undo the group membership cancellation relies on.
 *
 * SANDBOX_COMMAND_LAUNCHER overrides the path for host-side tests that run
 * the server outside Bubblewrap.
 */
const LAUNCHER_PATH = process.env.SANDBOX_COMMAND_LAUNCHER || "/opt/pi-bwrap/command-launcher";

/**
 * Per-command filter pipe fd. The launcher is spawned with a fourth stdio
 * pipe at this index; the server writes the compiled program to it and
 * closes it (EOF delimits the program). This is separate from the
 * sandbox-wide seccomp fd consumed by bwrap at startup — the two descriptors
 * belong to different process-launch stages and are never mixed.
 */
const COMMAND_FILTER_FD = 3;

/**
 * Decode the command-isolation filter once at startup and retain the buffer.
 * Fail closed: a missing or malformed filter means commands cannot be
 * launched with the required restrictions, so the server refuses to start
 * (it never sends "ready" and exits non-zero — the manager reports a
 * startup failure). The filter is delivered via the trusted startup channel
 * (bwrap --setenv) and is never read from the writable session /tmp.
 */
function loadCommandFilter() {
  const b64 = process.env.SANDBOX_COMMAND_FILTER_B64;
  if (!b64) {
    logDiagnostics("SANDBOX_COMMAND_FILTER_B64 is missing — refusing to start (no unfiltered fallback)");
    process.exit(1);
  }
  const buf = Buffer.from(b64, "base64");
  if (buf.length === 0 || buf.length % 8 !== 0) {
    logDiagnostics(
      `SANDBOX_COMMAND_FILTER_B64 decoded to an invalid filter (${buf.length} bytes) — refusing to start`,
    );
    process.exit(1);
  }
  return buf;
}

// ── State ───────────────────────────────────────────────────────────────────

/**
 * Map of request ID → command lifecycle entry.
 *
 * An entry exists from the moment the server ACCEPTS an exec request —
 * before the Bash process exists — until the server has reported the
 * command's exit and any pending process-group cleanup has finished.
 * This closes the cancellation window: a cancel that arrives while the
 * working directory is still being validated is recorded and honoured, so
 * the actual Bash command is never started afterwards.
 *
 * Phases:
 *   "validating" — accepted; cwd validation in progress, Bash not yet started
 *   "running"    — Bash spawned (pid recorded); output streaming
 *   "cleaning"   — Bash leader exited (or cancellation in progress) and the
 *                  process-group cleanup is running (SIGTERM → 3 s grace →
 *                  SIGKILL, bounded). The entry stays registered until the
 *                  cleanup reaches a terminal condition — a command is NOT
 *                  complete merely because the Bash leader exited, because
 *                  background descendants may still hold the group (and the
 *                  command's output pipes) open.
 *   "done"       — exit reported; the entry is removed immediately and all
 *                  cleanup timers are cleared (finishCommand)
 */
const activeCommands = new Map();

let configHash = "";
let generation = 0;

// ── Helpers ─────────────────────────────────────────────────────────────────

function logDiagnostics(msg) {
  // Write diagnostics to stderr (not stdout — stdout is protocol-only)
  process.stderr.write(`[server] ${msg}\n`);
}

function sendReady() {
  const msg = JSON.stringify({
    type: "ready",
    protocol: 1,
    configHash,
    generation,
  });
  process.stdout.write(msg + "\n");
}

function sendData(id, stream, data) {
  // Base64-encode the binary data
  const base64 = data.toString("base64");
  const msg = JSON.stringify({ type: "data", id, stream, base64 });
  process.stdout.write(msg + "\n");
}

function sendExit(id, code, signal) {
  const msg = JSON.stringify({
    type: "exit",
    id,
    code,
    signal: signal || null,
  });
  process.stdout.write(msg + "\n");
}

// ── Command execution ───────────────────────────────────────────────────────

function executeCommand(id, command, cwd) {
  // A duplicate exec id means the host is misbehaving; never overwrite an
  // in-flight entry (that would lose its cancellation state).
  if (activeCommands.has(id)) {
    logDiagnostics(`Duplicate exec id ignored: ${id}`);
    return;
  }

  // Validate cwd — must be absolute. This check is synchronous, so no
  // entry exists yet and the failure is reported directly (exactly one exit).
  if (!isAbsolute(cwd)) {
    sendExit(id, 126, null);
    logDiagnostics(`Invalid cwd (not absolute): ${cwd}`);
    return;
  }

  // Register the command BEFORE spawning the validation process: a
  // cancellation that arrives while the working directory is being
  // validated must find this entry and be recorded, so the actual Bash
  // command is never started afterwards.
  const entry = {
    id,
    command,
    cwd,
    phase: "validating",
    cancelRequested: false,
    exitSent: false,
    child: null,
    pid: null,
    // Process-group cleanup state (shared by cancellation and normal
    // completion — see startProcessGroupCleanup):
    cleanupStarted: false, // cleanup has begun (SIGTERM sequence armed)
    leaderExited: false, // Bash leader's exit event observed
    leaderCode: null, // resolved exit code of the Bash leader
    leaderSignal: null, // terminating signal of the Bash leader
    killTimer: null, // 3 s grace → SIGKILL escalation (armed once)
    pollTimer: null, // periodic process-group existence poll
    killSentAt: 0, // timestamp of the SIGKILL (bounds the cleanup wait)
  };
  activeCommands.set(id, entry);

  // Validate cwd — must exist and be a directory — using the filesystem API
  // directly. This deliberately does NOT spawn a throwaway shell: the old
  // `bash -c "test -d \"$cwd\""` probe was a shell-injection vector (a path
  // containing $(…) or embedded quotes was evaluated by bash), broke
  // legitimate paths with quotes in their names, and spawned a process that
  // did NOT go through the command-isolation launcher. stat() has no shell
  // interpretation, spawns no process, and removes the validation latency.
  //
  // Cancellation can still arrive between acceptance and this callback
  // (next event-loop turn); finishValidation honours a recorded cancel so
  // the command never starts after its cancellation was accepted.
  const finishValidation = (ok, reason) => {
    const current = activeCommands.get(id);
    if (!current || current.exitSent) return;

    // Cancellation accepted during validation: the command must not start.
    // Report completion exactly once, mirroring the SIGTERM termination a
    // running command would have received (128 + 15 = 143).
    if (current.cancelRequested) {
      logDiagnostics(`Cancel ${id}: accepted during validation — command will not start`);
      finishCommand(current, 143, "SIGTERM");
      return;
    }

    if (!ok) {
      logDiagnostics(`cwd validation failed for ${id} (${cwd}): ${reason}`);
      finishCommand(current, 126, null);
      return;
    }

    startCommand(current);
  };

  stat(cwd).then(
    (st) =>
      finishValidation(
        st.isDirectory(),
        st.isDirectory() ? null : "path exists but is not a directory",
      ),
    (err) =>
      finishValidation(
        false,
        err.code === "ENOENT"
          ? "path does not exist"
          : err.code === "ENOTDIR"
            ? "a path component is not a directory"
            : `stat failed: ${err.code ?? err.message}`,
      ),
  );
}

/** Spawn the actual Bash command for a validated entry. */
function startCommand(entry) {
  // Defensive re-check: cancellation can only be recorded between event-loop
  // turns, so by the time this runs no cancel can interleave. The guard
  // documents the invariant: a command never starts after its cancellation
  // has been accepted.
  if (entry.cancelRequested || entry.exitSent) {
    finishCommand(entry, 143, "SIGTERM");
    return;
  }

  let child;
  try {
    child = spawn(
      LAUNCHER_PATH,
      [
        "--filter-fd",
        String(COMMAND_FILTER_FD),
        "--",
        "/usr/bin/bash",
        "--noprofile",
        "--norc",
        "-c",
        entry.command,
      ],
      {
        cwd: entry.cwd,
        env: CONTROLLED_ENV,
        detached: true,
        // The fourth stdio pipe is the launcher's filter fd (see
        // COMMAND_FILTER_FD). The existing stdout/stderr pipes are unchanged.
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      },
    );
  } catch (err) {
    logDiagnostics(`Failed to spawn command: ${err.message}`);
    finishCommand(entry, 1, null);
    return;
  }

  entry.child = child;
  entry.pid = child.pid;
  entry.phase = "running";

  // Process-topology invariant: a successful detached spawn makes the child
  // its own session and process-group leader (pgid == sid == pid), so the
  // group -pid that cancellation and cleanup signal is exactly the command's
  // group. If libuv's setsid() failed silently (EPERM — e.g. the server
  // itself runs under a filter denying setsid, as happens when the test
  // runner is inside a sandboxed bash session), the child would sit in the
  // SERVER's process group: kill(-childPgid) would target a group that does
  // not exist, cleanup would "complete" instantly, and the command would
  // leak. The freshly spawned child is always a member of its own group on
  // success, so this synchronous existence check (same tick — no exit event
  // can have been processed yet) detects the failure deterministically.
  // The native launcher re-verifies the same invariant on its own before
  // exec'ing Bash (exit 127); this check is the server-side backstop.
  // Fail closed: report a distinct spawn-failure exit (127) instead of
  // letting the command run uncontained or fabricating a signal death.
  if (!processGroupExists(entry.pid)) {
    logDiagnostics(
      `Spawned command (id=${entry.id}, pid=${entry.pid}) is not a process-group leader — ` +
        "detached spawn failed; refusing to run the command uncontained",
    );
    finishCommand(entry, 127, null);
    return;
  }

  if (!child.pid) {
    // The spawn failed asynchronously (e.g. ENOENT on the launcher binary):
    // Node emits an 'error' event on a LATER event-loop turn, after
    // spawn() has already returned. Attach a listener NOW — otherwise it
    // would be an unhandled 'error' event and crash the server (regression
    // fixed here: this early return used to skip all handler attachment).
    // The command's failure is reported below, exactly once.
    child.on("error", (err) => {
      logDiagnostics(`Spawned command without pid — async spawn error: ${err.message}`);
    });
    logDiagnostics(`Spawned command without pid (id=${entry.id})`);
    finishCommand(entry, 1, null);
    return;
  }

  // Hand the compiled command-isolation filter to the launcher on fd 3:
  // write the program bytes, then close the write end (EOF marks the end of
  // the program). The launcher reads it to EOF, validates it, installs it
  // as an additional seccomp filter, closes the fd and execve()s bash.
  //
  // Fail-closed: if the delivery fails (or the fd is unusable), the
  // launcher's own read fails and it exits WITHOUT executing bash — there
  // is no path on which a command runs without the filter. Stream errors
  // are swallowed so a launcher that exits before draining the pipe can
  // never crash the server.
  const filterFd = child.stdio[COMMAND_FILTER_FD];
  if (filterFd && typeof filterFd.write === "function") {
    filterFd.on("error", () => {});
    try {
      filterFd.write(commandFilter);
      filterFd.end();
    } catch (err) {
      logDiagnostics(`Failed to deliver command filter to launcher: ${err.message}`);
    }
  } else {
    logDiagnostics(
      `Command filter fd ${COMMAND_FILTER_FD} unavailable — the launcher will fail closed`,
    );
  }

  // Stream stdout
  child.stdout?.on("data", (chunk) => {
    sendData(entry.id, "stdout", chunk);
  });

  // Stream stderr
  child.stderr?.on("data", (chunk) => {
    sendData(entry.id, "stderr", chunk);
  });

  child.on("exit", (code, signal) => {
    // Record the Bash leader's result. The exit code reported to the host
    // always represents the LEADER's result — processes terminated during
    // cleanup must never overwrite it (shell convention: 128 + signum).
    // NOTE: process.signalNames is undefined on Node 24+, so the previous
    // indexOf-based lookup silently produced 128 for every signal-killed
    // command, making SIGTERM and SIGKILL escalations indistinguishable
    // to the host. os.constants.signals is the stable, documented mapping.
    entry.leaderExited = true;
    entry.leaderSignal = signal;
    entry.leaderCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);

    if (entry.cleanupStarted) {
      // Termination is already in progress (explicit cancellation, or an
      // earlier cleanup pass): do NOT start a second independent escalation.
      // The running cleanup completes the request when the process group
      // disappears (or the bounded deadline is reached), reporting this
      // recorded leader result.
      return;
    }

    // Normal leader exit. Check for remaining process-group members NOW —
    // on the leader's `exit` event, NOT on stdout/stderr `close`: background
    // descendants may inherit the output pipes and keep them open after the
    // leader exits, so waiting for stream closure could leave them running
    // indefinitely. Output continues to be consumed during cleanup via the
    // existing data handlers (they are attached independently of the phase).
    if (!processGroupExists(entry.pid)) {
      // No survivors: complete immediately with the leader's result.
      finishCommand(entry, entry.leaderCode, entry.leaderSignal);
      return;
    }
    startProcessGroupCleanup(entry, "leader-exit");
  });

  child.on("error", (err) => {
    logDiagnostics(`Child process error: ${err.message}`);
    // A spawn/exec error means no command process group survived to clean
    // up (the launcher never forks and never exec'd Bash). If cleanup is
    // nonetheless already running, the shared mechanism completes the
    // request; otherwise report the spawn failure directly.
    if (entry.cleanupStarted) return;
    finishCommand(entry, 1, null);
  });
}

/**
 * Report a command's completion exactly once and remove its entry.
 *
 * Called only at TERMINAL conditions:
 *   - startup/validation/spawn failures (no command process group was
 *     ever created, so there is nothing to clean up);
 *   - process-group cleanup completion (no survivors, the group vanished,
 *     or the bounded cleanup deadline was reached).
 *
 * All cleanup timers are cleared here, so no entry can outlive its exit
 * message — and the exactly-one-exit guarantee holds regardless of which
 * path triggered completion.
 */
function finishCommand(entry, code, signal) {
  if (entry.exitSent) return; // at most one exit response per request
  entry.exitSent = true;
  entry.phase = "done";
  stopCleanupTimers(entry);
  sendExit(entry.id, code, signal ?? null);
  activeCommands.delete(entry.id);
}

// ── Process-group cleanup ───────────────────────────────────────────────────

/** Grace period before SIGKILL escalation (the cancellation grace period). */
const GRACE_PERIOD_MS = 3000;

/** How often the cleanup poller re-checks process-group existence. */
const CLEANUP_POLL_INTERVAL_MS = 200;

/**
 * Bounded deadline after SIGKILL: if the group still has members then
 * (processes stuck in uninterruptible kernel sleep, or a transient zombie
 * that the namespace reaper has not gotten to yet), the request completes
 * anyway instead of hanging forever. Cleanup is best-effort containment,
 * not a hard guarantee — see the README limitations section.
 */
const CLEANUP_DEADLINE_MS = 5000;

/**
 * Check whether the command's process group still has any member, using
 * signal 0 against the negative PGID:
 *   - success → at least one process exists in the group and can be signalled;
 *   - ESRCH   → the group no longer exists;
 *   - EPERM   → the group exists but cannot be signalled. Should not occur
 *               (server and commands share credentials inside the sandbox);
 *               treated as "present" so cleanup still proceeds, and logged.
 *
 * Caveats (inherent to pid-based signalling):
 *   - The check and the subsequent signal are NOT atomic: a member may exit
 *     between the two. That is harmless — the signal simply finds fewer
 *     targets, and the poller keeps re-checking until the group is truly
 *     gone (or the bounded deadline is reached).
 *   - Zombies count as group members until reaped. Inside the sandbox the
 *     PID-namespace init reaps orphaned descendants promptly (verified
 *     empirically), so this is at most a transient window; the bounded
 *     deadline caps the worst case regardless.
 *   - Theoretical PGID reuse: if the group's pid were reused for a NEW
 *     process group within the cleanup window, the check/signals could
 *     target the wrong group. In a fresh PID namespace with sequential pid
 *     allocation this does not occur in practice; termination state always
 *     stays associated with the original command request (its id).
 */
function processGroupExists(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    if (err.code === "ESRCH") return false;
    logDiagnostics(
      `Process group ${pgid} existence check returned ${err.code} — treating group as present`,
    );
    return true;
  }
}

function stopCleanupTimers(entry) {
  if (entry.killTimer) {
    clearTimeout(entry.killTimer);
    entry.killTimer = null;
  }
  if (entry.pollTimer) {
    clearInterval(entry.pollTimer);
    entry.pollTimer = null;
  }
}

/**
 * The Bash leader's recorded exit result — the ONLY thing the host ever
 * sees as the command's exit code/signal. Background processes terminated
 * during cleanup never affect it.
 *
 * If cleanup reached a terminal condition without the leader's exit ever
 * being observed (the bounded-deadline path, or a race where the group
 * vanished before the exit event was processed), the group was SIGKILLed,
 * so report the SIGKILL termination convention (137) rather than hanging
 * the request.
 *
 * NOTE: this 137 default only applies to that bounded-deadline path, where
 * SIGKILL was genuinely sent. A command that never entered its expected
 * process group (detached-spawn failure) is caught synchronously at spawn
 * time and reported as exit 127 (see startCommand's topology check) — it
 * must never be dressed up as a plausible-looking signal death here.
 */
function leaderResultCode(entry) {
  if (!entry.leaderExited) return 137;
  return entry.leaderCode ?? 1;
}

function leaderResultSignal(entry) {
  if (!entry.leaderExited) return "SIGKILL";
  return entry.leaderSignal ?? null;
}

/**
 * Terminate a command's process group and complete the request when
 * cleanup reaches a terminal condition.
 *
 * This is the SINGLE termination mechanism, shared by:
 *   - explicit cancellation (cancelCommand),
 *   - normal Bash leader completion with surviving group members,
 *   - the SIGKILL escalation (formerly inline in cancelCommand).
 *
 * Idempotent: repeated calls (e.g. a cancel arriving while automatic
 * cleanup is already running, or a leader exit racing a cancel) never send
 * duplicate signals and never arm duplicate escalation timers.
 *
 * Sequence:
 *   1. mark cleanup started (phase "cleaning");
 *   2. if the group is already gone → complete immediately (no delay);
 *   3. SIGTERM the group;
 *   4. arm the 3 s grace period — at expiry, SIGKILL any remaining members;
 *   5. poll for group disappearance: complete EARLY when the group is gone
 *      (no need to burn the full grace period), bounded by
 *      CLEANUP_DEADLINE_MS after SIGKILL;
 *   6. complete the request — exactly one exit message carrying the Bash
 *      leader's recorded result.
 */
function startProcessGroupCleanup(entry, reason) {
  if (entry.cleanupStarted || entry.exitSent) return;
  entry.cleanupStarted = true;
  entry.phase = "cleaning";

  // The group may already be gone (members exited naturally between the
  // leader's exit and this call): complete without any termination delay.
  if (!processGroupExists(entry.pid)) {
    logDiagnostics(`Cleanup ${entry.id} (${reason}): process group already gone — completing`);
    finishCommand(entry, leaderResultCode(entry), leaderResultSignal(entry));
    return;
  }

  logDiagnostics(`Cleanup ${entry.id} (${reason}): SIGTERM to process group ${entry.pid}`);
  try {
    process.kill(-entry.pid, "SIGTERM");
  } catch (err) {
    if (err.code === "ESRCH") {
      // Group vanished between the existence check and the signal.
      logDiagnostics(
        `Cleanup ${entry.id} (${reason}): process group gone before SIGTERM — completing`,
      );
      finishCommand(entry, leaderResultCode(entry), leaderResultSignal(entry));
      return;
    }
    logDiagnostics(
      `Cleanup ${entry.id}: could not SIGTERM process group ${entry.pid}: ${err.message}`,
    );
  }

  // SIGKILL escalation after the grace period — armed exactly once.
  entry.killTimer = setTimeout(() => {
    entry.killTimer = null;
    if (entry.exitSent) return;
    if (!processGroupExists(entry.pid)) {
      // Group disappeared during the grace period — complete early instead
      // of waiting out the full timer (defensive; the poller usually gets
      // there first).
      logDiagnostics(`Cleanup ${entry.id}: process group gone during grace period — completing`);
      finishCommand(entry, leaderResultCode(entry), leaderResultSignal(entry));
      return;
    }
    logDiagnostics(`Cleanup ${entry.id}: SIGKILL to process group ${entry.pid}`);
    try {
      process.kill(-entry.pid, "SIGKILL");
    } catch (err) {
      if (err.code !== "ESRCH") {
        logDiagnostics(
          `Cleanup ${entry.id}: could not SIGKILL process group ${entry.pid}: ${err.message}`,
        );
      }
    }
    entry.killSentAt = Date.now();
  }, GRACE_PERIOD_MS);

  // Poll for group disappearance. This provides:
  //   - early completion while the grace period is still running (the
  //     group may vanish well before the 3 s timer fires — e.g. background
  //     children that exit naturally);
  //   - bounded waiting after SIGKILL until the group is truly gone.
  entry.pollTimer = setInterval(() => {
    if (entry.exitSent) {
      stopCleanupTimers(entry);
      return;
    }
    if (!processGroupExists(entry.pid)) {
      logDiagnostics(`Cleanup ${entry.id}: process group gone — completing`);
      finishCommand(entry, leaderResultCode(entry), leaderResultSignal(entry));
      return;
    }
    if (entry.killSentAt && Date.now() - entry.killSentAt >= CLEANUP_DEADLINE_MS) {
      logDiagnostics(
        `Cleanup ${entry.id}: cleanup deadline reached with process group still present — ` +
          "completing (bounded cleanup; members may be stuck in uninterruptible sleep)",
      );
      finishCommand(entry, leaderResultCode(entry), leaderResultSignal(entry));
    }
  }, CLEANUP_POLL_INTERVAL_MS);
}

// ── Cancellation ────────────────────────────────────────────────────────────

function cancelCommand(id) {
  const entry = activeCommands.get(id);
  if (!entry) {
    logDiagnostics(`Cancel requested for unknown request: ${id}`);
    return;
  }

  // Cancellation is idempotent: repeated cancel messages must not arm
  // duplicate escalation timers or send duplicate termination sequences.
  if (entry.cancelRequested) {
    logDiagnostics(`Duplicate cancel ignored for ${id}`);
    return;
  }
  entry.cancelRequested = true;

  if (entry.phase === "validating") {
    // The Bash command has not started yet. The cancellation request is
    // recorded above; the cwd-validation completion callback (a stat()
    // handler — there is no separate validation process to stop any more)
    // honours the recorded cancel and refuses to start the command, then
    // reports completion exactly once (143, mirroring a SIGTERM termination).
    return;
  }

  if (entry.phase !== "running" || !entry.pid) {
    // Already finished, or automatic process-group cleanup is in progress
    // (phase "cleaning", entered because the Bash leader exited and
    // survivors remain): the shared cleanup mechanism already terminates
    // the group and will complete the request — no further action is
    // needed or safe (no duplicate signals, no duplicate timers). If the
    // request had already completed, its entry would be gone and the
    // "unknown request" branch above would have fired instead.
    logDiagnostics(`Cancel for command ${id} in phase ${entry.phase} — no action (cleanup already handled)`);
    return;
  }

  // Running command: terminate its process group through the shared
  // cleanup mechanism — the same idempotent path used after normal Bash
  // exit (SIGTERM → 3 s grace → SIGKILL, bounded completion wait).
  // When the leader's exit event arrives, its handler recognises that
  // cleanup is already in progress and never arms a second escalation.
  startProcessGroupCleanup(entry, "cancel");
}

// ── JSONL parser ────────────────────────────────────────────────────────────

let lineBuffer = "";

const MAX_LINE_LENGTH = 1024 * 1024; // 1 MB

process.stdin.setEncoding("utf-8");

process.stdin.on("data", (chunk) => {
  lineBuffer += chunk;

  let newlineIdx;
  while ((newlineIdx = lineBuffer.indexOf("\n")) !== -1) {
    const line = lineBuffer.slice(0, newlineIdx);
    lineBuffer = lineBuffer.slice(newlineIdx + 1);

    if (line.length > MAX_LINE_LENGTH) {
      logDiagnostics(`Line exceeds maximum size (${MAX_LINE_LENGTH} chars)`);
      continue;
    }

    if (line.length === 0) continue;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      logDiagnostics(`Malformed JSON: ${line.slice(0, 80)}...`);
      continue;
    }

    handleMessage(msg);
  }
});

// ── Message dispatch ────────────────────────────────────────────────────────

function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || !msg.type) return;

  switch (msg.type) {
    case "exec": {
      const id = msg.id;
      const command = msg.command;
      const cwd = msg.cwd;
      if (typeof id !== "string" || typeof command !== "string" || typeof cwd !== "string") {
        logDiagnostics("Invalid exec message: missing required fields");
        return;
      }
      executeCommand(id, command, cwd);
      break;
    }

    case "cancel": {
      const id = msg.id;
      if (typeof id !== "string") {
        logDiagnostics("Invalid cancel message: missing id");
        return;
      }
      cancelCommand(id);
      break;
    }

    case "shutdown": {
      logDiagnostics("Shutdown requested — draining active commands");

      // Pending process-group cleanup is NOT cancelled here: the cleanup
      // lifecycle is bounded (grace → SIGKILL → deadline) and completes on
      // its own, removing each entry exactly when its cleanup finishes.
      // Clearing the timers instead would strand "cleaning" entries and
      // force the drain timeout. When the server finally exits, the
      // Bubblewrap namespace is torn down anyway, so the bounded drain
      // below remains the ultimate backstop for anything still in flight.
      //
      // Timing note (intentional): the worst-case cleanup budget is
      // GRACE_PERIOD_MS (3 s) + CLEANUP_DEADLINE_MS (5 s) = 8 s, which is
      // LONGER than this 5 s drain. A shutdown arriving at the very start
      // of a cleanup can therefore hit the forced-exit backstop before the
      // full cleanup deadline expires. That is accepted: the drain is a
      // backstop for orderly shutdown, and bwrap tears down the whole
      // namespace when the server exits regardless.

      // Give active commands (running leaders, in-flight cleanup) a moment
      // to finish, then exit
      let drainTimeout = setTimeout(() => {
        logDiagnostics(`Exiting after shutdown grace period (${activeCommands.size} active)`);
        process.exit(0);
      }, 5000);

      // If no active commands, exit immediately
      if (activeCommands.size === 0) {
        clearTimeout(drainTimeout);
        logDiagnostics("No active commands — exiting");
        process.exit(0);
      }

      // Poll for drain completion: entries are removed exactly when their
      // command finishes or their bounded cleanup completes (finishCommand).
      const checkActive = setInterval(() => {
        if (activeCommands.size === 0) {
          clearInterval(checkActive);
          clearTimeout(drainTimeout);
          logDiagnostics("All commands drained — exiting");
          process.exit(0);
        }
      }, 500);

      break;
    }

    default:
      logDiagnostics(`Unknown message type: ${msg.type}`);
  }
}

// ── Startup ─────────────────────────────────────────────────────────────────

// Read config hash and generation from environment (set by the builder)
configHash = process.env.SANDBOX_CONFIG_HASH || "";
generation = parseInt(process.env.SANDBOX_GENERATION || "1", 10);

// Decode the command-isolation filter BEFORE the ready handshake: a server
// that cannot provide the filter must never accept exec requests.
const commandFilter = loadCommandFilter();

logDiagnostics(
  `Server starting: configHash=${configHash}, generation=${generation}, ` +
    `launcher=${LAUNCHER_PATH}, commandFilter=${commandFilter.length} bytes`,
);

// Send ready handshake
sendReady();

// Keep the process alive — Node will stay alive as long as stdin is open

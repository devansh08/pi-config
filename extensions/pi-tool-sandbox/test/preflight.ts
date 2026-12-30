/**
 * Test-suite environment preflight checks.
 *
 * Several suites cannot run correctly in every environment, and historically
 * they failed with confusing "product-looking" errors instead of honest
 * environment failures:
 *
 *  - The server-side suites (server-cancellation, server-cleanup) spawn the
 *    in-sandbox server as a child of the TEST PROCESS, and the server spawns
 *    every command `detached: true`. If the test runner itself runs inside a
 *    sandboxed bash session (per-command seccomp filter denying setsid /
 *    setpgid — inherited by ALL descendants), libuv's setsid() fails
 *    silently, detachment never happens, and the suites fail with exit-code
 *    mismatches that look like product bugs.
 *  - The Bubblewrap suites need a working bwrap (bwrap itself calls
 *    setsid() for --new-session) and, for host-/proc-based verification,
 *    readable /proc.
 *
 * Each affected suite runs these checks and SKIPS EXPLICITLY (with a printed
 * reason) when a precondition is missing, instead of producing mystery
 * failures. On a normal dev/CI host every check passes and nothing is
 * skipped — skips are an environment signal, never a way to hide failures.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";

export interface PreflightResult {
  /** A freshly spawned `detached` child becomes its own group leader. */
  canDetachSpawn: boolean;
  /** Host /proc is readable and non-empty. */
  procReadable: boolean;
  /** /usr/bin/bwrap exists and reports a version. */
  bwrapAvailable: boolean;
}

/**
 * Spawn a short-lived child detached and verify it became its own process
 * group leader (pgid == pid). The leader is always a member of its own
 * fresh group, so a successful signal-0 check against -pid while the child
 * is still alive proves detachment; ESRCH means setsid() failed and the
 * child sits in OUR group (the group -pid names does not exist).
 */
function checkDetachSpawn(): Promise<boolean> {
  return new Promise((resolve) => {
    let child;
    try {
      // Outlives the check briefly so the group-existence probe is reliable.
      child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 300)"], {
        detached: true,
        stdio: "ignore",
      });
    } catch {
      resolve(false);
      return;
    }
    child.on("error", () => resolve(false));
    child.on("exit", () => resolve(false));

    // Probe immediately: on success the child's fresh group exists.
    setTimeout(() => {
      let detached = false;
      try {
        if (child.pid && child.exitCode === null) {
          process.kill(-child.pid, 0);
          detached = true;
        }
      } catch (err) {
        detached = (err as NodeJS.ErrnoException).code !== "ESRCH";
        // EPERM would mean the group exists but we cannot signal it —
        // still "detached" for our purposes (setsid succeeded).
      }
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve(detached);
    }, 50);
  });
}

function checkProcReadable(): boolean {
  try {
    const entries = readdirSync("/proc");
    return entries.some((e) => /^\d+$/.test(e));
  } catch {
    return false;
  }
}

function checkBwrap(): boolean {
  if (!existsSync("/usr/bin/bwrap")) return false;
  try {
    const r = spawnSync("/usr/bin/bwrap", ["--version"], { encoding: "utf-8", timeout: 5000 });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

export async function runPreflight(): Promise<PreflightResult> {
  const canDetachSpawn = await checkDetachSpawn();
  return { canDetachSpawn, procReadable: checkProcReadable(), bwrapAvailable: checkBwrap() };
}

/** Human-readable skip reasons for the checks a suite depends on. */
export function skipReasons(result: PreflightResult): {
  detach?: string;
  proc?: string;
  bwrap?: string;
} {
  const reasons: { detach?: string; proc?: string; bwrap?: string } = {};
  if (!result.canDetachSpawn) {
    reasons.detach =
      "precondition missing: this suite requires spawning detached children " +
      "(setsid) — the test runner appears to run inside a session where " +
      "setsid/setpgid are denied (e.g. a sandboxed bash command). Run the " +
      "tests from an unrestricted shell.";
  }
  if (!result.procReadable) {
    reasons.proc =
      "precondition missing: host /proc is not readable (required for " +
      "host-side process verification).";
  }
  if (!result.bwrapAvailable) {
    reasons.bwrap = "precondition missing: /usr/bin/bwrap is not available.";
  }
  return reasons;
}
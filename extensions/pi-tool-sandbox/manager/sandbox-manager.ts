import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import type { SandboxConfig } from "../config/schema.ts";
import { readProjectConfig, resolveCanonicalPath, projectConfigPath } from "../config/config.ts";
import { computeConfigHash } from "../config/hash.ts";
import { buildBubblewrapArgs, validateMountSources, discoverNodeBinary, resolveCommandLauncherPath, resolveNvmBinDir } from "./sandbox-builder.ts";
import { extractNestedMountTargets } from "./mount-plan.ts";
import { buildHostSeccompFilter, buildHostCommandIsolationFilter, SECCOMP_FILTER_FD } from "../seccomp/filter.ts";
import { SandboxInstanceImpl, type SandboxInstanceState } from "./sandbox-instance.ts";
import { SandboxClient } from "../transport/client.ts";
import {
  validateWorkspaceIdentity,
  workspaceIdentityEquals,
  type WorkspaceIdentity,
} from "../workspace/identity.ts";

// ── BashOperations interface (matches Pi's contract) ────────────────────────

export interface BashOperationOptions {
  onData: (data: Buffer) => void;
  signal?: AbortSignal;
  timeout?: number;
  // NOTE: there is intentionally no `env` field. The sandbox runs commands
  // under a controlled environment assembled by the builder (see
  // manager/sandbox-builder.ts) and the in-sandbox server; environment
  // overrides from the caller are not carried through the JSONL protocol.
  // The field was removed from the interface rather than silently ignored —
  // a contract that lies about its inputs is worse than a smaller one.
}

export type BashOperationResult = Promise<{ exitCode: number | null }>;

// ── Per-project async mutex/queue ───────────────────────────────────────────

class ProjectMutex {
  private queue: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  private locked = false;

  get isLocked(): boolean {
    return this.locked;
  }

  async acquire(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.locked) {
        this.locked = true;
        resolve();
      } else {
        this.queue.push({ resolve, reject });
      }
    });
  }

  release(): void {
    if (this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.resolve();
    } else {
      this.locked = false;
    }
  }
}

// ── SandboxManager ──────────────────────────────────────────────────────────

export type InstanceState = SandboxInstanceState;

export class SandboxManager {
  private instances = new Map<string, SandboxInstanceImpl>();
  private mutexes = new Map<string, ProjectMutex>();
  private startupPromises = new Map<string, Promise<SandboxInstanceImpl>>();

  // Cached node binary path (discovered once)
  private nodeBinary: string | null = null;

  /**
   * The session workspace identity, established once at session start
   * (workspace/session.ts) and immutable thereafter. `null` means no
   * workspace has been established — the transitional state for a manager
   * used outside a Pi session (tests); exec then proceeds without
   * workspace gating, exactly as before workspace identity existed.
   */
  private workspace: WorkspaceIdentity | null = null;
  /**
   * Set when workspace initialization failed (invalid, removed, or
   * replaced directory). While set, every exec refuses with the recorded
   * actionable error — fail closed, never sandbox a substitute directory.
   */
  private workspaceError: string | null = null;

  // Server script path — must be set before first use
  serverScriptPath: string;

  constructor(serverScriptPath: string) {
    this.serverScriptPath = serverScriptPath;
  }

  /**
   * Establish the session workspace identity. Called once per manager,
   * from the session_start lifecycle (workspace/session.ts). Setting a
   * DIFFERENT identity afterwards is a contract violation — the workspace
   * is fixed for the session's lifetime (agent cwd changes, per-command
   * cwd, and tool invocations never move it) — and throws.
   */
  setWorkspace(identity: WorkspaceIdentity): void {
    if (this.workspace) {
      if (!workspaceIdentityEquals(this.workspace, identity)) {
        throw new Error(
          "Sandbox workspace identity cannot change within a session: " +
            "the workspace is captured once at session start and is immutable.",
        );
      }
      return; // same identity — idempotent no-op
    }
    this.workspace = identity;
    this.workspaceError = null;
  }

  /** Record a workspace initialization failure (see workspace/session.ts). */
  failWorkspaceInitialization(message: string): void {
    this.workspaceError = message;
  }

  /** Current workspace identity, or null when none is established. */
  getWorkspace(): WorkspaceIdentity | null {
    return this.workspace;
  }

  /** Workspace initialization failure message, or null when healthy. */
  getWorkspaceError(): string | null {
    return this.workspaceError;
  }

  /**
   * Canonical destinations of configured mounts nested strictly inside the
   * workspace — the paths host-side Edit/Write must not touch.
   *
   * Inside Bubblewrap, Bash sees the mounted source at these destinations; a
   * host-side edit/write there would modify the underlying workspace path — a
   * different filesystem object than the sandbox command sees. The workspace's
   * project config is the source of truth (the same config the sandbox uses).
   *
   *   - no workspace established → empty list (nothing to protect);
   *   - config missing → empty list (no custom mounts; auto-generated configs
   *     never nest mounts inside the workspace);
   *   - config present but INVALID → fail closed: we cannot know the shadowed
   *     paths, so Edit/Write refuse rather than risk writing through a mount.
   *
   * ── Consistency with the ACTIVE sandbox ─────────────────────────
   *
   * This reads the CURRENT project config on every call (never a cached plan),
   * so Edit/Write always enforce the policy the config describes right now.
   * The running sandbox's mounts are kept consistent with that config by the
   * config-hash check in exec(): the instance records the hash of the config it
   * was built from, and the next bash call whose config hash differs REPLACES
   * the instance. The two views therefore converge at the first bash call after
   * any config edit.
   *
   * The only window in which they can differ is between a config edit and the
   * next bash call (Edit/Write never trigger a recreation). That divergence is
   * benign and self-healing, in BOTH directions:
   *   - config ADDS a nested mount → Edit/Write protect a destination the
   *     still-running sandbox does not yet shadow (over-restriction; safe — it
   *     blocks nothing the recreated sandbox would have allowed, and the
   *     destination is about to be shadowed anyway);
   *   - config REMOVES a nested mount → Edit/Write stop protecting a
   *     destination the still-running sandbox still shadows. A host-side write
   *     there mutates the workspace path, but the running sandbox sees the
   *     MOUNT SOURCE at that destination, not the host path, so the sandbox's
   *     view is untouched; at the next recreation the destination is no longer
   *     shadowed and the host path is the source of truth, exactly as the new
   *     config intends.
   * Neither direction can escape the sandbox or corrupt its view, so no
   * instance-cached mount plan is needed; the config plus the config-hash
   * recreation check is the guarantee. A FAILED recreation leaves the old
   * instance registered but unreachable (its hash no longer matches, so exec
   * keeps refusing), while Edit/Write keep enforcing the current config —
   * fail closed, never an inconsistent policy.
   *
   * Known limitation: the protected set is derived from the config at the
   * WORKSPACE path. A nested mount defined only in a SUBDIRECTORY project's
   * config (used when bash runs in that subdirectory) is not reflected here.
   * Auto-generated configs never nest mounts inside the workspace, and users
   * who add nested mounts add them to the workspace project config, so this is
   * an edge case; it does not escape the sandbox (see above).
   */
  async getProtectedMountTargets(): Promise<string[]> {
    const workspace = this.workspace;
    if (!workspace) return [];
    const configResult = await readProjectConfig(workspace.path);
    if ("error" in configResult) {
      if (configResult.code === "missing") return [];
      throw new Error(
        `Cannot determine the workspace mount policy for Edit/Write: ${configResult.error}`,
      );
    }
    return extractNestedMountTargets(configResult, workspace);
  }

  /**
   * Execute a command inside the sandbox for the given working directory.
   */
  async exec(
    command: string,
    cwd: string,
    options: BashOperationOptions,
  ): Promise<{ exitCode: number | null }> {
    // Session workspace gate: a failed workspace initialization (invalid,
    // removed, or replaced directory) refuses every sandboxed call with
    // the recorded actionable error. Checked FIRST — before any cwd
    // canonicalization, config I/O, or sandbox work.
    if (this.workspaceError) {
      throw new Error(this.workspaceError);
    }

    // Canonicalize cwd
    const canonicalPath = await resolveCanonicalPath(cwd);
    if (!canonicalPath) {
      throw new Error(`Working directory does not exist or cannot be resolved: ${cwd}`);
    }

    // Get or create the mutex for this project
    let mutex = this.mutexes.get(canonicalPath);
    if (!mutex) {
      mutex = new ProjectMutex();
      this.mutexes.set(canonicalPath, mutex);
    }

    // Acquire the mutex (serialize per-project)
    await mutex.acquire();

    try {
      // Abort check before doing any work
      if (options.signal?.aborted) {
        throw new Error("aborted");
      }

      // Read and validate config on every invocation.
      // Auto-generate only when the config file is missing (first-run
      // convenience). An existing-but-invalid config (e.g. a legacy config
      // containing `pid: false`) must fail closed with an explicit error —
      // it is never silently overwritten or ignored.
      let config: SandboxConfig;
      const configResult = await readProjectConfig(canonicalPath);
      if ("error" in configResult) {
        if (configResult.code === "missing") {
          config = await autoGenerateConfig(canonicalPath, this.workspace);
        } else {
          throw new Error(
            `Refusing to execute: ${configResult.error}\n` +
            "Fix the configuration file and retry.",
          );
        }
      } else {
        config = configResult;
      }

      const configHash = computeConfigHash(config);

      // Check for existing instance with matching hash.
      //
      // A ready instance whose in-sandbox server has died must be REPLACED,
      // not reused: once the server exits, every exec on that instance
      // rejects forever ("Sandbox server is no longer running") and the
      // dead instance would stay in the map permanently — bricking the
      // project. Two signals cover the death:
      //   - state "failed": set by the client.setOnExit handler wired in
      //     startSandbox (the server-exit notification);
      //   - client.isDead: the transport is already known dead even if the
      //     exit event has not been processed yet.
      // Both fall through to createOrReplaceInstance, which disposes the
      // stale instance and starts a fresh one. Concurrent callers cannot
      // create duplicate replacements: the per-project mutex serializes
      // exec, and startupPromises dedupes in-flight startups.
      let instance = this.instances.get(canonicalPath);

      if (
        instance &&
        instance.state.state === "ready" &&
        !instance.client.isDead &&
        instance.configHash === configHash &&
        // Sandbox reuse requires the SAME workspace identity: an instance
        // from a different workspace must never be shared. Within one
        // manager this is structurally guaranteed (the workspace is set
        // once and instances are only created by this manager), so the
        // check is a defensive invariant against accidental sharing.
        workspaceIdentityEquals(instance.workspace, this.workspace)
      ) {
        // Reuse the existing instance. Note: an ALREADY RUNNING sandbox is
        // deliberately NOT re-validated against the workspace path — its
        // Bubblewrap mount refers to the original filesystem object
        // regardless of later host-path changes (rename/delete/recreate).
        // Workspace validation gates only NEW creation/recreation below.
        return this.executeOnInstance(instance, command, canonicalPath, options);
      }

      // Need to create or replace instance.
      //
      // Verify the session workspace STILL identifies the originally
      // established directory BEFORE creating or recreating a sandbox.
      // A removed or replaced workspace (different dev/ino at the same
      // pathname, symlink swap, deleted directory) fails here with an
      // actionable error — the extension never silently mounts a
      // replacement directory. A manager without an established workspace
      // (transitional/test state) skips this check.
      if (this.workspace) {
        await validateWorkspaceIdentity(this.workspace);
      }

      return this.createOrReplaceInstance(
        canonicalPath,
        config,
        configHash,
        command,
        options,
        mutex,
        this.workspace,
      );
    } finally {
      mutex.release();
    }
  }

  /**
   * Dispose all instances and clean up resources. Idempotent.
   */
  async dispose(): Promise<void> {
    const promises: Promise<void>[] = [];

    for (const [path, instance] of this.instances) {
      promises.push(instance.dispose());
      this.instances.delete(path);
    }

    // Clear startup promises
    this.startupPromises.clear();
    this.mutexes.clear();

    // No stale workspace state survives session disposal: the workspace is
    // session-scoped, and dispose() runs from session_shutdown.
    this.workspace = null;
    this.workspaceError = null;

    await Promise.allSettled(promises);
  }

  /**
   * Get current instance state for diagnostics (public read-only).
   */
  getInstanceCount(): number {
    return this.instances.size;
  }

  /**
   * Get the instance for a canonical project path (diagnostics/tests).
   * Returns undefined when no instance is registered.
   */
  getInstance(canonicalPath: string): SandboxInstanceImpl | undefined {
    return this.instances.get(canonicalPath);
  }

  // ── Private helpers ─────────────────────────────────────────────────────

  private async createOrReplaceInstance(
    canonicalPath: string,
    config: SandboxConfig,
    configHash: string,
    command: string,
    options: BashOperationOptions,
    mutex: ProjectMutex,
    workspace: WorkspaceIdentity | null,
  ): Promise<{ exitCode: number | null }> {
    // Check if there's already a startup in progress for this project
    let startupPromise = this.startupPromises.get(canonicalPath);

    if (!startupPromise) {
      startupPromise = this.startSandbox(canonicalPath, config, configHash, workspace).then(
        (instance) => {
          // Replace old instance if it exists
          const old = this.instances.get(canonicalPath);
          if (old && old.state.state !== "stopping") {
            old.dispose().catch(() => {});
          }
          this.instances.set(canonicalPath, instance);
          this.startupPromises.delete(canonicalPath);
          return instance;
        },
        (err) => {
          // A failed startup must not poison this project's future attempts:
          // drop the rejected promise so the next invocation retries with the
          // (possibly corrected) configuration instead of replaying a stale
          // error forever. This keeps "policy changes restart the sandbox on
          // the next bash call" working after a transient startup failure.
          this.startupPromises.delete(canonicalPath);
          throw err;
        },
      );

      this.startupPromises.set(canonicalPath, startupPromise);
    }

    const instance = await startupPromise;

    // Execute the command on the new instance
    return this.executeOnInstance(instance, command, canonicalPath, options);
  }

  private async startSandbox(
    projectPath: string,
    config: SandboxConfig,
    configHash: string,
    workspace: WorkspaceIdentity | null,
  ): Promise<SandboxInstanceImpl> {
    const fs = await import("node:fs");

    // Discover node binary
    if (!this.nodeBinary) {
      this.nodeBinary = discoverNodeBinary();
    }

    // Create session temp directory
    const tempDirectory = await mkdtemp(join(tmpdir(), "pi-bwrap-"));
    await chmod(tempDirectory, 0o700);

    // Validate mount sources exist on host
    const validationError = validateMountSources(config);
    if (validationError) {
      // Clean up the session temp dir we just created — a failed startup
      // must not leave temporary files behind.
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(`Sandbox startup failed: ${validationError}`);
    }

    // Verify server script exists on host
    if (!fs.existsSync(this.serverScriptPath)) {
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(`Server script not found: ${this.serverScriptPath}`);
    }

    // Resolve the command launcher binary (prebuilt for this architecture,
    // or compiled once from source). Fail closed: without the launcher the
    // server has no way to install the command-isolation filter, so the
    // sandbox must not start — commands would run without the session /
    // process-group restrictions.
    let launcherPath: string;
    try {
      launcherPath = resolveCommandLauncherPath();
    } catch (err) {
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(
        `Sandbox startup failed: cannot resolve command launcher: ${(err as Error).message}`,
      );
    }

    // Build the seccomp filter blob BEFORE spawning. Fail closed: on an
    // unsupported architecture (or any build error) the sandbox must not
    // start — running without the signalling restrictions is never allowed.
    let seccompBlob: Buffer;
    try {
      seccompBlob = buildHostSeccompFilter();
    } catch (err) {
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(
        `Sandbox startup failed: cannot build seccomp filter: ${(err as Error).message}`,
      );
    }

    // Build the command-isolation filter (setsid/setpgid → EPERM for bash
    // and descendants). Same fail-closed contract as the signal filter: it
    // is delivered to the server via the trusted startup channel and handed
    // to every command launcher on a per-command pipe fd.
    let commandFilterBlob: Buffer;
    try {
      commandFilterBlob = buildHostCommandIsolationFilter();
    } catch (err) {
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(
        `Sandbox startup failed: cannot build command-isolation filter: ${(err as Error).message}`,
      );
    }
    const commandFilterB64 = commandFilterBlob.toString("base64");

    // Build Bubblewrap argv. The workspace identity drives the dedicated
    // read/write workspace bind and its parent-directory protection (see
    // manager/mount-plan.ts); it is the same workspace identity established at
    // session start — never derived from projectPath or the command cwd.
    //
    // The mount plan validates fail-closed (conflicting workspace mounts,
    // missing nested destinations, writable ancestors, removed workspace, …).
    // A validation failure must not leak the session temp dir, so this is
    // wrapped with the same cleanup contract as the spawn below.
    let args: string[];
    try {
      args = buildBubblewrapArgs(
        config,
        projectPath,
        tempDirectory,
        this.serverScriptPath,
        this.nodeBinary,
        launcherPath,
        commandFilterB64,
        configHash,
        1, // generation
        workspace,
      );
    } catch (err) {
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(`Sandbox startup failed: ${(err as Error).message}`);
    }

    // Spawn Bubblewrap.
    // stdio layout: 0=stdin (host→server JSONL), 1=stdout (server→host JSONL),
    // 2=stderr (diagnostics), 3=seccomp filter fd (matches --seccomp in argv).
    let bubblewrap: ChildProcess;
    try {
      bubblewrap = spawn("/usr/bin/bwrap", args, {
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          SANDBOX_CONFIG_HASH: configHash,
          SANDBOX_GENERATION: String(1),
        },
      });
    } catch (err) {
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(`Failed to start Bubblewrap: ${(err as Error).message}`);
    }

    // Deliver the seccomp filter over fd SECCOMP_FILTER_FD.
    // bwrap reads the program from this descriptor until EOF and applies it
    // before exec'ing the server; if we never close our write end, bwrap
    // blocks forever. Fail closed if the descriptor is unusable.
    const seccompFd = bubblewrap.stdio[SECCOMP_FILTER_FD];
    if (!seccompFd || typeof (seccompFd as { write?: unknown }).write !== "function") {
      bubblewrap.kill("SIGKILL");
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(
        `Sandbox startup failed: seccomp filter fd ${SECCOMP_FILTER_FD} is not available`,
      );
    }
    // bwrap may exit before draining the pipe (e.g. invalid mount config);
    // such write failures surface as startup failures via the ready
    // handshake. Attach a no-op listener so an 'error' event on this
    // stream never crashes the extension process.
    (seccompFd as import("node:stream").Writable).on("error", () => {});
    try {
      (seccompFd as { write: (b: Buffer) => void; end: () => void }).write(seccompBlob);
      (seccompFd as { end: () => void }).end();
    } catch (err) {
      bubblewrap.kill("SIGKILL");
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(
        `Sandbox startup failed: cannot deliver seccomp filter: ${(err as Error).message}`,
      );
    }

    // Capture server stderr for diagnostics — BOUNDED: only the most recent
    // output is retained. A long-lived sandbox must never accumulate server
    // stderr without limit (unbounded memory); the buffer exists to explain
    // startup failures and recent server diagnostics.
    const stderrParts: string[] = [];
    let stderrBytes = 0;
    const MAX_STDERR_BYTES = 64 * 1024;
    bubblewrap.stderr!.on("data", (chunk: Buffer) => {
      const s = chunk.toString("utf-8");
      stderrParts.push(s);
      stderrBytes += s.length;
      while (stderrBytes > MAX_STDERR_BYTES && stderrParts.length > 1) {
        stderrBytes -= stderrParts.shift()!.length;
      }
    });

    // Create the protocol client
    const generation = 1;
    const client = new SandboxClient({
      childProcess: bubblewrap,
      expectedConfigHash: configHash,
      generation,
    });

    // Create the instance BEFORE the handshake so the server-exit
    // notification can be wired while the ready message may still arrive.
    const instance = new SandboxInstanceImpl({
      projectPath,
      configHash,
      generation,
      tempDirectory,
      process: bubblewrap,
      client,
      workspace,
    });

    // Dead-server recovery: if the in-sandbox server exits unexpectedly
    // (crash, OOM, host OOM-killer, --die-with-parent teardown), mark the
    // instance "failed" so the next exec() disposes it and starts a fresh
    // instance instead of rejecting every request forever. Deliberate
    // disposal sets "stopping" first, so a normal shutdown never lands in
    // "failed"; the state guard makes the handler idempotent.
    client.setOnExit((code, signal) => {
      if (instance.state.state === "ready") {
        instance.state = {
          state: "failed",
          error: `Sandbox server exited unexpectedly (code=${code}, signal=${signal})`,
        };
      }
    });

    // Wait for ready handshake with a timeout. The timer handle is kept and
    // cleared once the handshake settles — otherwise a pending 15 s timer
    // keeps the event loop alive after every successful startup (delaying
    // test-process exit and clean extension shutdown).
    let readyInfo: { configHash: string; generation: number };
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      readyInfo = await Promise.race([
        client.waitForReady(),
        new Promise((_, reject) => {
          readyTimer = setTimeout(
            () => reject(new Error("Sandbox startup timed out after 15 seconds")),
            15000,
          );
        }),
      ]);
    } catch (err) {
      const stderr = stderrParts.join("");
      bubblewrap.kill("SIGKILL");
      await this.cleanupTempDir(tempDirectory).catch(() => {});
      throw new Error(
        `Sandbox startup failed: ${(err as Error).message}${stderr ? `\nServer stderr: ${stderr}` : ""}`,
      );
    } finally {
      if (readyTimer) clearTimeout(readyTimer);
    }

    instance.state = { state: "ready", info: readyInfo };

    return instance;
  }

  private async executeOnInstance(
    instance: SandboxInstanceImpl,
    command: string,
    cwd: string,
    options: BashOperationOptions,
  ): Promise<{ exitCode: number | null }> {
    return this.runCommandWithAbortion(instance, command, cwd, options);
  }

  /**
   * Run a command with abort and timeout handling.
   *
   * ONE cancellation path for everything: the caller's AbortSignal and the
   * per-command timeout both funnel into an internal AbortController passed
   * to SandboxClient.exec(), which sends exactly one JSONL cancel message
   * (same command ID) when it fires; the server then runs its SIGTERM →
   * 3 s grace → SIGKILL process-group cleanup. A timeout therefore no
   * longer merely abandons the host-side promise — the command is actually
   * terminated server-side and its late output is suppressed (the client
   * drops data for aborted requests).
   *
   * Caller-visible conventions are preserved: the promise rejects with
   * "aborted" for signal-driven cancellation and `timeout:<ms>` for
   * timeouts, immediately — independently of when server-side cleanup
   * finishes.
   *
   * Mutex discipline: the project mutex is held until the SERVER-side
   * lifecycle completes (the client's onComplete: the server reported the
   * command's exit, or the transport ended tracking). Releasing it when the
   * caller promise rejects would let a second command start while a
   * timed-out/aborted one is still running server-side, breaking the
   * "serialize per-project" guarantee.
   */
  private async runCommandWithAbortion(
    instance: SandboxInstanceImpl,
    command: string,
    cwd: string,
    options: BashOperationOptions,
  ): Promise<{ exitCode: number | null }> {
    // An already-aborted signal must not reach the sandbox at all.
    if (options.signal?.aborted) {
      throw new Error("aborted");
    }

    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (options.signal) {
      options.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = options.timeout
      ? new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // Preserve the existing timeout rejection convention…
            reject(new Error(`timeout:${options.timeout}`));
            // …and cancel server-side: SIGTERM → grace → SIGKILL the
            // command's process group. Without this the command would keep
            // running and its late output would flow into a settled tool
            // call's handler.
            controller.abort();
          }, options.timeout! * 1000);
        })
      : null;

    // Server-lifecycle completion signal (resolves exactly once, when the
    // server reports this command's exit or the transport ends tracking).
    let resolveCompletion!: () => void;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });

    const callerPromise = instance.client.exec(
      command,
      cwd,
      options.onData,
      controller.signal,
      resolveCompletion,
    );

    try {
      if (!timeoutPromise) {
        return await callerPromise;
      }
      return await Promise.race([callerPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener("abort", onCallerAbort);
      }
      // Hold the mutex until the server-side lifecycle is truly complete —
      // including when the caller promise already settled via abort/timeout.
      await completion;
    }
  }

  private async cleanupTempDir(tempDirectory: string): Promise<void> {
    const fs = await import("node:fs");
    if (fs.existsSync(tempDirectory)) {
      fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
  }
}

// ── Auto-generate default config on first run ────────────────────────────────

async function autoGenerateConfig(
  projectPath: string,
  workspace: WorkspaceIdentity | null,
): Promise<SandboxConfig> {
  const fs = await import("node:fs");
  const { writeFile, mkdir } = await import("node:fs/promises");

  // Discover the active Node installation (nvm's `current` symlink layout,
  // or a system install) — never a hardcoded per-host version path.
  const nvmBin = resolveNvmBinDir();

  // Detect common system paths that exist on the host
  const mounts: SandboxConfig["mounts"] = [
    { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
    { type: "ro-bind", source: "/usr/lib", target: "/usr/lib" },
    { type: "ro-bind", source: "/usr/share", target: "/usr/share" },
  ];

  // Add the discovered Node bin dir if it exists
  if (nvmBin && fs.existsSync(nvmBin)) {
    mounts.push({ type: "ro-bind", source: nvmBin, target: nvmBin });
  }

  // The dedicated workspace read/write bind (manager/mount-plan.ts) covers the
  // session workspace, so newly generated configs do NOT add a generic
  // read-only mount for the workspace itself. A project that lies OUTSIDE the
  // established workspace (or when no workspace has been established — the
  // transitional state for a manager used outside a Pi session) keeps the
  // read-only project mount so the directory remains accessible for --chdir.
  const coveredByWorkspace =
    workspace !== null &&
    (projectPath === workspace.path || projectPath.startsWith(workspace.path + "/"));
  if (!coveredByWorkspace) {
    mounts.push({ type: "ro-bind", source: projectPath, target: projectPath });
  }

  // Add session tmp
  mounts.push({ type: "session-tmp", target: "/tmp" });

  const config: SandboxConfig = {
    version: 1,
    mounts,
    network: false,
    // PID namespace isolation is unconditional and not configurable —
    // newly generated configs omit the legacy `pid` property entirely.
    namespaces: { user: true, ipc: true, uts: true },
  };

  // Write config file atomically
  const cfgPath = projectConfigPath(projectPath);
  const cfgDir = dirname(cfgPath);
  if (!fs.existsSync(cfgDir)) {
    await mkdir(cfgDir, { recursive: true, mode: 0o700 });
  }
  await writeFile(cfgPath, JSON.stringify(config, null, 2), { mode: 0o600 });

  // Log via stderr (will appear in Pi's tool output)
  process.stderr.write(`[sandbox] Auto-generated config at ${cfgPath}\n`);
  return config;
}

import { existsSync, chmodSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import type { SandboxConfig } from "../config/schema.ts";
import { SECCOMP_FILTER_FD } from "../seccomp/filter.ts";
import { buildMountPlan, renderMountPlanArgs, SERVER_MOUNT_TARGET } from "./mount-plan.ts";
import type { WorkspaceIdentity } from "../workspace/identity.ts";

/**
 * Build the Bubblewrap argv array from a validated SandboxConfig.
 * Returns an array suitable for spawn("/usr/bin/bwrap", argv, ...).
 *
 * The command launcher and the compiled command-isolation filter are
 * REQUIRED parameters (no defaults): both are security-critical and there
 * is no unfiltered fallback. Callers must resolve them via
 * {@link resolveCommandLauncherPath} and buildHostCommandIsolationFilter()
 * (fail closed on error).
 *
 * The filesystem setup (workspace read/write bind, configured mounts, session
 * /tmp, server/launcher, parent-directory setup, and workspace-parent
 * protection) is built, validated, and ordered by the unified mount plan in
 * manager/mount-plan.ts. `workspace` is the established session workspace
 * identity; when null (transitional state — a manager used outside
 * a Pi session), no workspace bind is generated and configured mounts behave
 * exactly as before.
 */
export function buildBubblewrapArgs(
  config: SandboxConfig,
  projectPath: string,
  tempDirectory: string,
  serverScriptPath: string,
  nodeBinary: string,
  launcherPath: string,
  commandFilterB64: string,
  configHash: string = "",
  generation: number = 1,
  workspace: WorkspaceIdentity | null = null,
): string[] {
  // Fail closed on a missing or incompatible launcher binary.
  if (!existsSync(launcherPath)) {
    throw new Error(`command launcher binary not found: ${launcherPath}`);
  }

  // Validate the command-isolation filter before it reaches the sandbox:
  // it must decode to a non-empty, 8-byte-aligned (whole cBPF instructions)
  // program. The launcher re-validates per command and the kernel's cBPF
  // verifier rejects malformed programs at install time; this early check
  // turns a broken filter into an immediate, explicit startup failure.
  const commandFilterBytes = Buffer.from(commandFilterB64, "base64").length;
  if (commandFilterBytes === 0 || commandFilterBytes % 8 !== 0 || commandFilterBytes > 32 * 1024) {
    throw new Error(
      "command-isolation filter is missing or invalid (expected base64 of a non-empty, 8-byte-aligned cBPF program)",
    );
  }

  const args: string[] = [];

  // ── Namespace and security flags ────────────────────────────────────────
  args.push("--die-with-parent");
  args.push("--new-session");

  if (config.namespaces.user) {
    args.push("--unshare-user");
    args.push("--disable-userns");
  }

  // PID namespace isolation is unconditional — every sandbox invocation gets
  // a private PID namespace. This flag must never depend on configuration,
  // and there is no fallback to the host PID namespace: if Bubblewrap cannot
  // create the namespace, startup fails.
  args.push("--unshare-pid");

  if (config.namespaces.ipc) {
    args.push("--unshare-ipc");
  }
  if (config.namespaces.uts) {
    args.push("--unshare-uts");
  }

  // V1 always unshares network (network: false means no network access)
  args.push("--unshare-net");

  // Drop all capabilities
  args.push("--cap-drop", "ALL");

  // ── Seccomp filter ──────────────────────────────────────────────────────
  // Mandatory, unconditional, and non-configurable: the compiled filter is
  // passed as a serialized cBPF program on the file descriptor named here.
  // The manager must provide a writable pipe at this stdio index, write the
  // filter blob to it, and close it — bwrap reads until EOF and installs the
  // filter via prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER) before exec'ing
  // the server. Startup fails (bwrap exits non-zero) if the descriptor is
  // missing or the program is invalid; there is no unsandboxed fallback.
  args.push("--seccomp", String(SECCOMP_FILTER_FD));

  // ── Filesystem setup (unified mount plan) ─────────────────────────────────
  // The workspace read/write bind, configured read-only/tmpfs mounts, the
  // session /tmp bind, the server + launcher mounts, parent-directory setup,
  // arch-compatibility symlinks, and the workspace-parent protection (a
  // synthetic read-only tmpfs root + --remount-ro) are planned, validated, and
  // ordered together in manager/mount-plan.ts, then rendered into Bubblewrap
  // arguments.
  //
  // Fail closed: any planning/validation error — a removed/replaced workspace,
  // a conflicting mount targeting the workspace root, a missing nested mount
  // destination inside the workspace, a writable ancestor of the workspace, a
  // missing ro-bind source, etc. — throws here. There is NO read-only
  // fallback, no unsandboxed bash, and no sandbox without the workspace mount.
  const plan = buildMountPlan({
    config,
    workspace,
    tempDirectory,
    serverScriptPath,
    launcherPath,
  });
  args.push(...renderMountPlanArgs(plan));

  // ── Environment ─────────────────────────────────────────────────────────
  args.push("--clearenv");
  // PATH for the sandbox: system dirs plus the bin directory of the
  // discovered Node installation (so commands can invoke the same Node the
  // server runs on). Derived from discovery — never a hardcoded per-host
  // version path (the Node installation layout is host-dependent).
  const nodeBinDir = dirname(nodeBinary);
  const sandboxPathParts = ["/usr/bin", "/bin"];
  if (nodeBinDir !== "/usr/bin" && nodeBinDir !== "/bin") {
    sandboxPathParts.push(nodeBinDir);
  }
  args.push("--setenv", "PATH", sandboxPathParts.join(":"));
  args.push("--setenv", "HOME", "/tmp");
  args.push("--setenv", "TMPDIR", "/tmp");
  args.push("--setenv", "LANG", "C");
  args.push("--setenv", "TERM", "dumb");

  // Pass config hash and generation to the server (clearenv wipes spawn env)
  args.push("--setenv", "SANDBOX_CONFIG_HASH", configHash);
  args.push("--setenv", "SANDBOX_GENERATION", String(generation));

  // Pass the compiled command-isolation filter to the server (base64).
  // The server decodes it once at startup, retains the buffer in memory and
  // hands it to each command launcher on a per-command pipe fd — never via
  // the writable session /tmp mount. This is a trusted startup channel:
  // bwrap sets these variables from the builder's argv and nothing inside
  // the sandbox can alter the server's environment afterwards.
  args.push("--setenv", "SANDBOX_COMMAND_FILTER_B64", commandFilterB64);

  // ── Working directory ───────────────────────────────────────────────────
  args.push("--chdir", projectPath);

  // ── Command ─────────────────────────────────────────────────────────────
  // Run the in-sandbox Node server (mounted read-only at SERVER_MOUNT_TARGET
  // by the unified mount plan).
  args.push("--", nodeBinary, SERVER_MOUNT_TARGET);

  return args;
}

/**
 * Resolve the bin directory of the active Node installation, if any.
 *
 * nvm maintains a `current` symlink pointing at the active version's
 * directory, so the path stays stable across Node upgrades without
 * hardcoding a version-specific path (the previous implementation did
 * exactly that, making the extension depend on one host's layout).
 * Returns the canonicalized directory or null when no nvm installation is
 * present. Callers must still verify the directory exists before mounting
 * it (it can disappear between calls).
 */
export function resolveNvmBinDir(): string | null {
  const home = process.env.HOME;
  if (!home) return null;
  const candidate = join(home, ".local", "share", "nvm", "current", "bin");
  try {
    if (existsSync(join(candidate, "node"))) {
      return realpathSync(candidate);
    }
  } catch {
    // fall through — no usable nvm installation
  }
  return null;
}

/**
 * Discover the Node.js binary path inside the sandbox.
 * On Arch Linux, it's typically /usr/bin/node. Candidates are ordered; the
 * first one that exists wins. The nvm path is derived from the `current`
 * symlink (see resolveNvmBinDir) — never a hardcoded version.
 *
 * NOTE: the returned binary must be reachable inside the sandbox, i.e. it
 * must live under a configured ro-bind mount (auto-generated configs mount
 * both /usr/bin and the discovered Node bin dir).
 */
export function discoverNodeBinary(): string {
  // Common paths to try — order matters; first found wins
  const nvmBin = resolveNvmBinDir();
  const candidates = [
    "/usr/bin/node",
    "/usr/local/bin/node",
    "/bin/node",
    ...(nvmBin ? [join(nvmBin, "node")] : []),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("Cannot find Node.js binary in sandbox paths: " + candidates.join(", "));
}

// ── Command launcher resolution ───────────────────────────────────────────

/**
 * Map the host architecture to the launcher binary suffix. The launcher
 * supports the same architectures as the seccomp filter implementation;
 * anything else must fail loudly (never produce or use a partial setup).
 */
export function launcherArchSuffix(): "x86_64" | "aarch64" {
  const arch = process.arch;
  if (arch === "x64") return "x86_64";
  if (arch === "arm64") return "aarch64";
  throw new Error(`unsupported architecture for command launcher: ${arch}`);
}

/**
 * Resolve the command launcher binary for the running architecture.
 *
 * Distribution: the extension ships prebuilt binaries per supported
 * architecture in launcher/bin/ (command-launcher-<arch>), so no compiler
 * is required at runtime. If no prebuilt binary exists for the current
 * architecture (e.g. the extension was copied to a different arch), the
 * binary is compiled once from launcher/command-launcher.c using the host
 * compiler (cc → gcc → clang) and cached in launcher/bin/. Any failure
 * throws — callers must fail closed (no launcher ⇒ no sandbox, never an
 * unfiltered command path).
 */
export function resolveCommandLauncherPath(): string {
  const suffix = launcherArchSuffix();
  const here = dirname(new URL(import.meta.url).pathname);
  const binDir = join(here, "..", "launcher", "bin");
  const target = join(binDir, `command-launcher-${suffix}`);

  if (existsSync(target)) {
    return target;
  }

  // No prebuilt binary for this architecture: try to compile once.
  const source = join(binDir, "..", "command-launcher.c");
  if (!existsSync(source)) {
    throw new Error(
      `command launcher not available: no prebuilt binary (${target}) and no source (${source})`,
    );
  }

  const lastErrorParts: string[] = [];
  for (const compiler of ["cc", "gcc", "clang"]) {
    const result = spawnSync(compiler, ["-O2", "-Wall", "-Wextra", "-o", target, source], {
      encoding: "utf-8",
    });
    if (!result.error && result.status === 0 && existsSync(target)) {
      chmodSync(target, 0o755);
      return target;
    }
    lastErrorParts.push(`${compiler}: ${result.error ? result.error.message : (result.stderr || "").trim()}`);
  }

  throw new Error(
    `command launcher not available: no prebuilt binary for ${suffix} and compilation failed — ` +
    `run launcher/build.sh or install a C compiler. Attempts: ${lastErrorParts.join("; ")}`,
  );
}

/**
 * Validate that all ro-bind sources exist on the host before spawning.
 */
export function validateMountSources(config: SandboxConfig): string | null {
  for (const mount of config.mounts) {
    if (mount.type === "ro-bind") {
      const source = mount.source;
      if (!existsSync(source)) {
        return `ro-bind source does not exist on host: ${source}`;
      }
    }
  }
  return null;
}

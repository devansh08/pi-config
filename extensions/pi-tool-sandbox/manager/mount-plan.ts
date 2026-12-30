/**
 * Unified mount planning for the Bubblewrap filesystem setup.
 *
 * Why this module exists: the workspace gained a dedicated
 * read/write bind mount, and that mount has to participate in the SAME
 * planning process as the configured mounts — not be bolted on at an
 * arbitrary position in the argv. This module builds an ordered, validated
 * mount plan (workspace bind + configured ro/tmpfs mounts + session /tmp +
 * server/launcher + parent-directory setup + parent protection) and renders
 * it into Bubblewrap arguments.
 *
 * ── The workspace mount ─────────────────────────────────────────────────────
 *
 * The workspace identity supplies BOTH the host source and the
 * sandbox destination of a single read/write bind mount:
 *
 *     --bind <workspace.path> <workspace.path>
 *
 * It is generated automatically from the established workspace identity —
 * never from the per-command cwd, never from `projectPath`, and never via a
 * user-configurable `rw-bind` entry (no general read/write mount type is
 * introduced). The workspace is the ONLY automatically granted read/write
 * host-directory mount.
 *
 * ── Parent-directory protection ─────────────────────────────────────────────
 *
 * The workspace root is a mount point, so it cannot be renamed or removed
 * from inside the sandbox (EBUSY). But its ancestor directories must ALSO be
 * non-writable, and "non-writable" has to be robust: a sandboxed process
 * OWNS the synthetic directories bwrap creates (they are owned by the mapped
 * uid), so a plain `--chmod 0555` is trivially reverted with `chmod u+w` —
 * verified empirically, and a reverted parent can then be renamed, moving the
 * workspace. The robust mechanism is a read-only MOUNT, which cannot be
 * reverted by the unprivileged process:
 *
 *   1. `--tmpfs S`          S = the shallowest SYNTHETIC ancestor of the
 *                          workspace (one tmpfs covers the whole subtree);
 *   2. `--dir …`            create the ancestor chain (and the workspace
 *                          destination) inside that tmpfs;
 *   3. `--bind WS WS`       the workspace read/write bind;
 *   4. `--remount-ro S`     the LAST filesystem operation — S's tmpfs (and
 *                          everything bwrap created inside it) becomes
 *                          read-only. The workspace bind is a SEPARATE mount
 *                          stacked on top, so it stays read/write (verified
 *                          empirically: --remount-ro is non-recursive).
 *
 * Ancestors already supplied by a configured read-only mount are host-backed
 * and already read-only — they are left untouched (and are NEVER chmod'd or
 * remounted: a chmod/remount of a bind-mounted path would mutate the HOST
 * filesystem object, verified empirically). Only purely synthetic directories
 * are restricted, and only via the tmpfs they live on.
 *
 * ── Ordering (deterministic, by destination relationship) ───────────────────
 *
 *   1. /dev, /run
 *   2. synthetic workspace tmpfs root (if any)
 *   3. all --dir setup (workspace ancestors, containing/unrelated targets)
 *   4. containing read-only mounts (a ro parent that holds the workspace)
 *   5. the workspace read/write bind
 *   6. nested mounts (ro children / tmpfs inside the workspace)
 *   7. unrelated configured mounts
 *   8. --remount-ro of the synthetic root
 *   9. session /tmp bind, server + launcher ro-binds, arch symlinks
 *
 * ── Validation (all fail closed, before any argv is produced) ────────────────
 *
 *   - the workspace identity is re-validated (synchronous validation);
 *   - the recognized legacy workspace self-bind (ro-bind with
 *     source == target == workspace) is omitted from the effective plan;
 *   - any OTHER mount targeting the workspace root is a conflict → reject;
 *   - a writable mount (tmpfs / session-tmp) nested ABOVE the workspace is a
 *     writable-ancestor conflict → reject (the workspace must not acquire a
 *     writable parent through another mount);
 *   - a configured mount nested inside the workspace must already exist there
 *     on the host (missing destinations are NEVER created inside the writable
 *     workspace);
 *   - a read-only mount containing the workspace must provide the workspace
 *     destination inside its source (validated on the host).
 */

import { existsSync, statSync, readlinkSync, realpathSync } from "node:fs";
import { normalizeMountPath } from "../config/schema.ts";
import type { SandboxConfig, SandboxMount, RoBindMount, TmpfsMount } from "../config/schema.ts";
import { validateWorkspaceIdentitySync, type WorkspaceIdentity } from "../workspace/identity.ts";

// ── Path helpers ─────────────────────────────────────────────────────────────

/** Absolute path components without the leading slash: /a/b -> ["a","b"]. */
function pathParts(p: string): string[] {
  return p.split("/").filter(Boolean);
}

/**
 * True when `ancestor` is a STRICT ancestor of `descendant`
 * (ancestor !== descendant, and descendant lies below it).
 */
function isStrictAncestor(ancestor: string, descendant: string): boolean {
  return descendant.startsWith(ancestor === "/" ? "/" : ancestor + "/");
}

/** Full ancestor paths of `p`, shallowest first, excluding `p` and "/". */
function ancestorPaths(p: string): string[] {
  const parts = pathParts(p);
  const out: string[] = [];
  let acc = "";
  for (let i = 0; i < parts.length - 1; i++) {
    acc += "/" + parts[i];
    out.push(acc);
  }
  return out;
}

/** `child` relative to `base` (both absolute, base a strict ancestor). */
function relPath(base: string, child: string): string {
  return child.slice(base === "/" ? 1 : base.length + 1);
}

/** Depth of an absolute path for ordering (fewer components = shallower). */
function depth(p: string): number {
  return pathParts(p).length;
}

// ── Plan types ───────────────────────────────────────────────────────────────

/** A single filesystem operation in the plan, in execution order. */
export type MountOp =
  | { kind: "dev"; path: string }
  | { kind: "tmpfs"; target: string; size?: number }
  | { kind: "dir"; path: string }
  | { kind: "ro-bind"; source: string; target: string }
  | { kind: "bind"; source: string; target: string }
  | { kind: "symlink"; target: string; linkPath: string }
  | { kind: "remount-ro"; path: string };

export interface MountPlan {
  /** Ordered Bubblewrap filesystem operations. */
  ops: MountOp[];
  /** The generated workspace read/write bind, or null when no workspace. */
  workspaceMount: { source: string; target: string } | null;
  /** The synthetic read-only tmpfs root protecting the workspace parents. */
  syntheticReadOnlyRoot: string | null;
  /** How many recognized legacy workspace self-binds were omitted. */
  legacySelfBindsOmitted: number;
}

export interface BuildMountPlanOptions {
  config: SandboxConfig;
  /** Established session workspace identity, or null (transitional/tests). */
  workspace: WorkspaceIdentity | null;
  /** Host temp dir bound at /tmp (session temp). */
  tempDirectory: string;
  serverScriptPath: string;
  launcherPath: string;
}

export const SERVER_MOUNT_TARGET = "/opt/pi-bwrap/server.mjs";
export const LAUNCHER_MOUNT_TARGET = "/opt/pi-bwrap/command-launcher";

// ── Build ────────────────────────────────────────────────────────────────────

export function buildMountPlan(opts: BuildMountPlanOptions): MountPlan {
  const { config, workspace, tempDirectory, serverScriptPath, launcherPath } = opts;

  // 1. Re-validate the workspace identity (synchronous validation)
  //    BEFORE constructing the mount. A removed/replaced workspace fails
  //    closed here — never mount a substitute directory.
  if (workspace) {
    validateWorkspaceIdentitySync(workspace);
  }

  // 2. Effective mounts: omit the recognized legacy workspace self-bind.
  const effective: SandboxMount[] = [];
  let legacySelfBindsOmitted = 0;
  for (const m of config.mounts) {
    if (workspace && m.type === "ro-bind") {
      const src = normalizeMountPath(m.source);
      const tgt = normalizeMountPath(m.target);
      if (src === workspace.path && tgt === workspace.path) {
        // Unambiguous legacy project self-bind (auto-generated legacy
        // configs mounted the project read-only at itself). The dedicated
        // workspace bind replaces it — omit it from the effective plan.
        legacySelfBindsOmitted += 1;
        continue;
      }
    }
    effective.push(m);
  }

  // Preserve the builder's historical fail-closed check: every read-only bind
  // source must exist on the host. (The manager also runs validateMountSources
  // as an early pre-check; this keeps the plan self-contained for direct
  // callers such as the unit tests.)
  for (const m of effective) {
    if (m.type === "ro-bind" && !existsSync(m.source)) {
      throw new Error(`ro-bind source does not exist: ${m.source}`);
    }
  }

  // 3. Classify each effective mount relative to the workspace + enforce
  //    conflicts. `nested` destinations are validated to already exist inside
  //    the host workspace; `containing` destinations are validated to exist
  //    inside the read-only parent's source.
  type Class = "containing" | "nested" | "unrelated";
  const classified: Array<{ mount: SandboxMount; class: Class; target: string }> = [];

  for (const m of effective) {
    const tgt = normalizeMountPath(m.target);
    if (!workspace) {
      classified.push({ mount: m, class: "unrelated", target: tgt });
      continue;
    }
    if (tgt === workspace.path) {
      throw new Error(
        `Conflicting mount: ${m.type} mount targets the workspace root (${workspace.path}). ` +
          "The workspace is mounted read/write by a dedicated bind; no other mount may target it.",
      );
    }
    if (isStrictAncestor(tgt, workspace.path)) {
      // A mount containing the workspace. Only a read-only bind may do this;
      // a writable ancestor would leave the workspace's parent writable.
      if (m.type !== "ro-bind") {
        throw new Error(
          `Writable-ancestor conflict: ${m.type} mount at ${tgt} is an ancestor of the workspace ` +
            `(${workspace.path}). The workspace must not acquire a writable parent directory through ` +
            "another mount.",
        );
      }
      const ro = m as RoBindMount;
      // The workspace destination must exist inside the parent's source.
      const rel = relPath(tgt, workspace.path);
      const destInSource = ro.source === "/" ? "/" + rel : ro.source + "/" + rel;
      if (!existsSync(destInSource)) {
        throw new Error(
          `Read-only parent mount at ${tgt} (source ${ro.source}) does not contain the workspace ` +
            `destination ${destInSource}. The workspace cannot be established beneath this parent.`,
        );
      }
      let st;
      try {
        st = statSync(destInSource);
      } catch {
        st = undefined;
      }
      if (!st || !st.isDirectory()) {
        throw new Error(
          `Read-only parent mount at ${tgt} (source ${ro.source}) does not provide a directory at ` +
            `${destInSource} for the workspace.`,
        );
      }
      classified.push({ mount: m, class: "containing", target: tgt });
    } else if (isStrictAncestor(workspace.path, tgt)) {
      // A mount nested inside the workspace. Its destination must ALREADY
      // exist in the host workspace — never create directories inside the
      // writable workspace just to accommodate a mount.
      const rel = relPath(workspace.path, tgt);
      const destInWs = workspace.path + "/" + rel;
      if (!existsSync(destInWs)) {
        throw new Error(
          `Nested mount destination does not exist inside the workspace: ${destInWs} ` +
            `(required by ${m.type} mount at ${tgt}). Missing destinations are not created inside ` +
            "the writable workspace; create it on the host or remove the mount.",
        );
      }
      if (m.type === "ro-bind") {
        const ro = m as RoBindMount;
        let srcIsDir: boolean;
        let destIsDir: boolean;
        try {
          srcIsDir = statSync(ro.source).isDirectory();
          destIsDir = statSync(destInWs).isDirectory();
        } catch {
          throw new Error(
            `Nested read-only mount at ${tgt} cannot be validated (source ${ro.source} or ` +
              `destination ${destInWs} is not accessible).`,
          );
        }
        if (srcIsDir !== destIsDir) {
          throw new Error(
            `Nested read-only mount type mismatch: source ${ro.source} is ${srcIsDir ? "a directory" : "a file"} ` +
              `but destination ${destInWs} is ${destIsDir ? "a directory" : "a file"}.`,
          );
        }
      }
      classified.push({ mount: m, class: "nested", target: tgt });
    } else {
      classified.push({ mount: m, class: "unrelated", target: tgt });
    }
  }

  // 3b. The session /tmp bind is always emitted at /tmp (writable). The
  //     workspace must not be /tmp itself nor nested beneath it.
  if (workspace) {
    if (workspace.path === "/tmp") {
      throw new Error(
        `Workspace cannot be /tmp: the session /tmp mount (writable, session-specific) occupies that ` +
          "target. Choose a project directory outside /tmp.",
      );
    }
    if (isStrictAncestor("/tmp", workspace.path)) {
      throw new Error(
        `Writable-ancestor conflict: the workspace (${workspace.path}) is nested beneath the session ` +
          "/tmp mount. The workspace must not acquire a writable parent directory through another mount.",
      );
    }
  }

  // 4. Determine the synthetic read-only root S: the shallowest workspace
  //    ancestor that is NOT covered by any effective mount target (a target
  //    equal to it, or an ancestor of it, supplies it from the host).
  let syntheticRoot: string | null = null;
  if (workspace) {
    const synth = ancestorPaths(workspace.path).filter((a) => {
      return !classified.some((c) => c.target === a || isStrictAncestor(c.target, a));
    });
    if (synth.length > 0) syntheticRoot = synth[0];
  }

  const hasContainingMount = classified.some((c) => c.class === "containing");

  // 5. Collect directories to create (synthetic only). Nested destinations
  //    inside the workspace are NEVER created (they come from the host).
  const dirs = new Set<string>();
  const addComponentsUnder = (base: string, target: string): void => {
    // Create every component of `target` strictly below `base` (base itself is
    // excluded, so a tmpfs root is never re-created), including `target`.
    // `base` must be an ancestor of `target` (all callers guarantee this).
    const baseDepth = pathParts(base).length;
    const targetParts = pathParts(target);
    let acc = base === "/" ? "" : base;
    for (let i = baseDepth; i < targetParts.length; i++) {
      acc += "/" + targetParts[i];
      if (acc !== "/" && acc !== base) dirs.add(acc);
    }
  };

  if (workspace) {
    if (hasContainingMount) {
      // A read-only mount contains the workspace: its destination is provided
      // by that mount's host source (validated above), and the mount's own
      // directory setup creates the components up to its target. Nothing to
      // create for the workspace itself.
    } else if (syntheticRoot) {
      // Create the ancestor chain + workspace destination inside the tmpfs.
      addComponentsUnder(syntheticRoot, workspace.path);
    } else {
      // No synthetic ancestors and no containing mount (workspace directly
      // under /): create the workspace destination at the root.
      addComponentsUnder("/", workspace.path);
    }
    // else: a containing read-only mount supplies the workspace destination
    // from its host source (validated above) — create nothing.
  }

  for (const c of classified) {
    if (c.class === "nested") continue; // destination comes from the workspace
    // Only read-only bind targets need a created destination directory; bwrap's
    // --tmpfs creates its own mount point, and session-tmp is bound separately.
    if (c.mount.type !== "ro-bind") continue;
    // Create the target's components. If the target lies under the synthetic
    // root, only the components below it are created (the root is a tmpfs).
    const base = syntheticRoot && isStrictAncestor(syntheticRoot, c.target) ? syntheticRoot : "/";
    addComponentsUnder(base, c.target);
  }

  // 6. Assemble the ordered operation list.
  const ops: MountOp[] = [];

  // Base filesystem.
  ops.push({ kind: "dev", path: "/dev" });
  ops.push({ kind: "tmpfs", target: "/run" });
  if (syntheticRoot) ops.push({ kind: "tmpfs", target: syntheticRoot });

  // All directory setup (deterministic: shallowest first).
  const sortedDirs = Array.from(dirs).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
  for (const d of sortedDirs) ops.push({ kind: "dir", path: d });

  // Containing read-only mounts (a ro parent that holds the workspace),
  // shallowest first, BEFORE the workspace bind.
  const containing = classified
    .filter((c) => c.class === "containing")
    .sort((a, b) => depth(a.target) - depth(b.target) || a.target.localeCompare(b.target));
  for (const c of containing) {
    const ro = c.mount as RoBindMount;
    ops.push({ kind: "ro-bind", source: ro.source, target: c.target });
  }

  // The workspace read/write bind.
  let workspaceMount: { source: string; target: string } | null = null;
  if (workspace) {
    workspaceMount = { source: workspace.path, target: workspace.path };
    ops.push({ kind: "bind", source: workspace.path, target: workspace.path });
  }

  // Nested mounts (inside the workspace), AFTER the workspace bind. These
  // retain their configured permission (ro children stay read-only).
  const nested = classified
    .filter((c) => c.class === "nested")
    .sort((a, b) => depth(a.target) - depth(b.target) || a.target.localeCompare(b.target));
  for (const c of nested) {
    if (c.mount.type === "ro-bind") {
      const ro = c.mount as RoBindMount;
      ops.push({ kind: "ro-bind", source: ro.source, target: c.target });
    } else if (c.mount.type === "tmpfs") {
      const tf = c.mount as TmpfsMount;
      ops.push({ kind: "tmpfs", target: c.target, size: tf.size });
    }
  }

  // Unrelated configured mounts (deterministic: shallowest first).
  const unrelated = classified
    .filter((c) => c.class === "unrelated")
    .sort((a, b) => depth(a.target) - depth(b.target) || a.target.localeCompare(b.target));
  for (const c of unrelated) {
    if (c.mount.type === "ro-bind") {
      const ro = c.mount as RoBindMount;
      ops.push({ kind: "ro-bind", source: ro.source, target: c.target });
    } else if (c.mount.type === "tmpfs") {
      const tf = c.mount as TmpfsMount;
      ops.push({ kind: "tmpfs", target: c.target, size: tf.size });
    }
    // session-tmp: the /tmp bind below handles it.
  }

  // Restrict the synthetic parents LAST (everything inside the tmpfs is now
  // established; the workspace bind and any nested mounts are separate stacks).
  if (syntheticRoot) ops.push({ kind: "remount-ro", path: syntheticRoot });

  // Arch-compatibility symlinks (usr-merge layout). Root-level and independent
  // of the workspace; deterministic order.
  for (const sym of archSymlinkOps()) ops.push(sym);

  // Session temp directory (writable host bind) — independent of the workspace.
  ops.push({ kind: "bind", source: tempDirectory, target: "/tmp" });

  // Server script + command launcher (read-only, under /opt).
  ops.push({ kind: "ro-bind", source: serverScriptPath, target: SERVER_MOUNT_TARGET });
  ops.push({ kind: "ro-bind", source: launcherPath, target: LAUNCHER_MOUNT_TARGET });
  ops.push({ kind: "dir", path: "/opt" });

  return {
    ops,
    workspaceMount,
    syntheticReadOnlyRoot: syntheticRoot,
    legacySelfBindsOmitted,
  };
}

// ── Render ───────────────────────────────────────────────────────────────────

/** Convert a validated mount plan into Bubblewrap arguments. */
export function renderMountPlanArgs(plan: MountPlan): string[] {
  const args: string[] = [];
  for (const op of plan.ops) {
    switch (op.kind) {
      case "dev":
        args.push("--dev", op.path);
        break;
      case "tmpfs":
        args.push("--tmpfs", op.target);
        if (op.size) args.push("--size", String(op.size));
        break;
      case "dir":
        args.push("--dir", op.path);
        break;
      case "ro-bind":
        args.push("--ro-bind", op.source, op.target);
        break;
      case "bind":
        args.push("--bind", op.source, op.target);
        break;
      case "symlink":
        args.push("--symlink", op.target, op.linkPath);
        break;
      case "remount-ro":
        args.push("--remount-ro", op.path);
        break;
    }
  }
  return args;
}

/**
 * Targets of configured mounts nested STRICTLY inside the workspace — the
 * sandbox destinations Bubblewrap shadows with a different filesystem object.
 *
 * Used by the host-side Edit/Write path validator: inside the
 * sandbox Bash sees the mounted source at these destinations, so a host-side
 * edit/write there would modify the underlying workspace path instead — a
 * different object than the sandbox command sees. Those destinations must not
 * be mutated through host-side tools.
 *
 * The recognized legacy workspace self-bind (ro-bind with source == target ==
 * workspace) is omitted, matching buildMountPlan's effective plan. Destinations
 * are returned canonicalized (they exist inside the host workspace —
 * buildMountPlan validates that for nested mounts) so comparisons against
 * canonical tool paths are consistent. A destination that cannot be canonicalized
 * falls back to its normalized form.
 */
export function extractNestedMountTargets(
  config: SandboxConfig,
  workspace: WorkspaceIdentity,
): string[] {
  const out: string[] = [];
  for (const m of config.mounts) {
    const tgt = normalizeMountPath(m.target);
    if (!tgt) continue;
    // Omit the recognized legacy project self-bind (ro-bind at itself), exactly
    // as buildMountPlan does — it is replaced by the workspace bind, not a
    // shadowing nested mount.
    if (
      m.type === "ro-bind" &&
      normalizeMountPath(m.source) === workspace.path &&
      tgt === workspace.path
    ) {
      continue;
    }
    // Only mounts nested strictly INSIDE the workspace shadow workspace paths.
    // A mount AT the workspace root is a conflict (buildMountPlan rejects it);
    // an ANCESTOR of the workspace is a containing mount, not a shadow.
    if (!isStrictAncestor(workspace.path, tgt)) continue;
    let canonical = tgt;
    try {
      canonical = realpathSync(tgt);
    } catch {
      // Destination does not exist on the host: keep the normalized form.
      // (buildMountPlan rejects such configs at sandbox startup anyway.)
    }
    out.push(canonical);
  }
  return out;
}

/** Arch-compatibility symlink operations (usr-merge layout), deterministic. */
export function archSymlinkOps(): Array<{ kind: "symlink"; target: string; linkPath: string }> {
  // On Arch, /bin, /lib, /lib64 are symlinks into /usr (usr-merge). Replicate
  // them in the sandbox root so dynamically linked binaries resolve. The
  // order is fixed (deterministic); a link absent on the host is skipped.
  const symlinks: Array<{ kind: "symlink"; target: string; linkPath: string }> = [];
  for (const link of ["/bin", "/lib", "/lib64"]) {
    try {
      const target = readlinkSync(link);
      // Absolute symlink used as-is; relative symlink resolved against "/".
      symlinks.push({
        kind: "symlink",
        target: target.startsWith("/") ? target : "/" + target,
        linkPath: link,
      });
    } catch {
      // Link does not exist on this host — nothing to replicate.
    }
  }
  return symlinks;
}
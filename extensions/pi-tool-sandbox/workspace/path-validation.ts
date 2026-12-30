/**
 * Workspace path validation for Pi's host-side filesystem tools.
 *
 * Pi's built-in Edit and Write tools operate on the HOST filesystem — not
 * inside Bubblewrap's mount namespace. This module validates every absolute
 * path they are about to touch against the FIXED session workspace identity,
 * so host-side mutations cannot:
 *
 *   - escape the workspace (including via symlinks),
 *   - follow a symlink to a location outside the workspace,
 *   - create new files/directories outside the workspace,
 *   - write to a path that Bubblewrap shadows with a nested mount (the mount
 *     plan is the authoritative source for those destinations — inside
 *     the sandbox Bash would see a DIFFERENT filesystem object there).
 *
 * Validation is fail closed and runs immediately before EVERY actual
 * filesystem operation (access / read / write / mkdir). Each operation
 * re-validates from scratch: a path that passed during `access()` is NOT
 * assumed to still be valid at `writeFile()` time — the target may have been
 * swapped, replaced, or re-pointed in between.
 *
 * Rejection errors are NEVER reported with `code === "ENOENT"`. The built-in
 * Edit tool treats an `ENOENT` from its `access()` probe as "this spelling
 * names nothing — try the next spelling", which would silently mask a policy
 * rejection as a missing file. A {@link WorkspacePathError} therefore carries
 * its own machine-readable `code` and no `ENOENT`.
 *
 * ── Scope / limits ────────────────────────────────────────────
 *
 * This is an ADDITIONAL access-control layer, not a kernel-enforced security
 * boundary. Another host process can still race a symlink/directory swap
 * between a validation and the operation it guards. Sequential execution of
 * mixed tool batches, the per-file mutation queues, and re-validating at each
 * operation narrow the practical window but do not eliminate it. Hostile
 * concurrent host processes would require filesystem-enforced isolation.
 */

import { realpath, lstat, stat } from "node:fs/promises";
import { isAbsolute, resolve as resolvePath, dirname } from "node:path";
import { validateWorkspaceIdentity, type WorkspaceIdentity } from "./identity.ts";

// ── Error type ───────────────────────────────────────────────────────────────

/** Why a host-side filesystem operation was refused — machine-readable. */
export type WorkspacePathErrorCode =
  /** The operation received a relative or empty path (Pi resolves to absolute first). */
  | "not-absolute"
  /** The path resolves outside the canonical session workspace. */
  | "outside-workspace"
  /** The path is inside the workspace lexically but a symlink resolves it outside. */
  | "symlink-escape"
  /** A symlink component (or the target itself) points at a nonexistent target. */
  | "dangling-symlink"
  /** A symlink loop was encountered while resolving. */
  | "symlink-loop"
  /** The parent of a new target is missing, not a directory, or unreachable. */
  | "invalid-parent"
  /** The path is shadowed by a nested Bubblewrap mount destination. */
  | "mount-shadowed"
  /** A permission error prevented resolution. */
  | "permission-denied"
  /** The session workspace is not established, failed to initialize, or was invalidated. */
  | "workspace-unavailable"
  /** Any other unexpected filesystem error. */
  | "fs-error";

/**
 * Actionable workspace path failure. The message names the offending path and
 * what is wrong with it. `code` is never `ENOENT` (see module header).
 */
export class WorkspacePathError extends Error {
  readonly code: WorkspacePathErrorCode;

  constructor(code: WorkspacePathErrorCode, message: string) {
    super(message);
    this.name = "WorkspacePathError";
    this.code = code;
  }
}

// ── Containment ──────────────────────────────────────────────────────────────

/**
 * Component-aware containment: true when `child` is `root` or lies below it.
 *
 * Both paths MUST already be normalized absolute paths (no trailing slash
 * except "/", no "..", no duplicate slashes — callers pass through
 * {@link normalizeAbs} / `path.resolve` first). This is deliberately NOT a
 * raw string-prefix comparison: the sibling `/project-a-evil` is NOT within
 * `/project-a`, because containment compares whole path components
 * (`child` must start with `root + "/"` or equal `root`).
 */
export function isWithin(root: string, child: string): boolean {
  if (child === root) return true;
  const prefix = root === "/" ? "/" : root + "/";
  return child.startsWith(prefix);
}

/** Collapse redundant slashes / a trailing slash; keep the leading slash. */
export function normalizeAbs(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return "/" + parts.join("/");
}

// ── Workspace context ────────────────────────────────────────────────────────

/**
 * The slice of session workspace state the guarded Edit/Write operations read.
 * {@link import("../manager/sandbox-manager.ts").SandboxManager} satisfies this;
 * tests may supply a stub. Everything is resolved per operation so a config or
 * workspace change mid-session is observed, not cached.
 */
export interface WorkspaceToolContext {
  /** Current workspace identity, or null when none is established. */
  getWorkspace(): WorkspaceIdentity | null;
  /** Recorded workspace-initialization failure message, or null when healthy. */
  getWorkspaceError(): string | null;
  /** Canonical destinations of configured mounts nested inside the workspace. */
  getProtectedMountTargets(): Promise<string[]>;
}

// ── Public entry point ───────────────────────────────────────────────────────

/**
 * Validate `target` (an absolute path handed to a built-in filesystem
 * operation) for a host-side Edit/Write mutation.
 *
 * Order of checks (all fail closed):
 *   1. the session workspace gate — initialization failure or an unestablished
 *      workspace refuses immediately (never falls back to process.cwd());
 *   2. the workspace identity is RE-validated against the filesystem — a
 *      removed/replaced workspace refuses rather than operating on a
 *      substitute directory;
 *   3. the current nested-mount destinations are read and the target is
 *      checked against them (see {@link validateTargetPath}).
 *
 * @param target  absolute path the built-in operation is about to touch
 * @param op      short human label for the operation (error messages)
 * @param ws      session workspace state
 */
export async function validateToolPath(
  target: string,
  op: string,
  ws: WorkspaceToolContext,
): Promise<void> {
  // 1. Workspace gate — checked FIRST, before any path or config work.
  const wsError = ws.getWorkspaceError();
  if (wsError) {
    throw new WorkspacePathError(
      "workspace-unavailable",
      `${op} refused: workspace initialization failed for this session.\n${wsError}`,
    );
  }
  const workspace = ws.getWorkspace();
  if (!workspace) {
    throw new WorkspacePathError(
      "workspace-unavailable",
      `${op} refused: no session workspace is established. The workspace is captured once at session ` +
        "start and is required for Edit/Write; it is never derived from the working directory.",
    );
  }

  // 2. Re-validate the identity against the filesystem.
  //    A removed/replaced workspace refuses here — never operate on a
  //    substitute. Cheap in the common case (unchanged directory), and it is
  //    what catches a workspace swapped between two operations.
  try {
    await validateWorkspaceIdentity(workspace);
  } catch (err) {
    throw new WorkspacePathError(
      "workspace-unavailable",
      `${op} refused: the session workspace is no longer valid — ${(err as Error).message}`,
    );
  }

  // 3. Nested-mount destinations (the mount plan is the source of truth).
  const protectedMountTargets = await ws.getProtectedMountTargets();

  await validateTargetPath(target, workspace, protectedMountTargets);
}

// ── Target validation ────────────────────────────────────────────────────────

/** The two locations a validated target maps to (for callers/tests). */
export interface ValidatedPath {
  /** Lexically normalized absolute path (symlinks NOT followed). */
  normalized: string;
  /** Canonical (symlink-resolved) location. For a new target, the canonical
   *  existing parent + the to-be-created components. */
  canonical: string;
}

/**
 * Validate that `target` may be touched by a host-side tool, given the session
 * workspace and the nested-mount destinations to avoid.
 *
 *   1. absolute-path check;
 *   2. lexical normalization + component-aware containment pre-check (§3.1);
 *   3. canonical resolution — through symlinks for existing targets, via the
 *      nearest existing parent for new ones (§3.2/§3.3) — which is
 *      AUTHORITATIVE for containment;
 *   4. nested-mount shadowing check against both forms (§4).
 *
 * Throws {@link WorkspacePathError} (never ENOENT) on rejection.
 */
export async function validateTargetPath(
  target: string,
  workspace: WorkspaceIdentity,
  protectedMountTargets: readonly string[],
): Promise<ValidatedPath> {
  const workspacePath = normalizeAbs(workspace.path);

  if (typeof target !== "string" || target.length === 0) {
    throw new WorkspacePathError(
      "fs-error",
      "Filesystem operation received an empty or non-string path.",
    );
  }
  if (!isAbsolute(target)) {
    throw new WorkspacePathError(
      "not-absolute",
      `Filesystem operation path must be absolute: ${target}. ` +
        "Pi resolves tool paths against the working directory before invoking operations; " +
        "a relative path reaching this layer is a contract violation.",
    );
  }

  // §3.1 — lexical normalization (collapse "..", ".", duplicate slashes).
  // Symlinks are NOT followed here; that is the canonical resolution below.
  const normalized = resolvePath(target);

  // Component-aware containment pre-check. Computed up front so the error can
  // distinguish a plainly-outside path from a symlinked one. NOT solely
  // decisive: a path reached through a symlinked working directory can be
  // lexically outside yet canonically inside, and is judged by the canonical
  // resolution (which is authoritative).
  const lexicalInside = isWithin(workspacePath, normalized);

  // §3.2 / §3.3 — canonical resolution (authoritative).
  const canonical = await resolveCanonicalTarget(normalized);

  if (!isWithin(workspacePath, canonical)) {
    if (lexicalInside) {
      throw new WorkspacePathError(
        "symlink-escape",
        `Path escapes the workspace through a symlink: ${normalized} resolves to ${canonical}, ` +
          `outside the session workspace (${workspacePath}). Refusing.`,
      );
    }
    throw new WorkspacePathError(
      "outside-workspace",
      `Path is outside the session workspace: ${normalized} (resolves to ${canonical}); ` +
        `the workspace is ${workspacePath}. Refusing.`,
    );
  }

  // §4 — nested-mount shadowing. Reject at or beneath any configured mount
  // destination inside the workspace: inside the sandbox Bash would see the
  // mounted source there, so a host-side mutation would modify a DIFFERENT
  // filesystem object than the sandbox command sees. Checked against BOTH the
  // lexical and the canonical form, so a symlink into a mount target is caught.
  for (const mountTarget of protectedMountTargets) {
    const mt = normalizeAbs(mountTarget);
    if (
      normalized === mt ||
      isWithin(mt, normalized) ||
      canonical === mt ||
      isWithin(mt, canonical)
    ) {
      throw new WorkspacePathError(
        "mount-shadowed",
        `Path ${normalized} is shadowed by a nested Bubblewrap mount at ${mt}. Inside the sandbox, ` +
          "Bash sees the mounted source there, so a host-side edit/write would modify a different " +
          "filesystem object than the sandbox command sees. Refusing; run the change inside the " +
          "sandbox, or remove the nested mount.",
      );
    }
  }

  return { normalized, canonical };
}

// ── Canonical resolution ─────────────────────────────────────────────────────

/**
 * Canonical (symlink-resolved) location of `normalized` (absolute, lexically
 * normalized).
 *
 *   - Existing target (file, directory, or symlink): `realpath`, following
 *     every symlink. Loops, dangling components, and other resolution errors
 *     are classified and rejected.
 *   - Nonexistent target (Write's new files/dirs): the nearest EXISTING
 *     ancestor is located and canonicalized; it must be inside the workspace
 *     and be a directory; the to-be-created components are appended to the
 *     canonical ancestor. A dangling symlink anywhere among the existing
 *     ancestors is rejected.
 */
async function resolveCanonicalTarget(normalized: string): Promise<string> {
  // Fast path: resolve the whole path (follows all symlinks).
  try {
    return await realpath(normalized);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new WorkspacePathError("symlink-loop", `Symlink loop while resolving ${normalized}.`);
    }
    if (code !== "ENOENT") {
      // ENOTDIR (a component is a regular file), EACCES, etc.
      throw classifyResolutionError(normalized, err);
    }
    // ENOENT: the target is missing, OR it is a dangling symlink as the final
    // component. Distinguish: does the final component exist as a symlink?
    let lst: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      lst = await lstat(normalized);
    } catch {
      lst = null; // truly missing
    }
    if (lst && lst.isSymbolicLink()) {
      throw new WorkspacePathError(
        "dangling-symlink",
        `Path is a symlink whose target does not exist: ${normalized}. Refusing.`,
      );
    }
    // Genuinely new target: resolve through the nearest existing parent.
    return await resolveViaExistingParent(normalized);
  }
}

/**
 * Canonical location for a target that does not exist yet: find the nearest
 * existing ancestor, canonicalize it, verify it is a directory inside the
 * workspace, then append the to-be-created components.
 */
async function resolveViaExistingParent(normalized: string): Promise<string> {
  const ancestor = await findExistingAncestor(normalized);

  // Canonicalize the ancestor (it exists per lstat; realpath follows any
  // symlink it is). A failure here means a dangling symlink chain or a loop
  // among the EXISTING components.
  let canonicalAncestor: string;
  try {
    canonicalAncestor = await realpath(ancestor);
  } catch (err) {
    throw classifyResolutionError(ancestor, err);
  }

  let st;
  try {
    st = await stat(canonicalAncestor);
  } catch (err) {
    throw new WorkspacePathError(
      "invalid-parent",
      `The parent of new file ${normalized} cannot be inspected (${canonicalAncestor}): ${(err as Error).message}`,
    );
  }
  if (!st.isDirectory()) {
    throw new WorkspacePathError(
      "invalid-parent",
      `The parent of new file ${normalized} is not a directory: ${canonicalAncestor}.`,
    );
  }

  // The canonical location of the new target = canonical ancestor + the
  // remaining (to-be-created) components. `ancestor` is a strict string prefix
  // of `normalized` (it was reached by repeated dirname()), so the slice is
  // the trailing components; it begins with "/" unless the ancestor is "/".
  const rest = normalized.slice(ancestor.length);
  return canonicalAncestor + rest;
}

/**
 * Walk upward from `dirname(normalized)` until a path that exists (per lstat,
 * so a symlink ancestor counts) is found. "/" always exists, so this terminates.
 */
async function findExistingAncestor(normalized: string): Promise<string> {
  let cur = dirname(normalized);
  for (;;) {
    try {
      await lstat(cur);
      return cur;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        const parent = dirname(cur);
        if (parent === cur) {
          // "/" does not exist — impossible on a sane system; fail closed.
          throw new WorkspacePathError(
            "invalid-parent",
            `No existing parent directory could be found for ${normalized}.`,
          );
        }
        cur = parent;
        continue;
      }
      throw classifyResolutionError(cur, err);
    }
  }
}

/** Map a resolution errno to an actionable {@link WorkspacePathError}. */
function classifyResolutionError(p: string, err: unknown): WorkspacePathError {
  const e = err as NodeJS.ErrnoException;
  switch (e?.code) {
    case "ELOOP":
      return new WorkspacePathError("symlink-loop", `Symlink loop while resolving ${p}.`);
    case "ENOTDIR":
      return new WorkspacePathError(
        "invalid-parent",
        `A path component of ${p} is not a directory.`,
      );
    case "EACCES":
    case "EPERM":
      return new WorkspacePathError(
        "permission-denied",
        `Permission denied while resolving ${p}: ${e.message}`,
      );
    case "ENOENT":
      // Reached only for an EXISTING path whose realpath is ENOENT — i.e. a
      // dangling symlink component.
      return new WorkspacePathError(
        "dangling-symlink",
        `A symlink component of ${p} points at a nonexistent target.`,
      );
    default:
      return new WorkspacePathError(
        "fs-error",
        `Failed to resolve ${p}: ${e?.message ?? String(err)}`,
      );
  }
}
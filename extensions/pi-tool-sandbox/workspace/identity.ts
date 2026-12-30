/**
 * Workspace identity — the fixed directory Pi started the session in.
 *
 * The workspace is the session's writable-root candidate: it is captured
 * ONCE at session start (see workspace/session.ts) and is immutable for
 * the session's lifetime. It is deliberately independent of:
 *
 *   - the agent's current working directory (bash `cd`, per-command cwd),
 *   - `process.cwd()` (the extension process may start elsewhere),
 *   - the per-project sandbox configuration (config identity is separate).
 *
 * Identity = canonical absolute path + filesystem device/inode numbers.
 * The canonical path identifies the mount source; dev+ino detect the case
 * where the original directory has been removed or replaced by a different
 * directory at the same pathname (rename/delete/recreate, symlink swap).
 * A replacement directory must NEVER silently become the workspace.
 *
 * This module's scope: identity capture + validation only. It does not
 * change the filesystem permission model — the workspace's read/write
 * mount is built separately by manager/mount-plan.ts.
 */

import { realpath, stat, access } from "node:fs/promises";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * Immutable workspace identity, captured at session initialization.
 *
 * `path` is ALWAYS the canonicalized (symlink-resolved) absolute path —
 * equivalent path spellings (trailing slashes, `..`, symlink aliases)
 * collapse to one identity. `dev`/`ino` pin the filesystem object itself.
 */
export interface WorkspaceIdentity {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

/** Why a workspace operation failed — machine-readable, for tests and UI. */
export type WorkspaceErrorCode =
  /** The candidate path was relative; an absolute path is required. */
  | "not-absolute"
  /** The path (or a symlink component) does not exist. */
  | "not-found"
  /** A symlink component points at a nonexistent target. */
  | "symlink-target-missing"
  /** The resolved path exists but is not a directory (e.g. a regular file). */
  | "not-a-directory"
  /** The directory exists but is not readable/traversable by this process. */
  | "not-accessible"
  /** The directory exists but is not writable by the host process. */
  | "not-writable"
  /** An unexpected filesystem error during canonicalization/stat. */
  | "fs-error"
  /** The captured workspace no longer exists or was replaced by another object. */
  | "invalidated";

/**
 * Actionable workspace failure. Every message names the offending path and
 * what is wrong with it — workspace failures are user-facing and must be
 * fixable without reading source.
 */
export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

// ── Initialization ───────────────────────────────────────────────────────────

/**
 * Capture the workspace identity for a session's initial directory.
 *
 * Steps (all fail-closed, with actionable errors):
 *   1. the candidate MUST be an absolute path (Pi's session context always
 *      provides one; a relative candidate is a contract violation — we
 *      never guess a base directory to resolve it against);
 *   2. resolve it through symlinks to a canonical absolute path;
 *   3. verify the resolved path exists and is a directory;
 *   4. verify it is accessible (read+execute) AND writable by the host
 *      process — the workspace is the future writable root, so a
 *      read-only directory cannot serve as one;
 *   5. capture path + dev + ino.
 *
 * Symlinks are followed (step 2): the workspace is the TARGET directory,
 * so alias paths never create divergent identities.
 */
export async function initializeWorkspace(initialDir: string): Promise<WorkspaceIdentity> {
  if (typeof initialDir !== "string" || initialDir.length === 0) {
    throw new WorkspaceError(
      "not-absolute",
      "Workspace directory must be a non-empty path; got an empty or non-string value.",
    );
  }
  if (!isAbsolute(initialDir)) {
    throw new WorkspaceError(
      "not-absolute",
      `Workspace directory must be an absolute path: ${initialDir}. ` +
        "The session's initial working directory must be resolved before sandbox initialization; " +
        "refusing to guess a base directory.",
    );
  }

  // 1. Canonicalize (follow symlinks). Distinguish "missing" from "broken
  // symlink" from "unexpected fs error" so the error is actionable.
  let resolved: string;
  try {
    resolved = await realpath(initialDir);
  } catch (err) {
    throw classifyRealpathError(initialDir, err);
  }

  // 2. The resolved path must exist and be a DIRECTORY. (Checking
  // accessibility alone would let a regular file through; realpath can also
  // succeed on a file.)
  let st;
  try {
    st = await stat(resolved);
  } catch (err) {
    throw new WorkspaceError(
      "fs-error",
      `Workspace path resolved to ${resolved}, but it could not be inspected: ${(err as Error).message}`,
    );
  }
  if (!st.isDirectory()) {
    throw new WorkspaceError(
      "not-a-directory",
      `Workspace path is not a directory: ${resolved} (resolved from ${initialDir}). ` +
        "The workspace must be a directory.",
    );
  }

  // 3. Accessibility (read + traverse), then writability — checked
  // separately so the error says exactly which property is missing.
  try {
    await access(resolved, constants.R_OK | constants.X_OK);
  } catch (err) {
    throw new WorkspaceError(
      "not-accessible",
      `Workspace directory is not accessible (read/traverse) by this process: ${resolved} — ${(err as Error).message}`,
    );
  }
  try {
    await access(resolved, constants.W_OK);
  } catch (err) {
    throw new WorkspaceError(
      "not-writable",
      `Workspace directory is not writable by the host process: ${resolved} — ${(err as Error).message}. ` +
        "The workspace is the session's writable root candidate and must be writable.",
    );
  }

  // 4. Capture the identity from the same stat result.
  return { path: resolved, dev: st.dev, ino: st.ino };
}

function classifyRealpathError(candidate: string, err: unknown): WorkspaceError {
  const e = err as NodeJS.ErrnoException;
  if (e?.code === "ENOENT") {
    // Distinguish a broken symlink from a plain missing path: lstat the
    // candidate itself (without following) to see whether it IS a symlink.
    try {
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink()) {
        return new WorkspaceError(
          "symlink-target-missing",
          `Workspace path is a symlink whose target does not exist: ${candidate}`,
        );
      }
    } catch {
      // lstat failed too (e.g. a missing parent component) — fall through
      // to the generic "not found" classification.
    }
    return new WorkspaceError(
      "not-found",
      `Workspace directory does not exist: ${candidate}`,
    );
  }
  if (e?.code === "ENOTDIR") {
    return new WorkspaceError(
      "not-found",
      `Workspace path traverses a non-directory component: ${candidate}`,
    );
  }
  if (e?.code === "EACCES" || e?.code === "EPERM") {
    return new WorkspaceError(
      "not-accessible",
      `Workspace path cannot be resolved (permission denied): ${candidate} — ${e.message}`,
    );
  }
  return new WorkspaceError(
    "fs-error",
    `Failed to canonicalize workspace path ${candidate}: ${e?.message ?? String(err)}`,
  );
}

// ── Validation ───────────────────────────────────────────────────────────────

/**
 * Verify that a captured workspace identity STILL identifies the originally
 * established directory. Called before creating or recreating a sandbox.
 *
 * Rejects (fail-closed) when the workspace was:
 *   - removed            → "invalidated"
 *   - replaced by another directory at the same pathname (dev/ino differ)
 *                        → "invalidated"
 *   - replaced by a symlink or otherwise made to resolve elsewhere
 *                        → "invalidated"
 *   - turned into a non-directory → "invalidated"
 *
 * A running sandbox is NOT affected by any of this (its Bubblewrap mount
 * refers to the original filesystem object regardless of later host-path
 * changes); this check gates only NEW sandbox creation/recreation.
 */
export async function validateWorkspaceIdentity(identity: WorkspaceIdentity): Promise<void> {
  if (!identity || typeof identity.path !== "string" || !isAbsolute(identity.path)) {
    throw new WorkspaceError(
      "not-absolute",
      `Stored workspace identity is invalid (expected an absolute path): ${JSON.stringify(identity?.path ?? identity)}. ` +
        "The persisted session state may be corrupted.",
    );
  }

  let resolved: string;
  try {
    resolved = await realpath(identity.path);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
      throw new WorkspaceError(
        "invalidated",
        `Workspace directory no longer exists: ${identity.path}. ` +
          "It was removed or renamed after the session started; refusing to substitute another directory.",
      );
    }
    throw new WorkspaceError(
      "fs-error",
      `Workspace path can no longer be resolved: ${identity.path} — ${(err as Error).message}`,
    );
  }

  if (resolved !== identity.path) {
    throw new WorkspaceError(
      "invalidated",
      `Workspace path now resolves elsewhere: ${identity.path} -> ${resolved}. ` +
        "The original directory was replaced (e.g. by a symlink); refusing to silently adopt the new target.",
    );
  }

  let st;
  try {
    st = await stat(resolved);
  } catch {
    throw new WorkspaceError(
      "invalidated",
      `Workspace directory disappeared while being validated: ${identity.path}.`,
    );
  }

  if (!st.isDirectory()) {
    throw new WorkspaceError(
      "invalidated",
      `Workspace path is no longer a directory: ${identity.path}.`,
    );
  }

  if (st.dev !== identity.dev || st.ino !== identity.ino) {
    throw new WorkspaceError(
      "invalidated",
      `Workspace directory was replaced: ${identity.path} now refers to a different filesystem object ` +
        `(dev/ino ${identity.dev}/${identity.ino} -> ${st.dev}/${st.ino}). ` +
        "Refusing to use a replacement directory as the session workspace.",
    );
  }
}

/**
 * Synchronous twin of {@link validateWorkspaceIdentity} with identical
 * checks, error codes, and messages.
 *
 * Why this exists: Bubblewrap argv construction (manager/mount-plan.ts) is
 * synchronous, and it must re-verify the workspace identity before emitting
 * the read/write bind — a removed/replaced directory between the manager's
 * async validation and argv construction must still fail closed rather than
 * mount a substitute. This is the same validation mechanism, just on
 * the sync fs API; the async version above remains the authoritative
 * session-lifecycle gate. Keep the two in lockstep: any change to one
 * applies to the other.
 */
export function validateWorkspaceIdentitySync(identity: WorkspaceIdentity): void {
  if (!identity || typeof identity.path !== "string" || !isAbsolute(identity.path)) {
    throw new WorkspaceError(
      "not-absolute",
      `Stored workspace identity is invalid (expected an absolute path): ${JSON.stringify(identity?.path ?? identity)}. ` +
        "The persisted session state may be corrupted.",
    );
  }

  let resolved: string;
  try {
    resolved = realpathSync(identity.path);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") {
      throw new WorkspaceError(
        "invalidated",
        `Workspace directory no longer exists: ${identity.path}. ` +
          "It was removed or renamed after the session started; refusing to substitute another directory.",
      );
    }
    throw new WorkspaceError(
      "fs-error",
      `Workspace path can no longer be resolved: ${identity.path} — ${(err as Error).message}`,
    );
  }

  if (resolved !== identity.path) {
    throw new WorkspaceError(
      "invalidated",
      `Workspace path now resolves elsewhere: ${identity.path} -> ${resolved}. ` +
        "The original directory was replaced (e.g. by a symlink); refusing to silently adopt the new target.",
    );
  }

  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw new WorkspaceError(
      "invalidated",
      `Workspace directory disappeared while being validated: ${identity.path}.`,
    );
  }

  if (!st.isDirectory()) {
    throw new WorkspaceError(
      "invalidated",
      `Workspace path is no longer a directory: ${identity.path}.`,
    );
  }

  if (st.dev !== identity.dev || st.ino !== identity.ino) {
    throw new WorkspaceError(
      "invalidated",
      `Workspace directory was replaced: ${identity.path} now refers to a different filesystem object ` +
        `(dev/ino ${identity.dev}/${identity.ino} -> ${st.dev}/${st.ino}). ` +
        "Refusing to use a replacement directory as the session workspace.",
    );
  }
}

// ── Equality ─────────────────────────────────────────────────────────────────

/**
 * Workspace-identity equality. `null` means "no workspace established"
 * (transitional state: a manager that never received a session workspace).
 * Two nulls are equal; null vs. identity is not. Equal canonical paths with
 * the same dev/ino are equal — path spelling differences cannot occur
 * because `path` is always canonical.
 */
export function workspaceIdentityEquals(
  a: WorkspaceIdentity | null,
  b: WorkspaceIdentity | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino;
}
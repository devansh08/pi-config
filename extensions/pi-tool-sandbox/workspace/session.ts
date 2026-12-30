/**
 * Session lifecycle for workspace identity.
 *
 * One extension runtime == one Pi session: on `/new`, `/resume`, `/fork`
 * and `/reload`, Pi tears down the old runtime (session_shutdown), reloads
 * and rebinds extensions, then fires session_start on a FRESH runtime.
 * The SandboxManager created in the extension factory therefore already
 * has per-session ownership — no cross-session sandbox sharing is possible
 * by construction, and two sessions in the same directory each get their
 * own independent sandbox.
 *
 * Because the runtime is recreated, in-memory workspace state does not
 * survive session replacement. The identity is persisted as a session
 * custom entry (`pi.appendEntry`, customType WORKSPACE_ENTRY_TYPE) — the
 * existing Pi session-persistence mechanism, keyed implicitly by the
 * session file — and recovered on resume/fork/reload:
 *
 *   - reason "new":    always capture fresh from the session's initial cwd
 *                     (a new session gets a new workspace, even if the
 *                     old session file still carries entries);
 *   - other reasons:   recover the persisted identity if present, and
 *                     VALIDATE it against the filesystem before use — a
 *                     removed or replaced workspace fails clearly and is
 *                     never silently substituted. If no entry exists
 *                     (legacy session), fall back to a fresh capture from
 *                     the session's initial cwd (which for a resumed
 *                     session IS the original directory — Pi restores the
 *                     session header cwd on resume).
 *
 * Workspace state is NEVER stored in the general project configuration
 * (~/.config/pi/tool-sandbox/projects/): it is session-scoped, not
 * project-scoped.
 */

import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import type { SandboxManager } from "../manager/sandbox-manager.ts";
import {
  initializeWorkspace,
  validateWorkspaceIdentity,
  type WorkspaceIdentity,
} from "./identity.ts";

/** Custom-entry type carrying the persisted workspace identity. */
export const WORKSPACE_ENTRY_TYPE = "pi-tool-sandbox-workspace";

/** Persisted shape (v1). `capturedAt` is informational only. */
export interface PersistedWorkspaceData {
  v: 1;
  path: string;
  dev: number;
  ino: number;
  capturedAt?: string;
}

/**
 * Establish the workspace identity for the session this runtime just
 * started, and hand it to the manager. Failures are recorded on the
 * manager (failWorkspaceInitialization) so every sandboxed bash call in
 * this session refuses with the same actionable error — the session itself
 * is not crashed, but sandbox execution is unavailable until the workspace
 * is valid. No directory is ever silently substituted.
 */
export async function establishWorkspaceIdentity(
  pi: ExtensionAPI,
  manager: SandboxManager,
  event: SessionStartEvent,
  ctx: ExtensionContext,
): Promise<void> {
  try {
    let identity: WorkspaceIdentity | null = null;

    // Resume/fork/reload/startup: recover the identity established by the
    // ORIGINAL session, never re-derive it from the current process cwd.
    if (event.reason !== "new") {
      const persisted = findPersistedWorkspaceIdentity(ctx);
      if (persisted) {
        // Validate against the filesystem BEFORE accepting it: the
        // original directory may have been removed or replaced while the
        // session was closed. Fail clearly instead of adopting the
        // replacement.
        await validateWorkspaceIdentity(persisted);
        identity = persisted;
      }
    }

    if (!identity) {
      // Fresh capture (new session, or a legacy session with no persisted
      // identity): the directory this session started in. ctx.cwd is the
      // session's authoritative initial working directory (Pi resolves it
      // to an absolute path when constructing the session).
      identity = await initializeWorkspace(ctx.cwd);
      persistWorkspaceIdentity(pi, identity);
    }

    manager.setWorkspace(identity);
  } catch (err) {
    const message = [
      "[sandbox] Workspace initialization failed — sandboxed bash execution is unavailable for this session.",
      (err as Error).message,
      "Fix the workspace directory (or start the session in a valid project directory) and resume again.",
    ].join("\n");
    manager.failWorkspaceInitialization(message);
    // Surface the failure in the terminal as well: session_start errors
    // are otherwise easy to miss, and the user needs an actionable signal.
    process.stderr.write(message + "\n");
  }
}

/**
 * Recover the persisted workspace identity from the session's entries.
 *
 * Prefers the active branch, then falls back to ALL session entries:
 * tree navigation can move the leaf to a branch that no longer contains
 * the entry appended at session start, but workspace identity is
 * session-level metadata, not branch state.
 *
 * Malformed entries (wrong version, missing fields — e.g. a hand-edited or
 * corrupt session file) are ignored, so the caller falls back to a fresh
 * capture rather than failing on garbage state.
 */
export function findPersistedWorkspaceIdentity(ctx: ExtensionContext): WorkspaceIdentity | null {
  const branch = ctx.sessionManager.getBranch();
  const all = ctx.sessionManager.getEntries();
  // Branch first (most likely to be current); dedupe is unnecessary — the
  // first match wins and both collections contain the same entry objects.
  const candidates = [...branch, ...all];

  for (const entry of candidates) {
    if (entry.type !== "custom" || entry.customType !== WORKSPACE_ENTRY_TYPE) continue;
    const data = entry.data as Partial<PersistedWorkspaceData> | undefined;
    if (
      data &&
      data.v === 1 &&
      typeof data.path === "string" &&
      typeof data.dev === "number" &&
      typeof data.ino === "number"
    ) {
      return { path: data.path, dev: data.dev, ino: data.ino };
    }
  }
  return null;
}

/**
 * Persist the workspace identity into the session as a custom entry.
 *
 * Best effort: an ephemeral session (no session file) cannot be resumed
 * anyway, and Pi defers the first session-file write until a conversation
 * exists — persistence failure here is harmless and must never fail
 * session start. The in-memory identity remains authoritative for the
 * current session either way.
 */
export function persistWorkspaceIdentity(pi: ExtensionAPI, identity: WorkspaceIdentity): void {
  try {
    pi.appendEntry(WORKSPACE_ENTRY_TYPE, {
      v: 1,
      path: identity.path,
      dev: identity.dev,
      ino: identity.ino,
      capturedAt: new Date().toISOString(),
    });
  } catch {
    // Persistence is best-effort — see above.
  }
}
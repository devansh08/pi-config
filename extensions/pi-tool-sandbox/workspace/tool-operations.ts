/**
 * Guarded filesystem operations for Pi's built-in Edit and Write tools.
 *
 * The built-in Edit/Write tool LOGIC (schema, argument preparation, exact-match
 * replacement, filename-spelling fallback, diff/patch generation, BOM and
 * line-ending handling, per-file mutation queues, AbortSignal behaviour,
 * renderers) is Pi's own — it is preserved by constructing the built-in
 * definitions with `createEditToolDefinition()` / `createWriteToolDefinition()`
 * and supplying only these PLUGGABLE OPERATIONS. The operations wrap the exact
 * filesystem calls the built-in defaults make, with one addition: every call is
 * validated against the fixed session workspace first (see
 * workspace/path-validation.ts), fail closed.
 *
 * Each operation re-validates immediately before its filesystem call, so a path
 * that passed an earlier check (e.g. Edit's `access()` probe) is re-checked at
 * the actual read/write — the target may have changed in between.
 *
 * Rejection errors are {@link WorkspacePathError} and never carry `code ===
 * "ENOENT"`, so Edit's fallback logic cannot mistake a policy rejection for a
 * missing file and silently try another spelling.
 */

import { constants } from "node:fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile, mkdir as fsMkdir } from "node:fs/promises";
import type { EditOperations, WriteOperations } from "@earendil-works/pi-coding-agent";
import { validateToolPath, type WorkspaceToolContext } from "./path-validation.ts";

/**
 * Edit operations: identical to Pi's built-in local defaults, with workspace
 * validation in front of each call.
 *
 * `access` is Edit's existence+writability probe. It validates BEFORE probing,
 * and its rejection is a non-ENOENT error, so an outside-workspace path is a
 * hard policy failure rather than "try the next spelling".
 */
export function createGuardedEditOperations(ws: WorkspaceToolContext): EditOperations {
  return {
    async access(absolutePath: string): Promise<void> {
      await validateToolPath(absolutePath, "edit (access)", ws);
      return fsAccess(absolutePath, constants.R_OK | constants.W_OK);
    },
    async readFile(absolutePath: string): Promise<Buffer> {
      await validateToolPath(absolutePath, "edit (read)", ws);
      return fsReadFile(absolutePath);
    },
    async writeFile(absolutePath: string, content: string): Promise<void> {
      await validateToolPath(absolutePath, "edit (write)", ws);
      return fsWriteFile(absolutePath, content, "utf-8");
    },
  };
}

/**
 * Write operations: identical to Pi's built-in local defaults, with workspace
 * validation in front of each call.
 *
 * `mkdir` validates the directory BEFORE the recursive create, so directories
 * are never created outside the workspace. `writeFile` re-validates the file
 * destination independently of the earlier `mkdir` (the parent may have been
 * replaced in between).
 */
export function createGuardedWriteOperations(ws: WorkspaceToolContext): WriteOperations {
  return {
    async mkdir(dir: string): Promise<void> {
      await validateToolPath(dir, "write (mkdir)", ws);
      return fsMkdir(dir, { recursive: true }).then(() => {});
    },
    async writeFile(absolutePath: string, content: string): Promise<void> {
      await validateToolPath(absolutePath, "write (writeFile)", ws);
      return fsWriteFile(absolutePath, content, "utf-8");
    },
  };
}
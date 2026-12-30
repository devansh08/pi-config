/**
 * Pi Tool Sandbox Extension — Entry Point
 *
 * Wraps Pi's built-in Bash tool with a custom BashOperations backend
 * that executes commands inside a persistent Bubblewrap sandbox, and wraps
 * Pi's built-in Edit/Write tools with workspace-guarded filesystem operations
 * (the built-in tool logic is preserved; only the host-side file operations
 * are validated against the fixed session workspace — see
 * workspace/tool-operations.ts). The Read tool is deliberately left unchanged.
 *
 * Session lifecycle:
 *  - session_start  → establish the session's workspace identity (once,
 *                     immutable for the session; recovered from persisted
 *                     session state on resume/fork/reload — see
 *                     workspace/session.ts).
 *  - session_shutdown → dispose the manager and all sandbox instances.
 *
 * One extension runtime == one Pi session (Pi reloads extensions on every
 * session replacement), so each session owns its SandboxManager and its
 * sandbox instances independently — two sessions in the same directory do
 * NOT share sandboxes or workspace state.
 */

import type {
  ExtensionAPI,
  BashOperations,
} from "@earendil-works/pi-coding-agent";
import {
  createBashTool,
  createEditToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { SandboxManager } from "./manager/sandbox-manager.ts";
import { establishWorkspaceIdentity } from "./workspace/session.ts";
import {
  createGuardedEditOperations,
  createGuardedWriteOperations,
} from "./workspace/tool-operations.ts";
import type { WorkspaceToolContext } from "./workspace/path-validation.ts";

// ── Extension factory ───────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  // Only activate in sandbox mode (set by PI_SANDBOX_MODE=sandbox alias)
  if (process.env.PI_SANDBOX_MODE !== "sandbox") return;

  // Resolve the server script path relative to this extension's directory
  const serverScriptPath = new URL("./server/sandbox-server.mjs", import.meta.url).pathname;

  // Create the sandbox manager (per-session; disposed on session_shutdown)
  const manager = new SandboxManager(serverScriptPath);

  // Custom operations that delegate to the sandbox manager
  const operations: BashOperations = {
    exec: (command, cwd, options) => manager.exec(command, cwd, options),
  };

  // ── Workspace identity lifecycle ──────────────────────────────────────
  // The workspace (the directory Pi started this session in) is captured
  // ONCE at session start and stays fixed for the session's lifetime:
  // agent `cd` operations, per-command cwd, and nested tool invocations
  // never move it. On resume/fork/reload the identity established by the
  // original session is recovered from persisted session state and
  // validated against the filesystem.
  pi.on("session_start", async (event, ctx) => {
    await establishWorkspaceIdentity(pi, manager, event, ctx);
  });

  // Register session_shutdown handler for cleanup
  pi.on("session_shutdown", async () => {
    await manager.dispose();
  });

  // ── Host-side Edit/Write tools ────────────────────────────────
  // Pi's built-in Edit and Write operate on the HOST filesystem (not the
  // sandbox), so they are wrapped — not replaced. The built-in definitions are
  // constructed with guarded filesystem operations that validate every path
  // against the fixed session workspace (and the nested-mount destinations the
  // sandbox would shadow). Everything else — schema, argument preparation,
  // exact-match editing, diff/patch, renderers, mutation queues, abort handling
  // — is Pi's own, preserved untouched. The Read tool is deliberately NOT
  // wrapped and stays unchanged.
  //
  // The context reads the SAME session workspace state the sandbox manager
  // holds (never process.cwd(), never a per-call cwd), re-resolved per
  // operation so config/workspace changes mid-session are observed.
  const workspaceTools: WorkspaceToolContext = {
    getWorkspace: () => manager.getWorkspace(),
    getWorkspaceError: () => manager.getWorkspaceError(),
    getProtectedMountTargets: () => manager.getProtectedMountTargets(),
  };

  // Registering under the built-in names ("edit"/"write") REPLACES the built-in
  // definitions (AgentSession builds its registry builtin-first, then overlays
  // extension tools by name). The spread preserves the original definition's
  // metadata, schema, prepareArguments, execute, and renderers; only
  // executionMode is added.
  //
  // executionMode: "sequential" makes Pi's agent loop run an ENTIRE
  // assistant-message tool batch sequentially whenever it contains edit or
  // write (agent-loop: hasSequentialToolCall → executeToolCallsSequential), in
  // the model's original order. Bash-only and Read-only batches keep their
  // normal parallel behaviour. This prevents a Bash command in the same batch
  // from racing a host-side edit/write. It is per-tool, NOT a global change to
  // Pi's tool execution configuration.
  const editDefinition = createEditToolDefinition(process.cwd(), {
    operations: createGuardedEditOperations(workspaceTools),
  });
  pi.registerTool({
    ...editDefinition,
    executionMode: "sequential",
  });

  const writeDefinition = createWriteToolDefinition(process.cwd(), {
    operations: createGuardedWriteOperations(workspaceTools),
  });
  pi.registerTool({
    ...writeDefinition,
    executionMode: "sequential",
  });

  // Create the initial tool definition using Pi's built-in factory.
  // We use process.cwd() as a fallback; the wrapper below binds ctx.cwd per invocation.
  const initialTool = createBashTool(process.cwd(), { operations });

  // Register the wrapped tool — preserving all metadata, renderers, and output behavior
  pi.registerTool({
    name: "bash",
    label: "bash",
    description: initialTool.description ?? "Execute a bash command",
    promptSnippet: (initialTool as Record<string, unknown>).promptSnippet as string | undefined,
    promptGuidelines: (initialTool as Record<string, unknown>).promptGuidelines as string[] | undefined,
    parameters: initialTool.parameters,
    outputSchema: initialTool.outputSchema,
    constrainedSampling: initialTool.constrainedSampling,

    // Wrap the execute method to bind ctx.cwd dynamically
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      // Create a fresh tool instance for this invocation's cwd.
      // Pi's built-in createShellToolDefinition uses `ctx?.cwd || cwd` internally,
      // but creating the tool with ctx.cwd ensures correct behavior even if
      // the internal implementation changes.
      //
      // NOTE: this per-invocation cwd is the COMMAND's working directory only.
      // The sandbox's workspace identity (session_start, above) is fixed for
      // the whole session and is independent of it — cd/relative/absolute
      // working-directory requests never move the workspace boundary.
      const invocationTool = createBashTool(ctx?.cwd ?? process.cwd(), { operations });
      return invocationTool.execute(toolCallId, params, signal, onUpdate);
    },
  });
}

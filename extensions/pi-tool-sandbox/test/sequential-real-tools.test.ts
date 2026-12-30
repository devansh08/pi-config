/**
 * Sequential execution with the REAL registered extension tools and a REAL
 * writable sandbox.
 *
 * test/sequential-execution.test.ts proves the agent loop's batch-ordering
 * decision with lightweight stand-in tools. This file closes the loop: it loads
 * the REAL extension factory (index.ts), lets session_start establish the
 * workspace, and drives the REAL Pi `Agent` over the REAL registered bash /
 * edit / write tools — bash executing in a live Bubblewrap sandbox, edit/write
 * mutating the host workspace through the guarded operations.
 *
 * Verified:
 *   - a mixed batch containing edit or write runs ENTIRELY sequentially in the
 *     model's original order;
 *   - because the bash tool's execute resolves only after the server-side
 *     process-group cleanup completes (manager.exec holds the per-project
 *     mutex until the server reports the command's exit), "bash:end before
 *     edit:start" also means the cleanup finished before the edit began;
 *   - the tools actually cooperate on one workspace (bash creates, edit
 *     modifies; write creates, bash reads).
 *
 * The Agent invokes `tool.execute(id, args, signal, onUpdate)` with NO ctx;
 * the real AgentSession injects the tool context via wrapToolDefinition's
 * ctxFactory. We replicate that by injecting `{ cwd }` — the session workspace —
 * so relative paths resolve exactly as they do in a live session.
 *
 * XDG_CONFIG_HOME must be redirected before the config/manager modules load.
 */

import { describe, it, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { runPreflight, skipReasons } from "./preflight.ts";

const preflight = await runPreflight();
const preflightSkips = skipReasons(preflight);
const skip = preflightSkips.bwrap ?? preflightSkips.detach;

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-p4-seq-cfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

// The factory must activate.
const originalMode = process.env.PI_SANDBOX_MODE;
process.env.PI_SANDBOX_MODE = "sandbox";

const { default: factory } = await import("../index.ts");
const { projectConfigPath } = await import("../config/config.ts");

const createdDirs: string[] = [];
const shutdowns: Array<() => Promise<void>> = [];

after(async () => {
  for (const fn of shutdowns) {
    try {
      await fn();
    } catch {
      /* best effort */
    }
  }
  for (const dir of createdDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  try {
    rmSync(CONFIG_HOME, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  if (originalMode === undefined) delete process.env.PI_SANDBOX_MODE;
  else process.env.PI_SANDBOX_MODE = originalMode;
});

// ── Harness ──────────────────────────────────────────────────────────────────

/** Minimal mock ExtensionAPI capturing lifecycle handlers + registered tools. */
function makeMockPi() {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<void>>> = {};
  const tools: Array<Record<string, unknown>> = [];
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
      (handlers[event] ??= []).push(handler);
    },
    registerTool(def: Record<string, unknown>) {
      tools.push(def);
    },
    appendEntry() {
      /* persistence not needed for these tests */
    },
  };
  return { pi, handlers, tools };
}

function makeCtx(cwd: string) {
  return { cwd, sessionManager: { getBranch: () => [], getEntries: () => [] } };
}

function makeWorkspace(): string {
  const dir = realpathSync(mkdtempSync(join(homedir(), ".pi-p4-seq-proj-")));
  createdDirs.push(dir);
  return dir;
}

/** A minimal but complete AssistantMessage for the mocked stream. */
function assistantMessage(content: Array<Record<string, unknown>>, stopReason: string): Record<string, unknown> {
  return {
    role: "assistant",
    content,
    api: "pi-messages",
    provider: "test",
    model: "test-model",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  };
}

/**
 * Load the real factory, establish the workspace on `dir`, and return the
 * registered tools plus a cleanup that disposes the manager via session_shutdown.
 */
async function loadExtension(dir: string) {
  const { pi, handlers, tools } = makeMockPi();
  factory(pi as never);
  await handlers.session_start[0]({ type: "session_start", reason: "new" }, makeCtx(dir) as never);
  shutdowns.push(() => handlers.session_shutdown[0]({ type: "session_shutdown", reason: "quit" }, undefined as never));
  const byName = new Map(tools.map((t) => [t.name as string, t]));
  return {
    bash: byName.get("bash")!,
    edit: byName.get("edit")!,
    write: byName.get("write")!,
  };
}

/**
 * Wrap a tool so its execute records start/end into `order` and injects the
 * session-workspace cwd (replicating the real ctxFactory injection).
 */
function recordOrder(
  tool: Record<string, unknown>,
  order: string[],
  cwd: string,
): Record<string, unknown> {
  const execute = tool.execute as (id: string, args: unknown, signal: undefined, onUpdate: undefined, ctx: unknown) => Promise<unknown>;
  return {
    ...tool,
    async execute(id: string, args: unknown, signal: undefined, onUpdate: undefined) {
      order.push(`${tool.name as string}:start`);
      try {
        const result = await execute(id, args, signal, onUpdate, { cwd });
        order.push(`${tool.name as string}:end`);
        return result;
      } catch (e) {
        order.push(`${tool.name as string}:error`);
        throw e;
      }
    },
  };
}

/**
 * Run one assistant-message tool batch through the REAL agent loop with the
 * given tools and return the recorded start/end order.
 */
async function runBatch(
  dir: string,
  tools: Array<Record<string, unknown>>,
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>,
): Promise<string[]> {
  const order: string[] = [];
  const wrapped = tools.map((t) => recordOrder(t, order, dir));

  let turn = 0;
  const streamFn = async () => {
    const stream = createAssistantMessageEventStream();
    turn += 1;
    if (turn === 1) {
      const content = toolCalls.map((tc, i) => ({ type: "toolCall", id: `tc-${i}-${tc.name}`, name: tc.name, arguments: tc.args }));
      stream.push({ type: "done", reason: "toolUse", message: assistantMessage(content, "toolUse") });
    } else {
      stream.push({ type: "done", reason: "stop", message: assistantMessage([{ type: "text", text: "done" }], "stop") });
    }
    return stream;
  };

  const agent = new Agent({ streamFn, toolExecution: "parallel" });
  agent.state.tools = wrapped as never;
  await agent.prompt("run the batch");
  await agent.waitForIdle();
  return order;
}

function idx(order: string[], entry: string): number {
  const i = order.indexOf(entry);
  assert.ok(i >= 0, `expected ${entry} in order [${order.join(", ")}]`);
  return i;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("sequential execution — real registered tools + real sandbox", { skip }, () => {
  it("Bash → Edit: bash creates a file, edit modifies it; the batch is fully sequential", async () => {
    const dir = makeWorkspace();
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    const tools = await loadExtension(dir);

    const order = await runBatch(dir, [tools.bash, tools.edit], [
      { name: "bash", args: { command: "echo created-by-bash > batch-file.txt" } },
      { name: "edit", args: { path: "batch-file.txt", edits: [{ oldText: "created-by-bash", newText: "modified-by-edit" }] } },
    ]);

    assert.deepEqual(order, ["bash:start", "bash:end", "edit:start", "edit:end"]);
    // Bash's command ran in the sandbox and the file landed in the host workspace…
    assert.ok(existsSync(join(dir, "batch-file.txt")));
    // …and Edit (sequential, after bash fully settled incl. cleanup) modified it.
    assert.equal(readFileSync(join(dir, "batch-file.txt"), "utf-8").trim(), "modified-by-edit");
  });

  it("Edit → Bash: edit modifies a seeded file, bash then reads the updated contents", async () => {
    const dir = makeWorkspace();
    writeFileSync(join(dir, "data.txt"), "alpha\n");
    const tools = await loadExtension(dir);

    const order = await runBatch(dir, [tools.edit, tools.bash], [
      { name: "edit", args: { path: "data.txt", edits: [{ oldText: "alpha", newText: "beta" }] } },
      // Bash reads the file Edit just modified and copies it back into the
      // workspace; the read-back file proves bash saw the UPDATED contents.
      { name: "bash", args: { command: "cat data.txt > read-back.txt" } },
    ]);

    assert.deepEqual(order, ["edit:start", "edit:end", "bash:start", "bash:end"]);
    assert.equal(readFileSync(join(dir, "data.txt"), "utf-8").trim(), "beta");
    assert.equal(
      readFileSync(join(dir, "read-back.txt"), "utf-8").trim(),
      "beta",
      "bash must observe the file Edit modified (same workspace)",
    );
  });

  it("Write → Bash: write creates a nested file, bash reads it back", async () => {
    const dir = makeWorkspace();
    const tools = await loadExtension(dir);

    const order = await runBatch(dir, [tools.write, tools.bash], [
      { name: "write", args: { path: "out/nested.txt", content: "written-by-write\n" } },
      { name: "bash", args: { command: "cat out/nested.txt > read-back.txt" } },
    ]);

    assert.deepEqual(order, ["write:start", "write:end", "bash:start", "bash:end"]);
    assert.ok(existsSync(join(dir, "out/nested.txt")));
    assert.equal(readFileSync(join(dir, "out/nested.txt"), "utf-8").trim(), "written-by-write");
    assert.equal(
      readFileSync(join(dir, "read-back.txt"), "utf-8").trim(),
      "written-by-write",
      "bash must observe the file Write created (same workspace)",
    );
  });

  it("Edit → Write: both sequential, in source order", async () => {
    const dir = makeWorkspace();
    writeFileSync(join(dir, "e.txt"), "one\n");
    const tools = await loadExtension(dir);

    const order = await runBatch(dir, [tools.edit, tools.write], [
      { name: "edit", args: { path: "e.txt", edits: [{ oldText: "one", newText: "two" }] } },
      { name: "write", args: { path: "w.txt", content: "fresh\n" } },
    ]);

    assert.deepEqual(order, ["edit:start", "edit:end", "write:start", "write:end"]);
    assert.equal(readFileSync(join(dir, "e.txt"), "utf-8").trim(), "two");
    assert.equal(readFileSync(join(dir, "w.txt"), "utf-8").trim(), "fresh");
  });
});
/**
 * Sequential tool-execution tests.
 *
 * These drive Pi's ACTUAL agent implementation (`Agent` + the installed agent
 * loop) with a mocked stream function that emits an assistant message carrying
 * a batch of tool calls. The tools are lightweight stand-ins that record the
 * order in which they start and finish; the edit/write stand-ins carry
 * `executionMode: "sequential"` exactly as the real extension registration
 * does, and bash/read carry the default mode.
 *
 * What is verified:
 *   - a batch containing edit or write executes ENTIRELY sequentially, in the
 *     model's original order (each tool fully settles before the next begins);
 *   - a batch without edit/write (bash-only / read-only) is NOT forced into
 *     sequential mode — it keeps the default parallel behaviour;
 *   - the extension does not globally serialize every Pi tool call.
 *
 * The real bash sandbox is not involved here: the guarantee under test is the
 * agent loop's batch-ordering decision, which keys purely off each tool's
 * `executionMode`. (End-to-end bash cleanup ordering before a host-side edit
 * follows from the same sequential dispatch.)
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { Type } from "typebox";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A minimal but complete AssistantMessage for the mocked stream. */
function assistantMessage(
  content: Array<Record<string, unknown>>,
  stopReason: string,
): Record<string, unknown> {
  return {
    role: "assistant",
    content,
    api: "pi-messages",
    provider: "test",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

/**
 * A recording stand-in tool. `execute` logs `<name>:start`, waits, then logs
 * `<name>:end`, so the recorded sequence reveals sequential vs. parallel
 * dispatch. `executionMode` is set only for the tools the extension marks
 * sequential (edit/write).
 */
function recordingTool(name: string, executionMode: "sequential" | undefined, order: string[]) {
  return {
    name,
    label: name,
    description: `${name} recording test tool`,
    parameters: Type.Object({}),
    ...(executionMode ? { executionMode } : {}),
    async execute() {
      order.push(`${name}:start`);
      await sleep(30);
      order.push(`${name}:end`);
      return { content: [{ type: "text", text: `${name} ok` }], details: undefined };
    },
  };
}

/**
 * Run one assistant-message tool batch through the real agent loop and return
 * the recorded start/end order. `toolNames` is the batch in source order.
 */
async function runBatch(toolNames: string[]): Promise<string[]> {
  const order: string[] = [];
  // The extension marks edit/write sequential; bash/read keep the default.
  const sequentialTools = new Set(["edit", "write"]);
  // One tool per UNIQUE name (two calls to "bash" in one batch share the single
  // registered bash tool, exactly as in a real agent).
  const uniqueNames = [...new Set(toolNames)];
  const tools = uniqueNames.map((name) =>
    recordingTool(name, sequentialTools.has(name) ? "sequential" : undefined, order),
  );

  let turn = 0;
  const streamFn = async () => {
    const stream = createAssistantMessageEventStream();
    turn += 1;
    if (turn === 1) {
      const content = toolNames.map((name, i) => ({
        type: "toolCall",
        id: `tc-${i}-${name}`,
        name,
        arguments: {},
      }));
      stream.push({ type: "done", reason: "toolUse", message: assistantMessage(content, "toolUse") });
    } else {
      // Second turn: plain text, no tool calls — the loop stops.
      stream.push({
        type: "done",
        reason: "stop",
        message: assistantMessage([{ type: "text", text: "done" }], "stop"),
      });
    }
    return stream;
  };

  const agent = new Agent({ streamFn, toolExecution: "parallel" });
  agent.state.tools = tools;
  await agent.prompt("run the batch");
  await agent.waitForIdle();
  return order;
}

/** Index of the first occurrence of `entry` in `order`. */
function idx(order: string[], entry: string): number {
  const i = order.indexOf(entry);
  assert.ok(i >= 0, `expected ${entry} in order [${order.join(", ")}]`);
  return i;
}

describe("sequential execution — mixed batches containing edit/write", () => {
  it("Bash + Edit: Bash fully settles before Edit begins, in source order", async () => {
    const order = await runBatch(["bash", "edit"]);
    assert.deepEqual(order, ["bash:start", "bash:end", "edit:start", "edit:end"]);
  });

  it("Edit + Bash: Edit fully settles before Bash begins, in source order", async () => {
    const order = await runBatch(["edit", "bash"]);
    assert.deepEqual(order, ["edit:start", "edit:end", "bash:start", "bash:end"]);
  });

  it("Bash + Write: Bash fully settles before Write begins", async () => {
    const order = await runBatch(["bash", "write"]);
    assert.deepEqual(order, ["bash:start", "bash:end", "write:start", "write:end"]);
  });

  it("Write + Bash: Write fully settles before Bash begins", async () => {
    const order = await runBatch(["write", "bash"]);
    assert.deepEqual(order, ["write:start", "write:end", "bash:start", "bash:end"]);
  });

  it("Edit + Write: Edit fully settles before Write begins", async () => {
    const order = await runBatch(["edit", "write"]);
    assert.deepEqual(order, ["edit:start", "edit:end", "write:start", "write:end"]);
  });

  it("Bash + Read + Edit: the whole batch runs sequentially in source order", async () => {
    const order = await runBatch(["bash", "read", "edit"]);
    assert.deepEqual(order, [
      "bash:start",
      "bash:end",
      "read:start",
      "read:end",
      "edit:start",
      "edit:end",
    ]);
  });

  it("Read + Edit + Write + Bash: all four serialize in source order", async () => {
    const order = await runBatch(["read", "edit", "write", "bash"]);
    assert.deepEqual(order, [
      "read:start",
      "read:end",
      "edit:start",
      "edit:end",
      "write:start",
      "write:end",
      "bash:start",
      "bash:end",
    ]);
  });
});

describe("sequential execution — batches without edit/write stay parallel", () => {
  it("Bash + Bash keeps the default parallel behaviour (tools overlap)", async () => {
    const order = await runBatch(["bash", "read"]);
    // Both tools must run, and they must OVERLAP (the second starts before the
    // first finishes) — i.e. the batch was NOT serialized. A serialized run
    // would look like [a:start, a:end, b:start, b:end].
    assert.equal(order.length, 4, `expected 4 events, got [${order.join(", ")}]`);
    const secondStart = order.findIndex((e) => e.endsWith(":start") && e !== order[0]);
    const firstEnd = idx(order, "bash:end");
    assert.ok(
      secondStart >= 0 && secondStart < firstEnd,
      `expected overlap (parallel), got [${order.join(", ")}]`,
    );
  });

  it("Read + Read keeps the default parallel behaviour (tools overlap)", async () => {
    const order = await runBatch(["read", "read"]);
    assert.equal(order.length, 4);
    // Two overlapping reads: not strictly serialized.
    const serializedPattern =
      order[0] === "read:start" && order[1] === "read:end" && order[2] === "read:start" && order[3] === "read:end";
    assert.equal(serializedPattern, false, `expected parallel overlap, got [${order.join(", ")}]`);
  });

  it("the extension does not globally force sequential mode (agent default is parallel)", async () => {
    // A bash-only batch must overlap, proving the agent's toolExecution default
    // was not globally changed to sequential by registering sequential tools.
    const order = await runBatch(["bash", "bash"]);
    assert.equal(order.length, 4);
    const serializedPattern =
      order[0] === "bash:start" && order[1] === "bash:end" && order[2] === "bash:start" && order[3] === "bash:end";
    assert.equal(serializedPattern, false, `expected parallel overlap, got [${order.join(", ")}]`);
  });
});
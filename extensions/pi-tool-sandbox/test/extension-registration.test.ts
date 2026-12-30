/**
 * End-to-end extension registration tests.
 *
 * These load the REAL extension factory (index.ts) through a mock ExtensionAPI
 * and verify the registration contract:
 *
 *   - the built-in Edit and Write tools are REPLACED (registered under their
 *     original names) while Bash is replaced too — all three coexist without
 *     duplicate registration;
 *   - the original schemas, renderers, and argument-normalization are preserved
 *     (the built-in definitions are spread, not reimplemented);
 *   - Edit/Write carry `executionMode: "sequential"`, Bash does not;
 *   - the Read tool is NOT registered by the extension (it stays built-in and
 *     unchanged);
 *   - the workspace identity flows from the existing session lifecycle
 *     (session_start) into the guarded operations;
 *   - Edit/Write fail closed when workspace initialization failed;
 *   - the factory is a no-op when PI_SANDBOX_MODE is not set.
 *
 * Batch sequential execution through the real agent loop is covered by
 * test/sequential-execution.test.ts.
 */

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";

// ── Mock ExtensionAPI ────────────────────────────────────────────────────────

function makeMockPi() {
  const handlers: Record<string, Array<(event: unknown, ctx: unknown) => Promise<void>>> = {};
  const tools: Array<Record<string, unknown>> = [];
  const appended: Array<{ customType: string; data: unknown }> = [];
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) {
      (handlers[event] ??= []).push(handler);
    },
    registerTool(def: Record<string, unknown>) {
      tools.push(def);
    },
    appendEntry(customType: string, data: unknown) {
      appended.push({ customType, data });
    },
  };
  return { pi, handlers, tools, appended };
}

/** Minimal session context for session_start (fresh capture path). */
function makeCtx(cwd: string) {
  return {
    cwd,
    sessionManager: {
      getBranch: () => [],
      getEntries: () => [],
    },
  };
}

const createdDirs: string[] = [];
function makeDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-extreg-")));
  createdDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of createdDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe("extension registration — end-to-end (real factory, mock ExtensionAPI)", () => {
  const originalMode = process.env.PI_SANDBOX_MODE;

  before(() => {
    process.env.PI_SANDBOX_MODE = "sandbox";
  });

  after(() => {
    if (originalMode === undefined) delete process.env.PI_SANDBOX_MODE;
    else process.env.PI_SANDBOX_MODE = originalMode;
  });

  it("is a no-op (registers nothing) when PI_SANDBOX_MODE is not set", async () => {
    delete process.env.PI_SANDBOX_MODE;
    try {
      const { default: factory } = await import("../index.ts");
      const { pi, handlers, tools } = makeMockPi();
      const result = factory(pi as never);
      assert.equal(result, undefined);
      assert.equal(tools.length, 0);
      assert.equal(Object.keys(handlers).length, 0);
    } finally {
      process.env.PI_SANDBOX_MODE = "sandbox";
    }
  });

  it("replaces bash, edit, and write; leaves read built-in (unchanged)", async () => {
    const { default: factory } = await import("../index.ts");
    const { pi, tools, handlers } = makeMockPi();
    factory(pi as never);

    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["bash", "edit", "write"], "exactly bash/edit/write registered");
    // No duplicate registrations.
    assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
    // Read is deliberately NOT registered by the extension.
    assert.ok(!names.includes("read"), "read must remain the unchanged built-in");
    // Lifecycle handlers are wired.
    assert.equal(handlers.session_start?.length, 1);
    assert.equal(handlers.session_shutdown?.length, 1);
  });

  it("preserves the built-in edit schema, renderers, and argument normalization", async () => {
    const { default: factory } = await import("../index.ts");
    const { pi, tools } = makeMockPi();
    factory(pi as never);
    const edit = tools.find((t) => t.name === "edit")!;

    // Reference: a fresh built-in edit definition.
    const reference = createEditToolDefinition(process.cwd());

    // Schema preserved (the built-in editSchema, not a reimplementation).
    assert.deepEqual(edit.parameters, reference.parameters, "edit schema must match the built-in");
    // Metadata preserved.
    assert.equal(edit.label, reference.label);
    assert.equal(edit.description, reference.description);
    // Renderers preserved (built-in edit renderers are spread in).
    assert.equal(typeof edit.renderCall, "function", "edit renderCall preserved");
    assert.equal(typeof edit.renderResult, "function", "edit renderResult preserved");
    // Argument-normalization preserved (prepareEditArguments).
    assert.equal(typeof edit.prepareArguments, "function");
    const normalized = (edit.prepareArguments as (a: unknown) => unknown)({
      path: "f.txt",
      oldText: "a",
      newText: "b",
    });
    assert.ok(Array.isArray((normalized as { edits: unknown }).edits), "legacy args normalized to edits[]");
  });

  it("preserves the built-in write schema and renderers", async () => {
    const { default: factory } = await import("../index.ts");
    const { pi, tools } = makeMockPi();
    factory(pi as never);
    const write = tools.find((t) => t.name === "write")!;

    const reference = createWriteToolDefinition(process.cwd());
    assert.deepEqual(write.parameters, reference.parameters, "write schema must match the built-in");
    assert.equal(write.label, reference.label);
    assert.equal(write.description, reference.description);
    assert.equal(typeof write.renderCall, "function", "write renderCall preserved");
    assert.equal(typeof write.renderResult, "function", "write renderResult preserved");
  });

  it("marks edit/write sequential and bash default", async () => {
    const { default: factory } = await import("../index.ts");
    const { pi, tools } = makeMockPi();
    factory(pi as never);
    const byName = new Map(tools.map((t) => [t.name as string, t]));
    assert.equal(byName.get("edit")!.executionMode, "sequential");
    assert.equal(byName.get("write")!.executionMode, "sequential");
    assert.notEqual(byName.get("bash")!.executionMode, "sequential");
  });

  it("establishes the workspace from session_start and allows editing workspace files", async () => {
    const dir = makeDir();
    const f = join(dir, "note.txt");
    writeFileSync(f, "hello world\n");

    const { default: factory } = await import("../index.ts");
    const { pi, handlers, tools } = makeMockPi();
    factory(pi as never);

    // session_start (fresh capture) establishes the workspace from ctx.cwd.
    await handlers.session_start[0](
      { type: "session_start", reason: "new" },
      makeCtx(dir) as never,
    );

    const edit = tools.find((t) => t.name === "edit")!;
    const result = await (
      edit.execute as (
        id: string,
        params: unknown,
        signal: undefined,
        onUpdate: undefined,
        ctx: unknown,
      ) => Promise<{ content: Array<{ type: string; text: string }> }>
    )(
      "call-1",
      { path: "note.txt", edits: [{ oldText: "hello", newText: "goodbye" }] },
      undefined,
      undefined,
      { cwd: dir },
    );
    assert.equal(readFileSync(f, "utf-8"), "goodbye world\n");
    assert.ok(result.content[0].text.includes("note.txt"));

    // Cleanup: dispose the manager via session_shutdown.
    await handlers.session_shutdown[0]({ type: "session_shutdown", reason: "quit" }, undefined as never);
  });

  it("fails closed on Edit/Write when workspace initialization failed", async () => {
    const { default: factory } = await import("../index.ts");
    const { pi, handlers, tools } = makeMockPi();
    factory(pi as never);

    // A non-existent cwd makes workspace initialization fail (recorded on the
    // manager); every guarded Edit/Write operation must then refuse.
    const missing = join(tmpdir(), "pi-extreg-does-not-exist-" + Date.now());
    await handlers.session_start[0](
      { type: "session_start", reason: "new" },
      makeCtx(missing) as never,
    );

    const edit = tools.find((t) => t.name === "edit")!;
    const write = tools.find((t) => t.name === "write")!;
    const f = join(tmpdir(), "pi-extreg-target-" + Date.now());

    await assert.rejects(() =>
      (
        edit.execute as (id: string, params: unknown, s: undefined, u: undefined, ctx: unknown) => Promise<unknown>
      )("call-2", { path: f, edits: [{ oldText: "a", newText: "b" }] }, undefined, undefined, { cwd: tmpdir() }),
    );
    await assert.rejects(() =>
      (
        write.execute as (id: string, params: unknown, s: undefined, u: undefined, ctx: unknown) => Promise<unknown>
      )("call-3", { path: f, content: "x\n" }, undefined, undefined, { cwd: tmpdir() }),
    );
    // Neither operation may have created or touched the target.
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(f), false);

    await handlers.session_shutdown[0]({ type: "session_shutdown", reason: "quit" }, undefined as never);
  });
});
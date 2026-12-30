/**
 * Integration tests for the workspace-guarded built-in Edit and Write tools.
 *
 * These use Pi's ACTUAL built-in tool implementations
 * (createEditToolDefinition / createWriteToolDefinition) with the guarded
 * filesystem operations from workspace/tool-operations.ts. The built-in logic
 * — schema, argument preparation, exact-match replacement, filename-spelling
 * fallback, diff/patch generation, per-file mutation queues, abort handling —
 * is exercised for real; only the file operations are wrapped.
 *
 * A stub WorkspaceToolContext supplies the fixed workspace identity and the
 * nested-mount destinations (as the manager would), keeping these tests focused
 * on the tool + operation integration. End-to-end registration through the real
 * extension factory is covered separately.
 */

import { describe, it, before, after, beforeEach } from "node:test";
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  createGuardedEditOperations,
  createGuardedWriteOperations,
} from "../workspace/tool-operations.ts";
import type { WorkspaceToolContext } from "../workspace/path-validation.ts";
import type { WorkspaceIdentity } from "../workspace/identity.ts";

// ── Helpers ──────────────────────────────────────────────────────────────────

const created: string[] = [];

function makeWorkspace(): { dir: string; identity: WorkspaceIdentity } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-ew-ws-")));
  created.push(dir);
  const st = statSync(dir);
  return { dir, identity: { path: dir, dev: st.dev, ino: st.ino } };
}

function makeContext(identity: WorkspaceIdentity | null, mounts: string[] = []): WorkspaceToolContext {
  return {
    getWorkspace: () => identity,
    getWorkspaceError: () => null,
    getProtectedMountTargets: async () => mounts,
  };
}

/** Minimal tool-call context carrying the cwd (the only field execute reads). */
function toolCtx(cwd: string): { cwd: string } {
  return { cwd };
}

after(() => {
  for (const dir of created) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

// ── Edit ─────────────────────────────────────────────────────────────────────

describe("edit — workspace-guarded built-in tool", () => {
  let ws: { dir: string; identity: WorkspaceIdentity };
  let ctx: WorkspaceToolContext;

  beforeEach(() => {
    ws = makeWorkspace();
    ctx = makeContext(ws.identity);
  });

  function editTool() {
    return createEditToolDefinition(ws.dir, { operations: createGuardedEditOperations(ctx) });
  }

  it("edits a file inside the workspace and preserves diff/patch details", async () => {
    const f = join(ws.dir, "main.go");
    writeFileSync(f, "package main\n\nfunc main() {\n\tprintln(\"old\")\n}\n");
    const def = editTool();
    const result = await def.execute(
      "call-1",
      {
        path: "main.go",
        edits: [{ oldText: 'println("old")', newText: 'println("new")' }],
      },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    assert.equal(readFileSync(f, "utf-8").includes('println("new")'), true);
    assert.ok(result.details, "details present");
    assert.equal(typeof (result.details as { diff: string }).diff, "string");
    assert.equal(typeof (result.details as { patch: string }).patch, "string");
    assert.ok((result.details as { diff: string }).diff.length > 0);
  });

  it("applies multiple disjoint edits in one call", async () => {
    const f = join(ws.dir, "multi.txt");
    writeFileSync(f, "alpha\nbeta\ngamma\n");
    const def = editTool();
    await def.execute(
      "call-2",
      {
        path: "multi.txt",
        edits: [
          { oldText: "alpha", newText: "ALPHA" },
          { oldText: "gamma", newText: "GAMMA" },
        ],
      },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    const content = readFileSync(f, "utf-8");
    assert.equal(content, "ALPHA\nbeta\nGAMMA\n");
  });

  it("accepts a relative path that resolves inside the workspace", async () => {
    mkdirSync(join(ws.dir, "src"));
    const f = join(ws.dir, "src", "x.txt");
    writeFileSync(f, "hello\n");
    const def = editTool();
    await def.execute(
      "call-3",
      { path: "src/x.txt", edits: [{ oldText: "hello", newText: "goodbye" }] },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    assert.equal(readFileSync(f, "utf-8"), "goodbye\n");
  });

  it("accepts an absolute path inside the workspace", async () => {
    const f = join(ws.dir, "abs.txt");
    writeFileSync(f, "v1\n");
    const def = editTool();
    await def.execute(
      "call-4",
      { path: f, edits: [{ oldText: "v1", newText: "v2" }] },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    assert.equal(readFileSync(f, "utf-8"), "v2\n");
  });

  it("rejects editing a file outside the workspace and leaves it untouched", async () => {
    const outside = join(tmpdir(), "pi-ew-outside-" + Date.now());
    writeFileSync(outside, "original\n");
    created.push(outside);
    const def = editTool();
    await assert.rejects(
      () =>
        def.execute(
          "call-5",
          { path: outside, edits: [{ oldText: "original", newText: "tampered" }] },
          undefined,
          undefined,
          toolCtx(ws.dir),
        ),
      (err: Error) => {
        assert.ok(/outside-workspace|outside the/i.test(err.message), `unexpected message: ${err.message}`);
        return true;
      },
    );
    assert.equal(readFileSync(outside, "utf-8"), "original\n", "external file must be untouched");
  });

  it("rejects a '..' traversal that escapes the workspace", async () => {
    mkdirSync(join(ws.dir, "sub"));
    const def = editTool();
    // sub/../../<tmpdir>/pi-ew-escape-target.txt escapes the workspace.
    const outside = join(tmpdir(), "pi-ew-escape-target-" + Date.now());
    writeFileSync(outside, "secret\n");
    created.push(outside);
    const traversing = join(ws.dir, "sub", "..", "..", relativeToTmp(outside));
    await assert.rejects(() =>
      def.execute(
        "call-6",
        { path: traversing, edits: [{ oldText: "secret", newText: "x" }] },
        undefined,
        undefined,
        toolCtx(ws.dir),
      ),
    );
    assert.equal(readFileSync(outside, "utf-8"), "secret\n");
  });

  it("rejects editing through a symlink that escapes the workspace", async () => {
    const outside = join(tmpdir(), "pi-ew-sym-outside-" + Date.now());
    writeFileSync(outside, "data\n");
    created.push(outside);
    const link = join(ws.dir, "escape-link.txt");
    symlinkSync(outside, link);
    const def = editTool();
    await assert.rejects(() =>
      def.execute(
        "call-7",
        { path: link, edits: [{ oldText: "data", newText: "x" }] },
        undefined,
        undefined,
        toolCtx(ws.dir),
      ),
    );
    assert.equal(readFileSync(outside, "utf-8"), "data\n");
  });

  it("edits through an internal symlink", async () => {
    mkdirSync(join(ws.dir, "real"));
    const target = join(ws.dir, "real", "f.txt");
    writeFileSync(target, "orig\n");
    const link = join(ws.dir, "link.txt");
    symlinkSync(target, link);
    const def = editTool();
    await def.execute(
      "call-8",
      { path: "link.txt", edits: [{ oldText: "orig", newText: "edited" }] },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    assert.equal(readFileSync(target, "utf-8"), "edited\n");
  });

  it("rejects editing beneath a nested read-only mount destination", async () => {
    const mountDest = join(ws.dir, "external");
    mkdirSync(mountDest);
    const f = join(mountDest, "file.txt");
    writeFileSync(f, "content\n");
    const mountCtx = makeContext(ws.identity, [mountDest]);
    const def = createEditToolDefinition(ws.dir, { operations: createGuardedEditOperations(mountCtx) });
    await assert.rejects(() =>
      def.execute(
        "call-9",
        { path: "external/file.txt", edits: [{ oldText: "content", newText: "x" }] },
        undefined,
        undefined,
        toolCtx(ws.dir),
      ),
    );
    assert.equal(readFileSync(f, "utf-8"), "content\n");
  });

  it("rejects editing beneath a nested tmpfs mount destination", async () => {
    const mountDest = join(ws.dir, "tmpmount");
    mkdirSync(mountDest);
    writeFileSync(join(mountDest, "data.txt"), "d\n");
    const mountCtx = makeContext(ws.identity, [mountDest]);
    const def = createEditToolDefinition(ws.dir, { operations: createGuardedEditOperations(mountCtx) });
    await assert.rejects(() =>
      def.execute(
        "call-10",
        { path: "tmpmount/data.txt", edits: [{ oldText: "d", newText: "x" }] },
        undefined,
        undefined,
        toolCtx(ws.dir),
      ),
    );
  });

  it("keeps the filename-spelling fallback working", async () => {
    // A macOS-style name uses U+202F before AM/PM; a model typing a plain space
    // must still find it via the built-in variant spelling.
    const name = "shot 10\u202FAM.txt";
    const f = join(ws.dir, name);
    writeFileSync(f, "time: 10 AM\n");
    const def = editTool();
    await def.execute(
      "call-11",
      { path: "shot 10 AM.txt", edits: [{ oldText: "10 AM", newText: "10 AM (edited)" }] },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    assert.equal(readFileSync(f, "utf-8"), "time: 10 AM (edited)\n");
  });

  it("honours an already-aborted signal", async () => {
    const f = join(ws.dir, "abort.txt");
    writeFileSync(f, "x\n");
    const ac = new AbortController();
    ac.abort();
    const def = editTool();
    await assert.rejects(
      () =>
        def.execute(
          "call-12",
          { path: "abort.txt", edits: [{ oldText: "x", newText: "y" }] },
          ac.signal,
          undefined,
          toolCtx(ws.dir),
        ),
      (err: Error) => /aborted/i.test(err.message),
    );
    assert.equal(readFileSync(f, "utf-8"), "x\n", "aborted edit must not modify the file");
  });

  it("serializes an edit and a subsequent write to the same file (mutation queue)", async () => {
    const f = join(ws.dir, "queued.txt");
    writeFileSync(f, "a\n");
    const editDef = editTool();
    const writeCtx = makeContext(ws.identity);
    const writeDef = createWriteToolDefinition(ws.dir, { operations: createGuardedWriteOperations(writeCtx) });
    // Edit then write to the same path: both must complete in order without the
    // mutation queue deadlocking or losing an update.
    await editDef.execute(
      "call-13a",
      { path: "queued.txt", edits: [{ oldText: "a", newText: "b" }] },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    await writeDef.execute(
      "call-13b",
      { path: "queued.txt", content: "final\n" },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    assert.equal(readFileSync(f, "utf-8"), "final\n");
  });
});

// ── Write ────────────────────────────────────────────────────────────────────

describe("write — workspace-guarded built-in tool", () => {
  let ws: { dir: string; identity: WorkspaceIdentity };
  let ctx: WorkspaceToolContext;

  beforeEach(() => {
    ws = makeWorkspace();
    ctx = makeContext(ws.identity);
  });

  function writeTool(context: WorkspaceToolContext = ctx) {
    return createWriteToolDefinition(ws.dir, { operations: createGuardedWriteOperations(context) });
  }

  it("creates a new file inside the workspace", async () => {
    const def = writeTool();
    const result = await def.execute(
      "call-20",
      { path: "new.txt", content: "hello\n" },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    assert.equal(readFileSync(join(ws.dir, "new.txt"), "utf-8"), "hello\n");
    assert.equal(result.content[0].type, "text");
    assert.ok((result.content[0].text as string).includes("new.txt"));
  });

  it("overwrites an existing file", async () => {
    const f = join(ws.dir, "exist.txt");
    writeFileSync(f, "old\n");
    const def = writeTool();
    await def.execute("call-21", { path: "exist.txt", content: "new\n" }, undefined, undefined, toolCtx(ws.dir));
    assert.equal(readFileSync(f, "utf-8"), "new\n");
  });

  it("creates nested parent directories automatically", async () => {
    const def = writeTool();
    await def.execute(
      "call-22",
      { path: "a/b/c/deep.txt", content: "deep\n" },
      undefined,
      undefined,
      toolCtx(ws.dir),
    );
    assert.equal(readFileSync(join(ws.dir, "a", "b", "c", "deep.txt"), "utf-8"), "deep\n");
  });

  it("accepts a relative path resolving inside the workspace", async () => {
    mkdirSync(join(ws.dir, "sub"));
    const def = writeTool();
    await def.execute("call-23", { path: "sub/rel.txt", content: "r\n" }, undefined, undefined, toolCtx(ws.dir));
    assert.equal(readFileSync(join(ws.dir, "sub", "rel.txt"), "utf-8"), "r\n");
  });

  it("accepts an absolute path inside the workspace", async () => {
    const def = writeTool();
    const f = join(ws.dir, "abs-write.txt");
    await def.execute("call-24", { path: f, content: "abs\n" }, undefined, undefined, toolCtx(ws.dir));
    assert.equal(readFileSync(f, "utf-8"), "abs\n");
  });

  it("rejects writing outside the workspace and creates nothing outside", async () => {
    const outsideDir = join(tmpdir(), "pi-ew-w-outside-" + Date.now());
    const def = writeTool();
    await assert.rejects(() =>
      def.execute(
        "call-25",
        { path: join(outsideDir, "file.txt"), content: "x\n" },
        undefined,
        undefined,
        toolCtx(ws.dir),
      ),
    );
    assert.equal(existsSync(outsideDir), false, "no outside directory may be created");
  });

  it("rejects a '..' traversal that escapes the workspace", async () => {
    mkdirSync(join(ws.dir, "sub"));
    const def = writeTool();
    const traversing = join(ws.dir, "sub", "..", "..", "pi-ew-traversal-target.txt");
    await assert.rejects(() =>
      def.execute("call-26", { path: traversing, content: "x\n" }, undefined, undefined, toolCtx(ws.dir)),
    );
    assert.equal(existsSync(join(tmpdir(), "pi-ew-traversal-target.txt")), false);
  });

  it("rejects writing through a symlink that escapes the workspace", async () => {
    const outside = join(tmpdir(), "pi-ew-w-sym-" + Date.now());
    mkdirSync(outside);
    created.push(outside);
    const link = join(ws.dir, "sym-link.txt");
    symlinkSync(join(outside, "target.txt"), link);
    const def = writeTool();
    await assert.rejects(() =>
      def.execute("call-27", { path: "sym-link.txt", content: "x\n" }, undefined, undefined, toolCtx(ws.dir)),
    );
    assert.equal(existsSync(join(outside, "target.txt")), false);
  });

  it("rejects writing to a dangling symlink", async () => {
    const link = join(ws.dir, "dangling.txt");
    symlinkSync(join(ws.dir, "nonexistent-target"), link);
    const def = writeTool();
    await assert.rejects(() =>
      def.execute("call-28", { path: "dangling.txt", content: "x\n" }, undefined, undefined, toolCtx(ws.dir)),
    );
  });

  it("rejects writing beneath a nested read-only mount destination", async () => {
    const mountDest = join(ws.dir, "external");
    mkdirSync(mountDest);
    const mountCtx = makeContext(ws.identity, [mountDest]);
    const def = writeTool(mountCtx);
    await assert.rejects(() =>
      def.execute("call-29", { path: "external/new.txt", content: "x\n" }, undefined, undefined, toolCtx(ws.dir)),
    );
    assert.equal(existsSync(join(mountDest, "new.txt")), false);
  });

  it("rejects writing beneath a nested tmpfs mount destination", async () => {
    const mountDest = join(ws.dir, "tmpmount");
    mkdirSync(mountDest);
    const mountCtx = makeContext(ws.identity, [mountDest]);
    const def = writeTool(mountCtx);
    await assert.rejects(() =>
      def.execute("call-30", { path: "tmpmount/new.txt", content: "x\n" }, undefined, undefined, toolCtx(ws.dir)),
    );
    assert.equal(existsSync(join(mountDest, "new.txt")), false);
  });

  it("honours an already-aborted signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const def = writeTool();
    await assert.rejects(
      () =>
        def.execute("call-31", { path: "abort.txt", content: "x\n" }, ac.signal, undefined, toolCtx(ws.dir)),
      (err: Error) => /aborted/i.test(err.message),
    );
    assert.equal(existsSync(join(ws.dir, "abort.txt")), false);
  });

  it("fails closed when no workspace is established", async () => {
    const noWsCtx = makeContext(null);
    const def = writeTool(noWsCtx);
    await assert.rejects(() =>
      def.execute("call-32", { path: "f.txt", content: "x\n" }, undefined, undefined, toolCtx(ws.dir)),
    );
    assert.equal(existsSync(join(ws.dir, "f.txt")), false);
  });
});

// ── Helper: make an absolute path relative to the tmpdir root ────────────────

function relativeToTmp(absolute: string): string {
  // strip a leading "<tmpdir>/" so it can be appended after a ".." walk
  const t = realpathSync(tmpdir());
  return absolute.startsWith(t + "/") ? absolute.slice(t.length + 1) : absolute;
}
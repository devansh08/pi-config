/**
 * End-to-end nested-mount awareness tests.
 *
 * These verify the REAL path a host-side Edit/Write operation takes through the
 * SandboxManager: the manager reads the workspace's project config and reports
 * the nested-mount destinations that Bubblewrap would shadow, and the guarded
 * operations refuse mutations beneath them.
 *
 * XDG_CONFIG_HOME must be redirected before the config/manager modules are
 * loaded (CONFIG_ROOT is computed at module load time), hence the dynamic
 * imports below. Each test file runs in its own process under `node --test`.
 */

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  realpathSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ── Redirect the config root before importing project modules ───────────────

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-p3-mountcfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

const { SandboxManager } = await import("../manager/sandbox-manager.ts");
const { projectConfigPath } = await import("../config/config.ts");
const { createGuardedEditOperations, createGuardedWriteOperations } = await import(
  "../workspace/tool-operations.ts"
);
const { createEditToolDefinition, createWriteToolDefinition } = await import(
  "@earendil-works/pi-coding-agent"
);

const SERVER_SCRIPT = new URL("../server/sandbox-server.mjs", import.meta.url).pathname;

// ── Helpers ──────────────────────────────────────────────────────────────────

const created: string[] = [];
const managers: InstanceType<typeof SandboxManager>[] = [];

function makeWorkspace(): { dir: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-p3-ws-")));
  created.push(dir);
  return { dir };
}

function writeConfig(projectDir: string, extraMounts: Array<Record<string, unknown>>): void {
  const cfg = {
    version: 1,
    mounts: [
      { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
      ...extraMounts,
      { type: "session-tmp", target: "/tmp" },
    ],
    network: false,
    namespaces: { user: true, ipc: true, uts: true },
  };
  const cfgPath = projectConfigPath(projectDir);
  mkdirSync(join(cfgPath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

async function managerFor(workspaceDir: string): Promise<InstanceType<typeof SandboxManager>> {
  const m = new SandboxManager(SERVER_SCRIPT);
  const st = statSync(workspaceDir);
  m.setWorkspace({ path: workspaceDir, dev: st.dev, ino: st.ino });
  managers.push(m);
  return m;
}

function toolCtx(cwd: string): { cwd: string } {
  return { cwd };
}

after(async () => {
  for (const m of managers) {
    try {
      await m.dispose();
    } catch {
      /* best effort */
    }
  }
  for (const dir of created) {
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
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe("mount awareness — manager reports nested-mount targets from config", () => {
  it("returns the canonical destinations of mounts nested inside the workspace", async () => {
    const { dir } = makeWorkspace();
    const mountDest = join(dir, "external");
    mkdirSync(mountDest);
    writeConfig(dir, [{ type: "ro-bind", source: "/usr/bin", target: mountDest }]);

    const m = await managerFor(dir);
    const targets = await m.getProtectedMountTargets();
    assert.ok(
      targets.includes(mountDest),
      `expected ${mountDest} in protected targets [${targets.join(", ")}]`,
    );
  });

  it("returns an empty list when the workspace has no config", async () => {
    const { dir } = makeWorkspace();
    const m = await managerFor(dir);
    const targets = await m.getProtectedMountTargets();
    assert.deepEqual(targets, []);
  });

  it("omits mounts that are not nested inside the workspace", async () => {
    const { dir } = makeWorkspace();
    // A mount OUTSIDE the workspace (unrelated) must not be protected.
    writeConfig(dir, [{ type: "ro-bind", source: "/usr/lib", target: "/usr/lib" }]);
    const m = await managerFor(dir);
    const targets = await m.getProtectedMountTargets();
    assert.deepEqual(targets, []);
  });
});

describe("mount awareness — Edit/Write refuse shadowed paths end-to-end", () => {
  it("refuses to edit a file beneath a nested read-only mount", async () => {
    const { dir } = makeWorkspace();
    const mountDest = join(dir, "external");
    mkdirSync(mountDest);
    const f = join(mountDest, "file.txt");
    writeFileSync(f, "original\n");
    writeConfig(dir, [{ type: "ro-bind", source: "/usr/bin", target: mountDest }]);

    const m = await managerFor(dir);
    const editDef = createEditToolDefinition(dir, { operations: createGuardedEditOperations(m) });
    await assert.rejects(() =>
      (
        editDef.execute as (
          id: string,
          params: unknown,
          s: undefined,
          u: undefined,
          ctx: unknown,
        ) => Promise<unknown>
      )("call-1", { path: "external/file.txt", edits: [{ oldText: "original", newText: "x" }] }, undefined, undefined, toolCtx(dir)),
    );
    assert.equal(existsSync(f), true);
    const { readFileSync } = await import("node:fs");
    assert.equal(readFileSync(f, "utf-8"), "original\n", "shadowed file must be untouched");
  });

  it("refuses to write a new file beneath a nested mount destination", async () => {
    const { dir } = makeWorkspace();
    const mountDest = join(dir, "external");
    mkdirSync(mountDest);
    writeConfig(dir, [{ type: "ro-bind", source: "/usr/bin", target: mountDest }]);

    const m = await managerFor(dir);
    const writeDef = createWriteToolDefinition(dir, { operations: createGuardedWriteOperations(m) });
    await assert.rejects(() =>
      (
        writeDef.execute as (
          id: string,
          params: unknown,
          s: undefined,
          u: undefined,
          ctx: unknown,
        ) => Promise<unknown>
      )("call-2", { path: "external/new.txt", content: "x\n" }, undefined, undefined, toolCtx(dir)),
    );
    assert.equal(existsSync(join(mountDest, "new.txt")), false, "no file may be created under the mount");
  });

  it("still allows editing ordinary workspace files alongside a nested mount", async () => {
    const { dir } = makeWorkspace();
    const mountDest = join(dir, "external");
    mkdirSync(mountDest);
    writeConfig(dir, [{ type: "ro-bind", source: "/usr/bin", target: mountDest }]);
    const normal = join(dir, "normal.txt");
    writeFileSync(normal, "v1\n");

    const m = await managerFor(dir);
    const editDef = createEditToolDefinition(dir, { operations: createGuardedEditOperations(m) });
    await (
      editDef.execute as (
        id: string,
        params: unknown,
        s: undefined,
        u: undefined,
        ctx: unknown,
      ) => Promise<unknown>
    )("call-3", { path: "normal.txt", edits: [{ oldText: "v1", newText: "v2" }] }, undefined, undefined, toolCtx(dir));
    const { readFileSync } = await import("node:fs");
    assert.equal(readFileSync(normal, "utf-8"), "v2\n");
  });
});
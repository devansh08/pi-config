/**
 * Full-stack integration tests.
 *
 * These exercise the COMBINED system: a real Bubblewrap sandbox for Bash plus
 * the host-side, workspace-guarded Edit/Write tools, all bound to ONE session
 * workspace identity through ONE SandboxManager. They verify the integration
 * between the components rather than re-testing functionality already covered
 * by the component-level test suites:
 *
 *   §3  Cross-tool filesystem consistency — Bash and Edit/Write observe the
 *       same underlying workspace (bash writes are visible to Edit/Write and
 *       vice versa, across many operations).
 *   §4  Cross-tool security boundaries — attack vectors created by Bash inside
 *       the sandbox (symlinks out, loops, dangling, into nested mounts) and by
 *       the model (.. traversal, absolute escapes, sibling-prefix names) are
 *       refused by the host-side Edit/Write validators; external files stay
 *       untouched.
 *   §2/§9 Config/mount-policy consistency — Edit/Write reflect the CURRENT
 *       project config immediately, and the running sandbox converges to it at
 *       the next bash call (config-hash recreation). Invalid config fails both
 *       closed.
 *
 * Project/workspace directories live OUTSIDE /tmp: the sandbox binds the
 * session temp dir over /tmp, which would shadow a workspace under /tmp (and a
 * workspace under /tmp is a writable-ancestor conflict by design).
 *
 * XDG_CONFIG_HOME must be redirected before the config/manager modules are
 * loaded (CONFIG_ROOT is computed at module load time), hence the dynamic
 * imports below. Each test file runs in its own process under `node --test`.
 */

import { describe, it, after } from "node:test";
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  lstatSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";

import { runPreflight, skipReasons } from "./preflight.ts";

const preflight = await runPreflight();
const preflightSkips = skipReasons(preflight);
const skip = preflightSkips.bwrap ?? preflightSkips.detach;

// ── Redirect the config root before importing project modules ───────────────

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-p4-fullstack-cfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

const { SandboxManager } = await import("../manager/sandbox-manager.ts");
const { projectConfigPath } = await import("../config/config.ts");
const { initializeWorkspace } = await import("../workspace/identity.ts");
const { resolveNvmBinDir } = await import("../manager/sandbox-builder.ts");
const {
  createGuardedEditOperations,
  createGuardedWriteOperations,
} = await import("../workspace/tool-operations.ts");
const {
  createEditToolDefinition,
  createWriteToolDefinition,
} = await import("@earendil-works/pi-coding-agent");

const SERVER_SCRIPT = new URL("../server/sandbox-server.mjs", import.meta.url).pathname;
const NVM_BIN = resolveNvmBinDir();

// ── Helpers ──────────────────────────────────────────────────────────────────

const createdDirs: string[] = [];
const managers: Array<{ dispose(): Promise<void> }> = [];

/** A fresh workspace directory (outside /tmp). */
function makeWorkspace(prefix = ".pi-p4-proj-"): string {
  const dir = realpathSync(mkdtempSync(join(homedir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

/** A fresh directory OUTSIDE any workspace, for escape-target files. */
function makeExternal(prefix = ".pi-p4-ext-"): string {
  const dir = realpathSync(mkdtempSync(join(homedir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

function baseMounts(): Array<Record<string, unknown>> {
  const mounts: Array<Record<string, unknown>> = [
    { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" },
    { type: "ro-bind", source: "/usr/lib", target: "/usr/lib" },
  ];
  if (existsSync("/usr/share")) {
    mounts.push({ type: "ro-bind", source: "/usr/share", target: "/usr/share" });
  }
  if (NVM_BIN && existsSync(NVM_BIN)) {
    mounts.push({ type: "ro-bind", source: NVM_BIN, target: NVM_BIN });
  }
  const execBinDir = dirname(process.execPath);
  if (existsSync(execBinDir) && !mounts.some((m) => m.target === execBinDir)) {
    mounts.push({ type: "ro-bind", source: execBinDir, target: execBinDir });
  }
  mounts.push({ type: "session-tmp", target: "/tmp" });
  return mounts;
}

/**
 * Write a project config WITHOUT the project self-bind (the dedicated workspace
 * bind covers the workspace). `extraMounts` are appended (e.g. a nested mount).
 */
function writeConfig(projectDir: string, extraMounts: Array<Record<string, unknown>> = []): void {
  const cfg = {
    version: 1,
    mounts: [...baseMounts(), ...extraMounts],
    network: false,
    namespaces: { user: true, ipc: true, uts: true },
  };
  const cfgPath = projectConfigPath(projectDir);
  mkdirSync(join(cfgPath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function collectOutput(): { chunks: string[]; text: () => string; onData: (b: Buffer) => void } {
  const chunks: string[] = [];
  return { chunks, text: () => chunks.join(""), onData: (b: Buffer) => chunks.push(b.toString("utf-8")) };
}

/** Run a bash command in the project's sandbox; return exit code + output. */
async function bash(
  manager: InstanceType<typeof SandboxManager>,
  dir: string,
  command: string,
): Promise<{ exitCode: number | null; text: string }> {
  const out = collectOutput();
  const r = await manager.exec(command, dir, { onData: out.onData });
  return { exitCode: r.exitCode, text: out.chunks.join("") };
}

/** A host-side Edit invocation bound to a fixture's tool + cwd. */
/**
 * Assert that a host-side Edit/Write operation is REFUSED by workspace policy.
 *
 * The two built-in tools surface the rejection differently:
 *   - Write throws the {@link WorkspacePathError} directly (machine-readable
 *     `code`);
 *   - Edit's existence probe treats a non-ENOENT rejection as a hard lookup
 *     failure and rethrows a generic Error whose message embeds
 *     "Error code: <code>".
 * Both forms are accepted: the operation counts as refused iff the error carries
 * one of `codes` either as `code` or within its message.
 */
async function expectRefuse(op: () => Promise<unknown>, ...codes: string[]): Promise<void> {
  let err: unknown;
  try {
    await op();
  } catch (e) {
    err = e;
  }
  assert.ok(err !== undefined, "expected the operation to be refused by workspace policy, but it succeeded");
  const e = err as { code?: unknown; message?: string };
  const code = typeof e.code === "string" ? e.code : undefined;
  const message = typeof e.message === "string" ? e.message : String(err);
  const matched = (code !== undefined && codes.includes(code)) || codes.some((c) => message.includes(c));
  assert.ok(matched, `expected refusal with code [${codes.join(", ")}], got: ${message}`);
}

type EditFn = (path: string, edits: Array<{ oldText: string; newText: string }>) => Promise<unknown>;
/** A host-side Write invocation bound to a fixture's tool + cwd. */
type WriteFn = (path: string, content: string) => Promise<unknown>;

/**
 * A full per-test fixture: workspace dir + manager (workspace established) +
 * bound Edit/Write invocation functions (guarded operations, cwd = workspace).
 * `extraMounts` extend the project config. Callers dispose the manager in a
 * `finally`.
 */
async function setup(
  extraMounts: Array<Record<string, unknown>> | ((dir: string) => Array<Record<string, unknown>>) = [],
  prefix?: string,
): Promise<{
  dir: string;
  manager: InstanceType<typeof SandboxManager>;
  edit: EditFn;
  write: WriteFn;
}> {
  const dir = makeWorkspace(prefix);
  // A function form lets a test create nested-mount DESTINATES (which must
  // already exist inside the workspace) relative to the fresh dir before the
  // config is written.
  const mounts = typeof extraMounts === "function" ? extraMounts(dir) : extraMounts;
  writeConfig(dir, mounts);
  const manager = new SandboxManager(SERVER_SCRIPT);
  manager.setWorkspace(await initializeWorkspace(dir));
  managers.push(manager);
  const editDef = createEditToolDefinition(dir, { operations: createGuardedEditOperations(manager) });
  const writeDef = createWriteToolDefinition(dir, { operations: createGuardedWriteOperations(manager) });
  const ctx = { cwd: dir };
  const editExec = editDef.execute as (...a: unknown[]) => Promise<unknown>;
  const writeExec = writeDef.execute as (...a: unknown[]) => Promise<unknown>;
  return {
    dir,
    manager,
    edit: (path, edits) => editExec("call-edit", { path, edits }, undefined, undefined, ctx),
    write: (path, content) => writeExec("call-write", { path, content }, undefined, undefined, ctx),
  };
}

after(async () => {
  for (const m of managers) {
    try {
      await m.dispose();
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
});

// ── §3 Cross-tool filesystem consistency ────────────────────────────────────

describe("full-stack — Bash and Edit/Write share one workspace", { skip }, () => {
  it("Bash creates a file, Edit modifies it, the next Bash sees the change", async () => {
    const { dir, manager, edit } = await setup();
    try {
      const b1 = await bash(manager, dir, "echo 'version one' > note.txt");
      assert.equal(b1.exitCode, 0);
      // The sandbox write persisted to the host workspace (bind mount).
      assert.equal(readFileSync(join(dir, "note.txt"), "utf-8").trim(), "version one");

      // Host-side Edit modifies the file Bash created.
      await edit("note.txt", [{ oldText: "version one", newText: "version two" }]);
      assert.equal(readFileSync(join(dir, "note.txt"), "utf-8").trim(), "version two");

      // The next Bash invocation on the same sandbox sees the host-side change.
      const b2 = await bash(manager, dir, "cat note.txt");
      assert.ok(b2.text.includes("version two"), `expected edited content, got: ${b2.text}`);
    } finally {
      await manager.dispose();
    }
  });

  it("Bash creates a directory, Write creates a file inside it, Bash sees it", async () => {
    const { dir, manager, write } = await setup();
    try {
      const b1 = await bash(manager, dir, "mkdir -p assets/img");
      assert.equal(b1.exitCode, 0);

      await write("assets/img/logo.txt", "logo-content\n");
      assert.equal(readFileSync(join(dir, "assets/img/logo.txt"), "utf-8").trim(), "logo-content");

      const b2 = await bash(manager, dir, "cat assets/img/logo.txt");
      assert.ok(b2.text.includes("logo-content"), `expected written content, got: ${b2.text}`);
    } finally {
      await manager.dispose();
    }
  });

  it("Edit modifies an existing file, Bash reads the updated contents", async () => {
    const { dir, manager, edit } = await setup();
    try {
      writeFileSync(join(dir, "data.txt"), "alpha\n");
      await edit("data.txt", [{ oldText: "alpha", newText: "beta" }]);
      const b = await bash(manager, dir, "cat data.txt");
      assert.ok(b.text.includes("beta"), `expected updated content, got: ${b.text}`);
    } finally {
      await manager.dispose();
    }
  });

  it("Write creates a nested file, Bash reads it", async () => {
    const { dir, manager, write } = await setup();
    try {
      await write("deep/nested/file.txt", "deep-content\n");
      assert.ok(existsSync(join(dir, "deep/nested/file.txt")));
      const b = await bash(manager, dir, "cat deep/nested/file.txt");
      assert.ok(b.text.includes("deep-content"), `expected nested content, got: ${b.text}`);
    } finally {
      await manager.dispose();
    }
  });

  it("a long mixed sequence stays consistent across both tools", async () => {
    const { dir, manager, edit, write } = await setup();
    try {
      // Bash: create a directory and a seed file.
      await bash(manager, dir, "mkdir -p src && printf 'line1\nline2\n' > src/app.txt");
      assert.ok(existsSync(join(dir, "src/app.txt")));

      // Edit: modify the seed.
      await edit("src/app.txt", [{ oldText: "line1", newText: "LINE1" }]);
      assert.ok(readFileSync(join(dir, "src/app.txt"), "utf-8").includes("LINE1"));

      // Write: add a new file.
      await write("src/extra.txt", "extra\n");
      assert.ok(existsSync(join(dir, "src/extra.txt")));

      // Bash: rename the edited file.
      const mv = await bash(manager, dir, "mv src/app.txt src/renamed.txt");
      assert.equal(mv.exitCode, 0);
      assert.ok(!existsSync(join(dir, "src/app.txt")));
      assert.ok(existsSync(join(dir, "src/renamed.txt")));

      // Edit: modify the renamed file (Edit sees the rename).
      await edit("src/renamed.txt", [{ oldText: "LINE1", newText: "line1" }]);
      assert.ok(readFileSync(join(dir, "src/renamed.txt"), "utf-8").includes("line1"));

      // Bash: remove a file.
      await bash(manager, dir, "rm src/extra.txt");
      assert.ok(!existsSync(join(dir, "src/extra.txt")));

      // Write: recreate the removed file.
      await write("src/extra.txt", "recreated\n");
      assert.equal(readFileSync(join(dir, "src/extra.txt"), "utf-8").trim(), "recreated");

      // Bash confirms the final state.
      const ls = await bash(manager, dir, "ls src");
      assert.ok(ls.text.includes("renamed.txt"));
      assert.ok(ls.text.includes("extra.txt"));
    } finally {
      await manager.dispose();
    }
  });

  it("Bash and Edit/Write disagree nowhere: a host edit is seen by a FRESH sandbox too", async () => {
    const { dir, manager, edit } = await setup();
    try {
      writeFileSync(join(dir, "seed.txt"), "v1\n");
      await edit("seed.txt", [{ oldText: "v1", newText: "v2" }]);
      // A second, independent sandbox over the same workspace sees the edit.
      const m2 = new SandboxManager(SERVER_SCRIPT);
      managers.push(m2);
      m2.setWorkspace(await initializeWorkspace(dir));
      const b = await bash(m2, dir, "cat seed.txt");
      assert.ok(b.text.includes("v2"), `expected the edit visible to a fresh sandbox, got: ${b.text}`);
    } finally {
      await manager.dispose();
    }
  });
});

// ── §4 Cross-tool security boundaries ───────────────────────────────────────

describe("full-stack — Bash-created attack vectors are refused by Edit/Write", { skip }, () => {
  it("a symlink Bash points outside the workspace is refused by Edit and Write; the external file is untouched", async () => {
    const external = makeExternal();
    writeFileSync(join(external, "target.txt"), "external-secret\n");
    const { dir, manager, edit, write } = await setup();
    try {
      await bash(manager, dir, "echo start");
      // Bash (inside the sandbox) creates a symlink in the workspace pointing at
      // a HOST path outside the workspace. ln -s stores the string; the target
      // need not exist inside the sandbox.
      await bash(manager, dir, `ln -s ${JSON.stringify(join(external, "target.txt"))} escaped.txt`);
      assert.ok(lstatSync(join(dir, "escaped.txt")).isSymbolicLink(), "symlink must exist in the workspace");

      // Edit through the escaping symlink → refused (canonical target is outside).
      await expectRefuse(
        () => edit("escaped.txt", [{ oldText: "external-secret", newText: "x" }]),
        "outside-workspace",
        "symlink-escape",
      );
      // Write a new file through a directory symlink → refused at mkdir.
      await bash(manager, dir, `ln -s ${JSON.stringify(external)} esc-dir`);
      await expectRefuse(
        () => write("esc-dir/newfile.txt", "x\n"),
        "outside-workspace",
        "symlink-escape",
      );

      // Neither the external file was modified nor a new one created.
      assert.equal(readFileSync(join(external, "target.txt"), "utf-8"), "external-secret\n");
      assert.ok(!existsSync(join(external, "newfile.txt")));
    } finally {
      await manager.dispose();
    }
  });

  it("Bash replacing a workspace file with an escaping symlink — Edit refuses", async () => {
    const external = makeExternal();
    writeFileSync(join(external, "target.txt"), "external-secret\n");
    const { dir, manager, edit } = await setup();
    try {
      writeFileSync(join(dir, "real.txt"), "real-content\n");
      await bash(manager, dir, "echo start");
      await bash(manager, dir, `rm real.txt && ln -s ${JSON.stringify(join(external, "target.txt"))} real.txt`);
      assert.ok(lstatSync(join(dir, "real.txt")).isSymbolicLink());
      await expectRefuse(
        () => edit("real.txt", [{ oldText: "real-content", newText: "x" }]),
        "outside-workspace",
        "symlink-escape",
      );
      assert.equal(readFileSync(join(external, "target.txt"), "utf-8"), "external-secret\n");
    } finally {
      await manager.dispose();
    }
  });

  it("a symlink loop Bash creates is refused", async () => {
    const { dir, manager, edit } = await setup();
    try {
      await bash(manager, dir, "echo start");
      await bash(manager, dir, "ln -s loopB loopA && ln -s loopA loopB");
      // A loop is refused BEFORE our validator runs: Pi's built-in mutation
      // queue realpath()s the target to build its per-file serialization key and
      // re-throws non-ENOENT/ENOTDIR errors, so a loop surfaces as a raw ELOOP
      // (still a refusal — nothing is modified). Our own validator also rejects
      // loops with code "symlink-loop" (covered by path-validation.test.ts); both
      // are accepted here because the security property is "the loop cannot be
      // used to mutate a file", which holds either way.
      await expectRefuse(
        () => edit("loopA", [{ oldText: "a", newText: "b" }]),
        "symlink-loop",
        "ELOOP",
      );
    } finally {
      await manager.dispose();
    }
  });

  it("a dangling symlink Bash creates is refused", async () => {
    const { dir, manager, edit, write } = await setup();
    try {
      await bash(manager, dir, "echo start");
      await bash(manager, dir, "ln -s /nonexistent-target-xyz dangling.txt");
      assert.ok(lstatSync(join(dir, "dangling.txt")).isSymbolicLink());
      await expectRefuse(() => edit("dangling.txt", [{ oldText: "a", newText: "b" }]), "dangling-symlink");
      await expectRefuse(() => write("dangling.txt", "x\n"), "dangling-symlink");
    } finally {
      await manager.dispose();
    }
  });

  it("an INTERNAL symlink Bash creates is followed correctly (allowed)", async () => {
    const { dir, manager, edit, write } = await setup();
    try {
      writeFileSync(join(dir, "internal-target.txt"), "internal\n");
      await bash(manager, dir, "echo start");
      await bash(manager, dir, "ln -s internal-target.txt internal-link.txt");
      // Edit through the internal symlink → allowed; the write lands on the target.
      await edit("internal-link.txt", [{ oldText: "internal", newText: "edited-via-link" }]);
      assert.ok(readFileSync(join(dir, "internal-target.txt"), "utf-8").includes("edited-via-link"));
      // Write through an internal directory symlink → allowed.
      await bash(manager, dir, "mkdir -p sub");
      await bash(manager, dir, "ln -s sub sub-link");
      await write("sub-link/new.txt", "via-internal-link\n");
      assert.ok(existsSync(join(dir, "sub/new.txt")), "write must land in the real subdirectory");
    } finally {
      await manager.dispose();
    }
  });

  it("a symlink Bash points into a nested read-only mount is refused (mount-shadowed)", async () => {
    const roSource = makeExternal(".pi-p4-rosrc-");
    writeFileSync(join(roSource, "ro-file.txt"), "ro-content\n");
    const { dir, manager, edit } = await setup((wsDir) => {
      const nestedDest = join(wsDir, "nested");
      mkdirSync(nestedDest); // the destination must already exist inside the workspace
      return [{ type: "ro-bind", source: roSource, target: nestedDest }];
    });
    try {
      await bash(manager, dir, "echo start");
      // Bash creates a symlink in the workspace pointing at the nested mount's destination.
      await bash(manager, dir, `ln -s ${JSON.stringify(join(dir, "nested"))} into-nested`);
      // Edit a path under the symlink → canonical target is the mount destination → refused.
      await expectRefuse(
        () => edit("into-nested/ro-file.txt", [{ oldText: "ro-content", newText: "x" }]),
        "mount-shadowed",
      );
      // The host read-only source is unmodified.
      assert.equal(readFileSync(join(roSource, "ro-file.txt"), "utf-8"), "ro-content\n");
    } finally {
      await manager.dispose();
    }
  });
});

describe("full-stack — model-supplied path escapes are refused (host-side)", { skip }, () => {
  it("a relative path with .. that escapes the workspace is refused", async () => {
    const { dir, manager, edit, write } = await setup();
    try {
      await expectRefuse(() => edit("../escape.txt", [{ oldText: "a", newText: "b" }]), "outside-workspace");
      await expectRefuse(() => write("../escape.txt", "x\n"), "outside-workspace");
      assert.ok(!existsSync(join(dirname(dir), "escape.txt")), "nothing may be created outside the workspace");
    } finally {
      await manager.dispose();
    }
  });

  it("an absolute path outside the workspace is refused and left untouched", async () => {
    const external = makeExternal();
    const target = join(external, "secret.txt");
    writeFileSync(target, "do-not-touch\n");
    const { dir, manager, edit, write } = await setup();
    try {
      await expectRefuse(() => edit(target, [{ oldText: "do-not-touch", newText: "x" }]), "outside-workspace");
      await expectRefuse(() => write(target, "overwritten\n"), "outside-workspace");
      assert.equal(readFileSync(target, "utf-8"), "do-not-touch\n");
    } finally {
      await manager.dispose();
    }
  });

  it("a sibling directory whose name extends the workspace path is refused (component-aware)", async () => {
    // workspace = <base>/project ; sibling = <base>/project-evil shares the
    // workspace path as a STRING prefix but is NOT component-contained.
    const base = makeWorkspace(".pi-p4-sibbase-");
    const ws = join(base, "project");
    mkdirSync(ws);
    const sibling = ws + "-evil";
    mkdirSync(sibling);
    const siblingFile = join(sibling, "file.txt");
    writeFileSync(siblingFile, "sibling-secret\n");
    writeConfig(ws);
    const manager = new SandboxManager(SERVER_SCRIPT);
    manager.setWorkspace(await initializeWorkspace(ws));
    managers.push(manager);
    const editDef = createEditToolDefinition(ws, { operations: createGuardedEditOperations(manager) });
    const edit = (path: string, edits: Array<{ oldText: string; newText: string }>) =>
      (editDef.execute as (...a: unknown[]) => Promise<unknown>)("call-edit", { path, edits }, undefined, undefined, { cwd: ws });
    try {
      await expectRefuse(() => edit(siblingFile, [{ oldText: "sibling-secret", newText: "x" }]), "outside-workspace");
      assert.equal(readFileSync(siblingFile, "utf-8"), "sibling-secret\n", "the sibling file must be untouched");
    } finally {
      await manager.dispose();
    }
  });

  it("Write creates a file with several nonexistent parent components INSIDE the workspace (allowed)", async () => {
    const { dir, manager, write } = await setup();
    try {
      await write("a/b/c/d/new.txt", "deep\n");
      assert.ok(existsSync(join(dir, "a/b/c/d/new.txt")));
      assert.equal(readFileSync(join(dir, "a/b/c/d/new.txt"), "utf-8").trim(), "deep");
    } finally {
      await manager.dispose();
    }
  });
});

// ── §2/§9 Config & mount-policy consistency ─────────────────────────────────

describe("full-stack — Edit/Write track the config; the sandbox converges to it", { skip }, () => {
  it("Edit/Write reflect the CURRENT config immediately and the running sandbox converges at the next bash call", async () => {
    const { dir, manager, edit } = await setup();
    try {
      const identityBefore = manager.getWorkspace();

      // Sandbox runs under config v1 (no nested mounts).
      await bash(manager, dir, "echo v1");
      assert.deepEqual(await manager.getProtectedMountTargets(), [], "no nested mounts in config v1");

      // A file beneath the FUTURE mount destination is editable (not yet shadowed).
      mkdirSync(join(dir, "later-mount"));
      writeFileSync(join(dir, "later-mount", "f.txt"), "v\n");
      await edit("later-mount/f.txt", [{ oldText: "v", newText: "w" }]);
      assert.ok(readFileSync(join(dir, "later-mount", "f.txt"), "utf-8").includes("w"));

      // CONFIG EDIT: add a nested mount at later-mount.
      const roSource = makeExternal(".pi-p4-converge-src-");
      writeConfig(dir, [{ type: "ro-bind", source: roSource, target: join(dir, "later-mount") }]);

      // Edit/Write reflect the new config IMMEDIATELY (they re-read it per op).
      const targets = await manager.getProtectedMountTargets();
      assert.ok(
        targets.includes(realpathSync(join(dir, "later-mount"))),
        `expected the new mount destination to be protected, got [${targets.join(", ")}]`,
      );
      // Editing beneath the now-protected destination is refused.
      await expectRefuse(() => edit("later-mount/f.txt", [{ oldText: "w", newText: "x" }]), "mount-shadowed");

      // The sandbox CONVERGES: the next bash call recreates it under the new config
      // (config-hash mismatch), and the command succeeds.
      const b = await bash(manager, dir, "echo converged");
      assert.equal(b.exitCode, 0);
      assert.ok(b.text.includes("converged"), `expected the recreated sandbox to run, got: ${b.text}`);

      // The config edit did not change the session workspace identity.
      assert.deepEqual(manager.getWorkspace(), identityBefore, "workspace identity must be untouched by config edits");
    } finally {
      await manager.dispose();
    }
  });

  it("an invalid config fails BOTH Edit/Write and bash closed", async () => {
    const { dir, manager, edit } = await setup();
    try {
      await bash(manager, dir, "echo ok");
      writeFileSync(join(dir, "somefile.txt"), "content\n");

      // Corrupt the config file.
      writeFileSync(projectConfigPath(dir), "{ this is not valid json");

      // Edit/Write: getProtectedMountTargets cannot determine the policy → refuse.
      await expectRefuse(
        () => edit("somefile.txt", [{ oldText: "content", newText: "x" }]),
        "Cannot determine the workspace mount policy",
      );
      // The file is untouched.
      assert.equal(readFileSync(join(dir, "somefile.txt"), "utf-8"), "content\n");

      // Bash: the manager refuses to execute under an invalid config.
      await assert.rejects(() => bash(manager, dir, "echo must-not-run"), /Refusing to execute|config/i);
    } finally {
      await manager.dispose();
    }
  });

  it("removing a nested mount from the config un-protects the destination for Edit/Write", async () => {
    const roSource = makeExternal(".pi-p4-unmount-src-");
    writeFileSync(join(roSource, "ro-file.txt"), "ro\n");
    const { dir, manager, edit } = await setup((wsDir) => {
      const nestedDest = join(wsDir, "nested");
      mkdirSync(nestedDest);
      writeFileSync(join(nestedDest, "host-file.txt"), "host-original\n");
      return [{ type: "ro-bind", source: roSource, target: nestedDest }];
    });
    try {
      await bash(manager, dir, "echo start");
      // While the nested mount is configured, the destination is protected.
      await expectRefuse(
        () => edit("nested/host-file.txt", [{ oldText: "host-original", newText: "x" }]),
        "mount-shadowed",
      );

      // Remove the nested mount from the config.
      writeConfig(dir);
      assert.deepEqual(await manager.getProtectedMountTargets(), [], "no nested mounts remain");

      // Now the destination is an ordinary workspace path and Edit works on it.
      await edit("nested/host-file.txt", [{ oldText: "host-original", newText: "host-edited" }]);
      assert.ok(readFileSync(join(dir, "nested/host-file.txt"), "utf-8").includes("host-edited"));
    } finally {
      await manager.dispose();
    }
  });
});

// ── §6 Session isolation on a shared project directory ─────────────────────

describe("full-stack — two sessions over one project directory stay independent", { skip }, () => {
  it("independent sandboxes and session /tmp, shared workspace", async () => {
    const dir = makeWorkspace();
    writeConfig(dir);
    const mA = new SandboxManager(SERVER_SCRIPT);
    const mB = new SandboxManager(SERVER_SCRIPT);
    managers.push(mA, mB);
    const ws = await initializeWorkspace(dir);
    mA.setWorkspace(ws);
    mB.setWorkspace(ws);
    try {
      // Session A writes a /tmp marker and a workspace file.
      const outA = collectOutput();
      const rA = await mA.exec("echo session-a-tmp > /tmp/a-marker && echo a-ws > a-file.txt", dir, { onData: outA.onData });
      assert.equal(rA.exitCode, 0);

      // Session B must NOT see A's /tmp marker (per-session temp dir).
      const outB = collectOutput();
      await mB.exec("test -e /tmp/a-marker && echo LEAKED || echo ISOLATED", dir, { onData: outB.onData });
      assert.ok(outB.text().includes("ISOLATED"), `session /tmp must be isolated between sessions, got: ${outB.text()}`);

      // Both sessions share the workspace directory (same host object).
      const outB2 = collectOutput();
      await mB.exec("cat a-file.txt", dir, { onData: outB2.onData });
      assert.ok(outB2.text().includes("a-ws"), "the workspace is shared between sessions");

      // Each session owns its own sandbox instance.
      assert.ok(mA.getInstanceCount() >= 1);
      assert.ok(mB.getInstanceCount() >= 1);
    } finally {
      await mA.dispose();
      await mB.dispose();
    }
  });
});

// ── §7 Process-group cleanup protects the writable workspace ────────────────

describe("full-stack — cleanup stops workspace mutation after Bash completes", { skip }, () => {
  it("a background writer does not keep modifying the workspace after its Bash invocation completes", async () => {
    const { dir, manager } = await setup();
    try {
      // Spawn a fast background writer and let Bash exit shortly after (the
      // foreground sleep gives the writer time to start).
      const b = await bash(
        manager,
        dir,
        '( echo start > bg-writes.txt; i=0; while [ $i -lt 5000 ]; do echo "write $i" >> bg-writes.txt; i=$((i+1)); sleep 0.01; done ) & sleep 0.15; echo started',
      );
      assert.equal(b.exitCode, 0);
      assert.ok(b.text.includes("started"));

      // The server reports Bash's exit only after process-group cleanup reaches a
      // terminal condition, so the background writer is already terminated here.
      const countLines = (): number => {
        try {
          return readFileSync(join(dir, "bg-writes.txt"), "utf-8").split("\n").filter((l) => l.length > 0).length;
        } catch {
          return 0;
        }
      };
      const count1 = countLines();
      assert.ok(count1 > 0, "the background writer should have written before cleanup");

      // Wait, then confirm the file stopped growing (the writer is dead).
      await new Promise((r) => setTimeout(r, 600));
      const count2 = countLines();
      assert.equal(count1, count2, "no ordinary process-group descendant may keep writing after Bash completes");
    } finally {
      await manager.dispose();
    }
  });
});

// __TESTS__
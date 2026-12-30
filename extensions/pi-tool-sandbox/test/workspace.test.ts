/**
 * Workspace identity and session lifecycle tests.
 *
 * Coverage map:
 *  1. initializeWorkspace — canonicalization, validation, fail-closed cases.
 *  2. validateWorkspaceIdentity — replacement/removal detection.
 *  3. workspaceIdentityEquals — identity equality semantics.
 *  4. SandboxManager integration — workspace gating, immutability,
 *     validation-before-creation, dispose clearing.
 *  5. Session lifecycle — fresh capture, resume/fork/reload recovery from
 *     persisted session state, "new" always captures fresh, malformed
 *     entries, removed-workspace failure, factory wiring (mock ExtensionAPI).
 *  6. Real-sandbox checks (bwrap-gated) — the workspace identity reaches
 *     the created instance, is independent of per-command cwd, a running
 *     sandbox is unaffected by host-path replacement, and recreation after
 *     replacement is refused.
 *
 * XDG_CONFIG_HOME must be redirected before the config/manager/index modules
 * are loaded (CONFIG_ROOT is computed at module load time), hence the
 * dynamic imports below. Each test file runs in its own process under
 * `node --test`.
 */

import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  realpathSync,
  statSync,
  renameSync,
  chmodSync,
  existsSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname, basename } from "node:path";

import { runPreflight, skipReasons } from "./preflight.ts";
import {
  initializeWorkspace,
  validateWorkspaceIdentity,
  workspaceIdentityEquals,
  WorkspaceError,
} from "../workspace/identity.ts";
import {
  establishWorkspaceIdentity,
  findPersistedWorkspaceIdentity,
  WORKSPACE_ENTRY_TYPE,
} from "../workspace/session.ts";

const preflight = await runPreflight();
const preflightSkips = skipReasons(preflight);

// ── Redirect the config root before importing project modules ───────────────

const CONFIG_HOME = mkdtempSync(join(tmpdir(), "pi-sandbox-ws-cfg-"));
process.env.XDG_CONFIG_HOME = CONFIG_HOME;

const { SandboxManager } = await import("../manager/sandbox-manager.ts");
const { projectConfigPath } = await import("../config/config.ts");
const { resolveNvmBinDir } = await import("../manager/sandbox-builder.ts");

const SERVER_SCRIPT = new URL("../server/sandbox-server.mjs", import.meta.url).pathname;
const NVM_BIN = resolveNvmBinDir();
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Scratch directories for pure-identity tests (no sandbox mounts involved). */
const scratchDirs: string[] = [];
function makeScratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-sandbox-ws-"));
  scratchDirs.push(dir);
  return dir;
}

/**
 * Project directories for real-sandbox tests must live OUTSIDE /tmp: the
 * sandbox binds the session temp dir over /tmp last, which would shadow any
 * project mount under /tmp.
 */
function makeProjectDir(): string {
  const dir = mkdtempSync(join(homedir(), ".pi-sandbox-ws-proj-"));
  writeFileSync(join(dir, "marker.txt"), "workspace-test\n");
  projectDirs.push(dir);
  return dir;
}
const projectDirs: string[] = [];

function writeConfig(projectDir: string, extraMounts: Array<Record<string, unknown>> = []): void {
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
  // The Node running the tests must be reachable inside the sandbox (the
  // in-sandbox server runs on it). Prefer the discovered nvm dir; also mount
  // the test process's own bin dir as a fallback (targets are deduped).
  const execBinDir = dirname(process.execPath);
  if (existsSync(execBinDir) && !mounts.some((m) => m.target === execBinDir)) {
    mounts.push({ type: "ro-bind", source: execBinDir, target: execBinDir });
  }
  mounts.push({ type: "ro-bind", source: projectDir, target: projectDir });
  mounts.push(...extraMounts);
  mounts.push({ type: "session-tmp", target: "/tmp" });

  const cfg = { version: 1, mounts, network: false, namespaces: { user: true, ipc: true, uts: true } };
  const cfgPath = projectConfigPath(projectDir);
  mkdirSync(join(cfgPath, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

function collectOutput(): { chunks: string[]; onData: (b: Buffer) => void } {
  const chunks: string[] = [];
  return { chunks, onData: (b: Buffer) => chunks.push(b.toString("utf-8")) };
}

/** Minimal mock ExtensionAPI capturing events, tools, and appended entries. */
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

/** Mock ExtensionContext with a fixed cwd and session entries. */
function makeCtx(cwd: string, entries: unknown[]) {
  return {
    cwd,
    sessionManager: {
      getBranch: () => entries,
      getEntries: () => entries,
    },
  };
}

function customEntry(data: unknown, customType = WORKSPACE_ENTRY_TYPE) {
  return { type: "custom", customType, data, id: `e-${Math.random().toString(36).slice(2)}`, parentId: null, timestamp: new Date().toISOString() };
}

/** Silence process.stderr writes for the duration of fn (failure paths log). */
async function withSilencedStderr(fn: () => Promise<void>): Promise<void> {
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
}

// ── 1. initializeWorkspace ───────────────────────────────────────────────────

describe("workspace — initializeWorkspace", () => {
  it("accepts an absolute directory and captures canonical path + dev/ino", async () => {
    const dir = makeScratch();
    const identity = await initializeWorkspace(dir);
    assert.equal(identity.path, realpathSync(dir));
    const st = statSync(realpathSync(dir));
    assert.equal(identity.dev, st.dev);
    assert.equal(identity.ino, st.ino);
  });

  it("resolves an initial symlink path to the canonical target", async () => {
    const real = makeScratch();
    const link = join(makeScratch(), "link-to-real");
    symlinkSync(real, link);
    const identity = await initializeWorkspace(link);
    assert.equal(identity.path, realpathSync(real));
    assert.notEqual(identity.path, link);
  });

  it("collapses equivalent canonical spellings to one identity", async () => {
    const real = makeScratch();
    const alias = join(makeScratch(), "alias");
    symlinkSync(real, alias);
    const viaReal = await initializeWorkspace(real);
    const viaAlias = await initializeWorkspace(alias);
    // path.join normalizes ".." lexically: real/.. /basename == real.
    const viaDotDot = await initializeWorkspace(join(real, "..", basename(real)));
    assert.deepEqual(viaReal, viaAlias);
    assert.deepEqual(viaReal, viaDotDot);
  });

  it("rejects a nonexistent directory", async () => {
    const missing = join(makeScratch(), "does-not-exist");
    await assert.rejects(
      initializeWorkspace(missing),
      (err: Error) => err instanceof WorkspaceError && err.code === "not-found" && err.message.includes(missing),
    );
  });

  it("rejects a symlink whose target does not exist", async () => {
    const link = join(makeScratch(), "broken-link");
    symlinkSync(join(makeScratch(), "nowhere"), link);
    await assert.rejects(
      initializeWorkspace(link),
      (err: Error) => err instanceof WorkspaceError && err.code === "symlink-target-missing",
    );
  });

  it("rejects a regular file", async () => {
    const file = join(makeScratch(), "a-file.txt");
    writeFileSync(file, "not a directory");
    await assert.rejects(
      initializeWorkspace(file),
      (err: Error) => err instanceof WorkspaceError && err.code === "not-a-directory" && err.message.includes(file),
    );
  });

  it("rejects a relative path (an absolute path is required)", async () => {
    await assert.rejects(
      initializeWorkspace("relative/dir"),
      (err: Error) => err instanceof WorkspaceError && err.code === "not-absolute",
    );
    await assert.rejects(
      initializeWorkspace("./x"),
      (err: Error) => err instanceof WorkspaceError && err.code === "not-absolute",
    );
  });

  it("rejects a directory that is not writable by the host process", async (t) => {
    if (IS_ROOT) {
      t.skip("root bypasses filesystem permission checks");
      return;
    }
    const dir = makeScratch();
    const nested = join(dir, "ro-dir");
    mkdirSync(nested);
    chmodSync(nested, 0o555); // r-x, no write
    try {
      await assert.rejects(
        initializeWorkspace(nested),
        (err: Error) => err instanceof WorkspaceError && err.code === "not-writable",
      );
    } finally {
      chmodSync(nested, 0o755);
    }
  });

  it("rejects an inaccessible directory", async (t) => {
    if (IS_ROOT) {
      t.skip("root bypasses filesystem permission checks");
      return;
    }
    const dir = makeScratch();
    const locked = join(dir, "locked-dir");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      await assert.rejects(
        initializeWorkspace(locked),
        (err: Error) => err instanceof WorkspaceError && err.code === "not-accessible",
      );
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("fails with an actionable message on filesystem errors during canonicalization", async () => {
    // A path component that is a regular file yields ENOTDIR.
    const base = makeScratch();
    const file = join(base, "file");
    writeFileSync(file, "x");
    await assert.rejects(
      initializeWorkspace(join(file, "subdir")),
      (err: Error) => err instanceof WorkspaceError && typeof err.message === "string" && err.message.length > 0,
    );
  });
});

// ── 2. validateWorkspaceIdentity ─────────────────────────────────────────────

describe("workspace — validateWorkspaceIdentity", () => {
  it("passes for the captured directory", async () => {
    const dir = makeScratch();
    const identity = await initializeWorkspace(dir);
    await validateWorkspaceIdentity(identity); // must not throw
  });

  it("passes for an identity captured through a symlink (canonical target)", async () => {
    const real = makeScratch();
    const link = join(makeScratch(), "link");
    symlinkSync(real, link);
    const identity = await initializeWorkspace(link);
    await validateWorkspaceIdentity(identity);
  });

  it("detects removal of the workspace directory", async () => {
    const dir = makeScratch();
    const identity = await initializeWorkspace(dir);
    rmSync(dir, { recursive: true, force: true });
    await assert.rejects(
      validateWorkspaceIdentity(identity),
      (err: Error) => err instanceof WorkspaceError && err.code === "invalidated" && /no longer exists/i.test(err.message),
    );
  });

  it("detects a replacement directory at the same pathname", async () => {
    const dir = makeScratch();
    const identity = await initializeWorkspace(dir);
    // Replace: move the original away, create a fresh directory at the path.
    const moved = `${dir}-moved`;
    renameSync(dir, moved);
    mkdirSync(dir);
    try {
      await assert.rejects(
        validateWorkspaceIdentity(identity),
        (err: Error) =>
          err instanceof WorkspaceError &&
          err.code === "invalidated" &&
          /replaced|different filesystem object/i.test(err.message),
      );
    } finally {
      rmSync(moved, { recursive: true, force: true });
    }
  });

  it("detects replacement by a symlink to a different location", async () => {
    const dir = makeScratch();
    const identity = await initializeWorkspace(dir);
    const other = makeScratch();
    rmSync(dir, { recursive: true, force: true });
    symlinkSync(other, dir);
    try {
      await assert.rejects(
        validateWorkspaceIdentity(identity),
        (err: Error) =>
          err instanceof WorkspaceError &&
          err.code === "invalidated" &&
          /resolves elsewhere|replaced/i.test(err.message),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects the path turning into a regular file", async () => {
    const dir = makeScratch();
    const identity = await initializeWorkspace(dir);
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, "now a file");
    try {
      await assert.rejects(
        validateWorkspaceIdentity(identity),
        (err: Error) => err instanceof WorkspaceError && err.code === "invalidated",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a tampered (relative) stored path", async () => {
    await assert.rejects(
      validateWorkspaceIdentity({ path: "relative/path", dev: 1, ino: 2 }),
      (err: Error) => err instanceof WorkspaceError && err.code === "not-absolute",
    );
  });

  it("different directories produce different identities", async () => {
    const a = await initializeWorkspace(makeScratch());
    const b = await initializeWorkspace(makeScratch());
    assert.notEqual(a.path, b.path); // same fs, distinct dirs
    assert.equal(workspaceIdentityEquals(a, b), false);
  });
});

// ── 3. workspaceIdentityEquals ───────────────────────────────────────────────

describe("workspace — identity equality", () => {
  it("two nulls are equal; null vs identity is not", () => {
    const id = { path: "/tmp/x", dev: 1, ino: 2 };
    assert.equal(workspaceIdentityEquals(null, null), true);
    assert.equal(workspaceIdentityEquals(null, id), false);
    assert.equal(workspaceIdentityEquals(id, null), false);
  });

  it("identical canonical identities are equal", async () => {
    const dir = makeScratch();
    const a = await initializeWorkspace(dir);
    const b = await initializeWorkspace(realpathSync(dir));
    assert.equal(workspaceIdentityEquals(a, b), true);
  });

  it("dev or ino differences make identities unequal even for equal paths", () => {
    const a = { path: "/same/path", dev: 1, ino: 100 };
    assert.equal(workspaceIdentityEquals(a, { ...a, dev: 2 }), false);
    assert.equal(workspaceIdentityEquals(a, { ...a, ino: 101 }), false);
  });
});

// ── 4. SandboxManager integration ────────────────────────────────────────────

describe("workspace — SandboxManager integration", () => {
  let manager: InstanceType<typeof SandboxManager>;

  before(() => {
    manager = new SandboxManager(SERVER_SCRIPT);
  });

  after(async () => {
    await manager.dispose();
  });

  it("setWorkspace captures the identity once; re-setting the same identity is a no-op", async () => {
    const m = new SandboxManager(SERVER_SCRIPT);
    try {
      const dir = makeScratch();
      const identity = await initializeWorkspace(dir);
      assert.equal(m.getWorkspace(), null);
      m.setWorkspace(identity);
      assert.deepEqual(m.getWorkspace(), identity);
      m.setWorkspace(identity); // idempotent
      assert.deepEqual(m.getWorkspace(), identity);
    } finally {
      await m.dispose();
    }
  });

  it("setWorkspace refuses a DIFFERENT identity (immutable per session)", async () => {
    const m = new SandboxManager(SERVER_SCRIPT);
    try {
      const a = await initializeWorkspace(makeScratch());
      const b = await initializeWorkspace(makeScratch());
      m.setWorkspace(a);
      assert.throws(() => m.setWorkspace(b), /cannot change within a session/i);
      assert.deepEqual(m.getWorkspace(), a);
    } finally {
      await m.dispose();
    }
  });

  it("a workspace initialization failure makes every exec refuse (fail closed)", async () => {
    const m = new SandboxManager(SERVER_SCRIPT);
    try {
      m.failWorkspaceInitialization("workspace boom: directory gone");
      assert.match(m.getWorkspaceError()!, /workspace boom/);
      await assert.rejects(
        m.exec("echo never-runs", makeScratch(), { onData: () => {} }),
        (err: Error) => /workspace boom: directory gone/.test(err.message),
      );
      assert.equal(m.getInstanceCount(), 0, "no sandbox may be created");
    } finally {
      await m.dispose();
    }
  });

  it("workspace validation gates sandbox CREATION when the workspace was replaced", async () => {
    // A workspace directory that is later removed must block new sandbox
    // creation — the manager must never silently sandbox a substitute.
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const workspaceDir = makeScratch();
    const identity = await initializeWorkspace(workspaceDir);

    const m = new SandboxManager(SERVER_SCRIPT);
    try {
      m.setWorkspace(identity);
      rmSync(workspaceDir, { recursive: true, force: true });

      await assert.rejects(
        m.exec("echo never-runs", projectDir, { onData: () => {} }),
        (err: Error) =>
          err instanceof WorkspaceError &&
          err.code === "invalidated" &&
          /no longer exists/i.test(err.message),
      );
      assert.equal(m.getInstanceCount(), 0, "no sandbox may be created on an invalidated workspace");
    } finally {
      await m.dispose();
    }
  });

  it("a manager without an established workspace proceeds ungated (transitional state)", async () => {
    // No setWorkspace, no failure: exec must behave exactly as before
    // workspace identity existed. This manager points at a bogus server
    // script, so startup fails — the point is that NO workspace error
    // precedes it.
    const m = new SandboxManager(join(CONFIG_HOME, "missing-server.mjs"));
    try {
      const projectDir = makeProjectDir();
      writeConfig(projectDir);
      await assert.rejects(
        m.exec("echo x", projectDir, { onData: () => {} }),
        (err: Error) => /server script not found/i.test(err.message),
      );
      assert.equal(m.getWorkspace(), null);
      assert.equal(m.getWorkspaceError(), null);
    } finally {
      await m.dispose();
    }
  });

  it("dispose() clears all workspace state (nothing stale survives)", async () => {
    const m = new SandboxManager(SERVER_SCRIPT);
    const identity = await initializeWorkspace(makeScratch());
    m.setWorkspace(identity);
    m.failWorkspaceInitialization("stale error");
    // failWorkspaceInitialization after a successful capture is allowed to
    // record state; dispose must clear BOTH.
    await m.dispose();
    assert.equal(m.getWorkspace(), null);
    assert.equal(m.getWorkspaceError(), null);
  });
});

// ── 5. Session lifecycle (establishWorkspaceIdentity + factory wiring) ──────

describe("workspace — session lifecycle", () => {
  it("captures a fresh workspace at startup and persists it as a session entry", async () => {
    const dir = makeScratch();
    const m = new SandboxManager(SERVER_SCRIPT);
    const { pi, appended } = makeMockPi();
    try {
      await establishWorkspaceIdentity(
        pi as never,
        m,
        { type: "session_start", reason: "startup" },
        makeCtx(dir, []) as never,
      );
      const expected = await initializeWorkspace(dir);
      assert.deepEqual(m.getWorkspace(), expected);
      assert.equal(m.getWorkspaceError(), null);
      assert.equal(appended.length, 1);
      assert.equal(appended[0].customType, WORKSPACE_ENTRY_TYPE);
      const data = appended[0].data as { v: number; path: string; dev: number; ino: number };
      assert.equal(data.v, 1);
      assert.equal(data.path, realpathSync(dir));
      assert.equal(data.dev, expected.dev);
      assert.equal(data.ino, expected.ino);
    } finally {
      await m.dispose();
    }
  });

  it("resume recovers the ORIGINAL workspace identity, not the current cwd", async () => {
    const original = makeScratch();
    const other = makeScratch();
    const origIdentity = await initializeWorkspace(original);
    const entries = [
      customEntry({ v: 1, path: origIdentity.path, dev: origIdentity.dev, ino: origIdentity.ino }),
    ];
    const m = new SandboxManager(SERVER_SCRIPT);
    const { pi, appended } = makeMockPi();
    try {
      await establishWorkspaceIdentity(
        pi as never,
        m,
        { type: "session_start", reason: "resume" },
        makeCtx(other, entries) as never,
      );
      // The recovered identity is the ORIGINAL directory, even though the
      // session context's cwd is a different directory.
      assert.deepEqual(m.getWorkspace(), origIdentity);
      // No duplicate persistence on resume.
      assert.equal(appended.length, 0);
    } finally {
      await m.dispose();
    }
  });

  it("resume with a removed workspace fails clearly (never adopts a substitute)", async () => {
    const gone = makeScratch();
    const identity = await initializeWorkspace(gone);
    rmSync(gone, { recursive: true, force: true });
    const entries = [
      customEntry({ v: 1, path: identity.path, dev: identity.dev, ino: identity.ino }),
    ];
    const m = new SandboxManager(SERVER_SCRIPT);
    const { pi } = makeMockPi();
    try {
      await withSilencedStderr(async () => {
        await establishWorkspaceIdentity(
          pi as never,
          m,
          { type: "session_start", reason: "resume" },
          makeCtx(makeScratch(), entries) as never,
        );
      });
      assert.equal(m.getWorkspace(), null, "no workspace may be established");
      assert.match(m.getWorkspaceError()!, /no longer exists/i);
      await withSilencedStderr(async () => {
        await assert.rejects(
          m.exec("echo never-runs", makeScratch(), { onData: () => {} }),
          (err: Error) => /no longer exists/i.test(err.message),
        );
      });
    } finally {
      await m.dispose();
    }
  });

  it("resume with a REPLACED workspace (same path, new object) fails clearly", async () => {
    const dir = makeScratch();
    const identity = await initializeWorkspace(dir);
    const moved = `${dir}-moved`;
    renameSync(dir, moved);
    mkdirSync(dir); // fresh directory at the same pathname
    const entries = [
      customEntry({ v: 1, path: identity.path, dev: identity.dev, ino: identity.ino }),
    ];
    const m = new SandboxManager(SERVER_SCRIPT);
    const { pi } = makeMockPi();
    try {
      await withSilencedStderr(async () => {
        await establishWorkspaceIdentity(
          pi as never,
          m,
          { type: "session_start", reason: "resume" },
          makeCtx(makeScratch(), entries) as never,
        );
      });
      assert.equal(m.getWorkspace(), null);
      assert.match(m.getWorkspaceError()!, /replaced|different filesystem object/i);
    } finally {
      rmSync(moved, { recursive: true, force: true });
      await m.dispose();
    }
  });

  it('"new" always captures a fresh workspace, ignoring persisted entries', async () => {
    const old = makeScratch();
    const fresh = makeScratch();
    const oldIdentity = await initializeWorkspace(old);
    const entries = [
      customEntry({ v: 1, path: oldIdentity.path, dev: oldIdentity.dev, ino: oldIdentity.ino }),
    ];
    const m = new SandboxManager(SERVER_SCRIPT);
    const { pi, appended } = makeMockPi();
    try {
      await establishWorkspaceIdentity(
        pi as never,
        m,
        { type: "session_start", reason: "new" },
        makeCtx(fresh, entries) as never,
      );
      const expected = await initializeWorkspace(fresh);
      assert.deepEqual(m.getWorkspace(), expected);
      assert.equal(appended.length, 1, "the new session persists its own identity");
      assert.equal((appended[0].data as { path: string }).path, realpathSync(fresh));
    } finally {
      await m.dispose();
    }
  });

  it("reload recovers the persisted identity and re-validates it", async () => {
    const dir = makeScratch();
    const identity = await initializeWorkspace(dir);
    const entries = [
      customEntry({ v: 1, path: identity.path, dev: identity.dev, ino: identity.ino }),
    ];
    const m = new SandboxManager(SERVER_SCRIPT);
    const { pi, appended } = makeMockPi();
    try {
      await establishWorkspaceIdentity(
        pi as never,
        m,
        { type: "session_start", reason: "reload" },
        makeCtx(dir, entries) as never,
      );
      assert.deepEqual(m.getWorkspace(), identity);
      assert.equal(appended.length, 0);
    } finally {
      await m.dispose();
    }
  });

  it("legacy sessions without a persisted entry fall back to the session cwd", async () => {
    const dir = makeScratch();
    const m = new SandboxManager(SERVER_SCRIPT);
    const { pi, appended } = makeMockPi();
    try {
      await establishWorkspaceIdentity(
        pi as never,
        m,
        { type: "session_start", reason: "resume" },
        makeCtx(dir, [{ type: "custom", customType: "some-other-extension", data: {} }]) as never,
      );
      assert.deepEqual(m.getWorkspace(), await initializeWorkspace(dir));
      assert.equal(appended.length, 1, "the fallback identity is persisted for future resumes");
    } finally {
      await m.dispose();
    }
  });

  it("malformed persisted entries are ignored (fallback to fresh capture)", async () => {
    const dir = makeScratch();
    const malformed = [
      customEntry({ v: 2, path: "/nonexistent", dev: 1, ino: 2 }), // wrong version
      customEntry({ v: 1, path: "/nonexistent", dev: 1 }), // missing ino
      customEntry("not-an-object"), // garbage data
      customEntry({ v: 1, path: "relative", dev: 1, ino: 2 }), // relative path
    ];
    const m = new SandboxManager(SERVER_SCRIPT);
    const { pi, appended } = makeMockPi();
    try {
      // NOTE: the "relative path" entry passes shape validation but fails
      // filesystem validation — establishWorkspaceIdentity treats validation
      // failure as a hard error, so only shape-invalid entries can fall
      // through to a fresh capture. Verify shape fallback separately:
      const shapeOnly = malformed.filter((_, i) => i !== 3);
      await establishWorkspaceIdentity(
        pi as never,
        m,
        { type: "session_start", reason: "resume" },
        makeCtx(dir, shapeOnly) as never,
      );
      assert.deepEqual(m.getWorkspace(), await initializeWorkspace(dir));
      assert.equal(appended.length, 1);
    } finally {
      await m.dispose();
    }
  });

  it("findPersistedWorkspaceIdentity falls back to all entries when the branch lacks them", async () => {
    const dir = makeScratch();
    const identity = await initializeWorkspace(dir);
    const entry = customEntry({ v: 1, path: identity.path, dev: identity.dev, ino: identity.ino });
    // Branch empty (tree navigation moved the leaf); entry exists in the file.
    const ctx = {
      cwd: dir,
      sessionManager: {
        getBranch: () => [],
        getEntries: () => [entry],
      },
    };
    const found = findPersistedWorkspaceIdentity(ctx as never);
    assert.deepEqual(found, identity);
  });

  it("workspace identity is stable across repeated session_start dispatches", async () => {
    const dir = makeScratch();
    const entries: unknown[] = [];
    const ctx = {
      cwd: dir,
      sessionManager: {
        getBranch: () => entries,
        getEntries: () => entries,
      },
    };
    const m = new SandboxManager(SERVER_SCRIPT);
    const { pi, appended } = makeMockPi();
    try {
      await establishWorkspaceIdentity(pi as never, m, { type: "session_start", reason: "startup" }, ctx as never);
      // Simulate persistence landing in the session entries.
      entries.push(...appended.map((a) => customEntry(a.data)));
      const first = m.getWorkspace();

      // A second dispatch (e.g. a redundant event) must not move the
      // workspace or duplicate the persisted entry.
      await establishWorkspaceIdentity(pi as never, m, { type: "session_start", reason: "startup" }, ctx as never);
      assert.deepEqual(m.getWorkspace(), first);
      assert.equal(appended.length, 1);
    } finally {
      await m.dispose();
    }
  });
});

describe("workspace — extension factory wiring (mock ExtensionAPI)", () => {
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

  it("registers the bash, edit, and write tools and session lifecycle handlers", async () => {
    const { default: factory } = await import("../index.ts");
    const { pi, handlers, tools } = makeMockPi();
    factory(pi as never);
    // The factory registers three tools — the sandboxed bash tool
    // plus the workspace-guarded built-in edit/write replacements.
    assert.equal(tools.length, 3);
    const byName = new Map(tools.map((t) => [t.name as string, t]));
    assert.ok(byName.has("bash"), "bash tool registered");
    assert.ok(byName.has("edit"), "edit tool registered (replaces built-in)");
    assert.ok(byName.has("write"), "write tool registered (replaces built-in)");
    // Edit and Write run sequentially so a mixed batch never races a host-side
    // mutation; bash keeps its default (parallel) execution mode.
    assert.equal(byName.get("edit")!.executionMode, "sequential");
    assert.equal(byName.get("write")!.executionMode, "sequential");
    assert.notEqual(byName.get("bash")!.executionMode, "sequential");
    assert.ok(handlers.session_start?.length === 1, "session_start handler registered");
    assert.ok(handlers.session_shutdown?.length === 1, "session_shutdown handler registered");
  });

  it("session_start captures the workspace and session_shutdown disposes", async () => {
    const dir = makeScratch();
    const { default: factory } = await import("../index.ts");
    const { pi, handlers, appended } = makeMockPi();
    factory(pi as never);

    // Fire session_start with a mock context.
    await handlers.session_start[0]!(
      { type: "session_start", reason: "startup" },
      makeCtx(dir, []) as never,
    );
    assert.equal(appended.length, 1);
    assert.equal((appended[0].data as { path: string }).path, realpathSync(dir));

    // session_shutdown must dispose cleanly (idempotent).
    await handlers.session_shutdown[0]!({ type: "session_shutdown", reason: "quit" }, undefined as never);
    await handlers.session_shutdown[0]!({ type: "session_shutdown", reason: "quit" }, undefined as never);
  });
});

// ── 6. Real-sandbox checks (bwrap-gated) ─────────────────────────────────────

const sandboxSkips = preflightSkips.bwrap ?? preflightSkips.detach;

describe("workspace — real sandbox integration", { skip: sandboxSkips }, () => {
  let manager: InstanceType<typeof SandboxManager>;

  before(() => {
    manager = new SandboxManager(SERVER_SCRIPT);
  });

  after(async () => {
    await manager.dispose();
  });

  it("passes the workspace identity to sandbox creation; cwd changes do not alter it", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const workspace = await initializeWorkspace(projectDir);
    manager.setWorkspace(workspace);

    // First exec: creates the instance; it must carry the workspace identity.
    const out1 = collectOutput();
    const r1 = await manager.exec("echo ws-one", projectDir, { onData: out1.onData });
    assert.equal(r1.exitCode, 0);
    const instance = manager.getInstance(realpathSync(projectDir));
    assert.ok(instance, "instance should be registered");
    assert.deepEqual(instance.workspace, workspace, "instance must carry the session workspace identity");

    // Second exec: reuses the same instance; workspace unchanged.
    const countBefore = manager.getInstanceCount();
    const out2 = collectOutput();
    const r2 = await manager.exec("echo ws-two", projectDir, { onData: out2.onData });
    assert.equal(r2.exitCode, 0);
    assert.equal(manager.getInstanceCount(), countBefore, "instance must be reused");
    assert.deepEqual(manager.getWorkspace(), workspace);

    // A nested per-command cwd gets its own instance — but the SAME session
    // workspace identity: the workspace is independent of command cwd.
    const nested = join(projectDir, "nested");
    mkdirSync(nested);
    const out3 = collectOutput();
    const r3 = await manager.exec("echo ws-nested", nested, { onData: out3.onData });
    assert.equal(r3.exitCode, 0);
    const nestedInstance = manager.getInstance(realpathSync(nested));
    assert.ok(nestedInstance, "nested-cwd instance should be registered");
    assert.deepEqual(nestedInstance.workspace, workspace, "nested cwd must not alter the workspace identity");
    assert.deepEqual(manager.getWorkspace(), workspace);
  });

  it("a running sandbox is unaffected by workspace replacement; recreation is refused", async () => {
    const projectDir = makeProjectDir();
    writeConfig(projectDir);
    const workspace = await initializeWorkspace(projectDir);

    const m = new SandboxManager(SERVER_SCRIPT);
    try {
      m.setWorkspace(workspace);

      // Start a sandbox on the workspace directory.
      const out1 = collectOutput();
      const r1 = await m.exec("echo running", projectDir, { onData: out1.onData });
      assert.equal(r1.exitCode, 0);
      assert.ok(m.getInstance(realpathSync(projectDir)));

      // Replace the workspace on the host: move the original away and
      // create a fresh directory at the same pathname. The running
      // sandbox's Bubblewrap mount still refers to the ORIGINAL object,
      // so commands keep working (handled separately from recreation).
      const moved = `${projectDir}-moved`;
      renameSync(projectDir, moved);
      mkdirSync(projectDir);
      try {
        const out2 = collectOutput();
        const r2 = await m.exec("echo still-running", projectDir, { onData: out2.onData });
        assert.equal(r2.exitCode, 0, "the already-running sandbox must keep working");
        assert.match(out2.chunks.join(""), /still-running/);

        // Now force sandbox RECREATION (config policy change). The manager
        // must refuse: the configured workspace no longer identifies the
        // originally established object. It must never silently mount the
        // replacement directory.
        writeConfig(projectDir, [{ type: "tmpfs", target: "/scratch" }]);
        const out3 = collectOutput();
        await assert.rejects(
          m.exec("echo must-not-run", projectDir, { onData: out3.onData }),
          (err: Error) =>
            err instanceof WorkspaceError &&
            err.code === "invalidated" &&
            /replaced|different filesystem object/i.test(err.message),
        );
        assert.equal(out3.chunks.join(""), "", "no output may be produced by the refused sandbox");
        // The stale instance is still registered (recreation never started);
        // it will be replaced once the workspace is valid again.
        assert.equal(m.getInstanceCount(), 1);
      } finally {
        rmSync(moved, { recursive: true, force: true });
      }
    } finally {
      await m.dispose();
    }
  });
});

// ── Cleanup ──────────────────────────────────────────────────────────────────

after(async () => {
  for (const dir of [...scratchDirs, ...projectDirs, CONFIG_HOME]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});
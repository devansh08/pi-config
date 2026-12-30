/**
 * Unit tests for the shared workspace path validator.
 *
 * These exercise workspace/path-validation.ts directly: lexical containment,
 * existing-target resolution, new-target resolution, symlink handling, nested
 * mount-target shadowing, and the workspace identity gate. No Bubblewrap is
 * involved — this is pure host-side path logic.
 */

import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  realpathSync,
  statSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  validateTargetPath,
  validateToolPath,
  isWithin,
  normalizeAbs,
  WorkspacePathError,
  type WorkspaceToolContext,
} from "../workspace/path-validation.ts";
import type { WorkspaceIdentity } from "../workspace/identity.ts";

// ── Helpers ──────────────────────────────────────────────────────────────────

const created: string[] = [];

/** A fresh canonical workspace directory (outside any sandbox /tmp concern). */
function makeWorkspace(): { dir: string; identity: WorkspaceIdentity } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-pv-ws-")));
  created.push(dir);
  const st = statSync(dir);
  return { dir, identity: { path: dir, dev: st.dev, ino: st.ino } };
}

function stubContext(opts: {
  workspace?: WorkspaceIdentity | null;
  error?: string | null;
  mounts?: string[];
}): WorkspaceToolContext {
  return {
    getWorkspace: () => opts.workspace ?? null,
    getWorkspaceError: () => opts.error ?? null,
    getProtectedMountTargets: async () => opts.mounts ?? [],
  };
}

/** Rejects with a WorkspacePathError whose code matches, else fails the test. */
async function assertRejected(
  fn: () => Promise<unknown>,
  code: WorkspacePathError["code"],
): Promise<WorkspacePathError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof WorkspacePathError, `expected WorkspacePathError, got ${String(err)}`);
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    // Crucially: never ENOENT, so Edit cannot mistake it for "try another spelling".
    assert.notEqual((err as NodeJS.ErrnoException).code, "ENOENT");
    return err;
  }
  assert.fail(`expected rejection with code ${code}, but the call resolved`);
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

// ── Containment helpers ──────────────────────────────────────────────────────

describe("path validation — containment helpers", () => {
  it("isWithin is component-aware, not a string prefix", () => {
    assert.equal(isWithin("/project-a", "/project-a"), true);
    assert.equal(isWithin("/project-a", "/project-a/src"), true);
    assert.equal(isWithin("/project-a", "/project-a/src/main.go"), true);
    // Sibling with a shared prefix is NOT contained.
    assert.equal(isWithin("/project-a", "/project-a-evil"), false);
    assert.equal(isWithin("/project-a", "/project-a-evil/file.txt"), false);
    assert.equal(isWithin("/project-a", "/project-b/main.go"), false);
    assert.equal(isWithin("/project-a", "/etc/hosts"), false);
    // Root contains everything absolute.
    assert.equal(isWithin("/", "/etc/hosts"), true);
  });

  it("normalizeAbs collapses redundant slashes and trailing slashes", () => {
    assert.equal(normalizeAbs("/a//b/"), "/a/b");
    assert.equal(normalizeAbs("/a/b/c"), "/a/b/c");
    assert.equal(normalizeAbs("/"), "/");
  });
});

// ── Existing targets ─────────────────────────────────────────────────────────

describe("path validation — existing targets", () => {
  it("allows the workspace root itself", async () => {
    const { dir, identity } = makeWorkspace();
    const res = await validateTargetPath(dir, identity, []);
    assert.equal(res.canonical, dir);
  });

  it("allows existing files within the workspace", async () => {
    const { dir, identity } = makeWorkspace();
    const f = join(dir, "main.go");
    writeFileSync(f, "package main\n");
    const res = await validateTargetPath(f, identity, []);
    assert.equal(res.canonical, f);
  });

  it("allows nested directories and files", async () => {
    const { dir, identity } = makeWorkspace();
    mkdirSync(join(dir, "src", "deep"), { recursive: true });
    const f = join(dir, "src", "deep", "x.txt");
    writeFileSync(f, "x");
    const res = await validateTargetPath(f, identity, []);
    assert.equal(res.canonical, f);
  });

  it("rejects paths outside the workspace", async () => {
    const { dir, identity } = makeWorkspace();
    await assertRejected(
      () => validateTargetPath("/etc/hosts", identity, []),
      "outside-workspace",
    );
    void dir;
  });

  it("rejects a sibling directory with a similar prefix", async () => {
    const { dir, identity } = makeWorkspace();
    const evil = dir + "-evil";
    mkdirSync(evil, { recursive: true });
    created.push(evil);
    const f = join(evil, "file.txt");
    writeFileSync(f, "x");
    try {
      await assertRejected(() => validateTargetPath(f, identity, []), "outside-workspace");
    } finally {
      rmSync(evil, { recursive: true, force: true });
    }
  });

  it("normalizes and allows a '..' path that stays inside the workspace", async () => {
    const { dir, identity } = makeWorkspace();
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "main.go"), "x");
    // /src/../main.go normalizes to /main.go (inside).
    const res = await validateTargetPath(join(dir, "src", "..", "main.go"), identity, []);
    assert.equal(res.canonical, join(dir, "main.go"));
  });

  it("rejects a '..' path that escapes the workspace", async () => {
    const { dir, identity } = makeWorkspace();
    // /dir/../../etc/hosts normalizes to /etc/hosts (outside).
    await assertRejected(
      () => validateTargetPath(join(dir, "..", "..", "etc", "hosts"), identity, []),
      "outside-workspace",
    );
  });

  it("rejects a relative path (contract violation)", async () => {
    const { identity } = makeWorkspace();
    await assertRejected(() => validateTargetPath("relative/file.txt", identity, []), "not-absolute");
  });
});

// ── Symlinks ─────────────────────────────────────────────────────────────────

describe("path validation — symlinks", () => {
  it("allows a symlink pointing inside the workspace", async () => {
    const { dir, identity } = makeWorkspace();
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "target.txt"), "content");
    const link = join(dir, "link.txt");
    symlinkSync(join(dir, "sub", "target.txt"), link);
    const res = await validateTargetPath(link, identity, []);
    assert.equal(res.canonical, join(dir, "sub", "target.txt"));
  });

  it("rejects a symlink pointing outside the workspace", async () => {
    const { dir, identity } = makeWorkspace();
    const outside = join(tmpdir(), "pi-pv-outside-" + Date.now());
    writeFileSync(outside, "secret");
    created.push(outside);
    const link = join(dir, "escape.txt");
    symlinkSync(outside, link);
    await assertRejected(() => validateTargetPath(link, identity, []), "symlink-escape");
  });

  it("rejects an intermediate symlink that escapes the workspace", async () => {
    const { dir, identity } = makeWorkspace();
    const outside = join(tmpdir(), "pi-pv-outdir-" + Date.now());
    mkdirSync(outside);
    created.push(outside);
    const link = join(dir, "outlink");
    symlinkSync(outside, link);
    // link/file is lexically inside but resolves outside.
    await assertRejected(() => validateTargetPath(join(link, "file.txt"), identity, []), "symlink-escape");
  });

  it("allows an intermediate symlink that stays inside the workspace", async () => {
    const { dir, identity } = makeWorkspace();
    mkdirSync(join(dir, "sub"));
    const link = join(dir, "sublink");
    symlinkSync(join(dir, "sub"), link);
    writeFileSync(join(dir, "sub", "f.txt"), "x");
    const res = await validateTargetPath(join(link, "f.txt"), identity, []);
    assert.equal(res.canonical, join(dir, "sub", "f.txt"));
  });

  it("rejects a dangling symlink", async () => {
    const { dir, identity } = makeWorkspace();
    const link = join(dir, "dangling.txt");
    symlinkSync(join(dir, "does-not-exist"), link);
    await assertRejected(() => validateTargetPath(link, identity, []), "dangling-symlink");
  });

  it("rejects a symlink loop", async () => {
    const { dir, identity } = makeWorkspace();
    const a = join(dir, "a");
    const b = join(dir, "b");
    symlinkSync(b, a);
    symlinkSync(a, b);
    await assertRejected(() => validateTargetPath(a, identity, []), "symlink-loop");
  });

  it("rejects a symlink replacing an existing directory component (escape)", async () => {
    const { dir, identity } = makeWorkspace();
    const outside = join(tmpdir(), "pi-pv-replace-" + Date.now());
    mkdirSync(outside);
    created.push(outside);
    // dir/real is a dir; replace a path component with a symlink to outside.
    const real = join(dir, "real");
    mkdirSync(real);
    const swap = join(dir, "swap");
    symlinkSync(outside, swap);
    // Target through the symlinked component resolves outside.
    await assertRejected(() => validateTargetPath(join(swap, "x"), identity, []), "symlink-escape");
    void real;
  });
});

// ── New targets (Write) ──────────────────────────────────────────────────────

describe("path validation — new targets", () => {
  it("allows a new file in the workspace root", async () => {
    const { dir, identity } = makeWorkspace();
    const res = await validateTargetPath(join(dir, "newfile.txt"), identity, []);
    assert.equal(res.canonical, join(dir, "newfile.txt"));
    assert.equal(existsSync(join(dir, "newfile.txt")), false);
  });

  it("allows a new file in an existing subdirectory", async () => {
    const { dir, identity } = makeWorkspace();
    mkdirSync(join(dir, "sub"));
    const res = await validateTargetPath(join(dir, "sub", "new.txt"), identity, []);
    assert.equal(res.canonical, join(dir, "sub", "new.txt"));
  });

  it("allows a new file in a new nested directory", async () => {
    const { dir, identity } = makeWorkspace();
    const res = await validateTargetPath(join(dir, "a", "b", "c", "file.txt"), identity, []);
    assert.equal(res.canonical, join(dir, "a", "b", "c", "file.txt"));
  });

  it("allows recursively creating new directories (parent validation)", async () => {
    const { dir, identity } = makeWorkspace();
    // Write's mkdir is given the directory; validate it like a new target.
    const res = await validateTargetPath(join(dir, "x", "y"), identity, []);
    assert.equal(res.canonical, join(dir, "x", "y"));
  });

  it("rejects a new file whose parent is outside the workspace", async () => {
    const { dir, identity } = makeWorkspace();
    const outside = join(tmpdir(), "pi-pv-newparent-" + Date.now());
    mkdirSync(outside);
    created.push(outside);
    await assertRejected(() => validateTargetPath(join(outside, "new.txt"), identity, []), "outside-workspace");
    void dir;
  });

  it("rejects a new file whose parent component is an escaping symlink", async () => {
    const { dir, identity } = makeWorkspace();
    const outside = join(tmpdir(), "pi-pv-escparent-" + Date.now());
    mkdirSync(outside);
    created.push(outside);
    const link = join(dir, "outlink");
    symlinkSync(outside, link);
    // link/new.txt: parent (link) resolves outside → reject.
    await assertRejected(() => validateTargetPath(join(link, "new.txt"), identity, []), "symlink-escape");
  });

  it("rejects a new file under a dangling symlink parent", async () => {
    const { dir, identity } = makeWorkspace();
    const link = join(dir, "dangle");
    symlinkSync(join(dir, "nope"), link);
    // The parent component 'dangle' is a dangling symlink → reject.
    await assertRejected(() => validateTargetPath(join(link, "file.txt"), identity, []), "dangling-symlink");
  });
});

// ── Nested mount shadowing ───────────────────────────────────────────────────

describe("path validation — nested mount targets", () => {
  it("rejects a file beneath a nested read-only bind destination", async () => {
    const { dir, identity } = makeWorkspace();
    const mountDest = join(dir, "external");
    mkdirSync(mountDest);
    const f = join(mountDest, "file.txt");
    writeFileSync(f, "x");
    await assertRejected(
      () => validateTargetPath(f, identity, [mountDest]),
      "mount-shadowed",
    );
  });

  it("rejects the nested mount destination directory itself", async () => {
    const { dir, identity } = makeWorkspace();
    const mountDest = join(dir, "external");
    mkdirSync(mountDest);
    await assertRejected(() => validateTargetPath(mountDest, identity, [mountDest]), "mount-shadowed");
  });

  it("rejects a file beneath a nested tmpfs destination", async () => {
    const { dir, identity } = makeWorkspace();
    const mountDest = join(dir, "tmpmount");
    mkdirSync(mountDest);
    await assertRejected(
      () => validateTargetPath(join(mountDest, "data"), identity, [mountDest]),
      "mount-shadowed",
    );
  });

  it("allows a path adjacent to a nested mount with a similar prefix", async () => {
    const { dir, identity } = makeWorkspace();
    const mountDest = join(dir, "external");
    mkdirSync(mountDest);
    // 'external2' shares the prefix but is a different component — allowed.
    const sibling = join(dir, "external2");
    mkdirSync(sibling);
    const f = join(sibling, "file.txt");
    writeFileSync(f, "x");
    const res = await validateTargetPath(f, identity, [mountDest]);
    assert.equal(res.canonical, f);
  });

  it("rejects a symlink that resolves into a nested mount target", async () => {
    const { dir, identity } = makeWorkspace();
    const mountDest = join(dir, "external");
    mkdirSync(mountDest);
    writeFileSync(join(mountDest, "file.txt"), "x");
    const link = join(dir, "link");
    symlinkSync(mountDest, link);
    // Lexically inside and not under the mount, but canonical lands under it.
    await assertRejected(() => validateTargetPath(join(link, "file.txt"), identity, [mountDest]), "mount-shadowed");
  });

  it("allows workspace files when no mounts are configured", async () => {
    const { dir, identity } = makeWorkspace();
    writeFileSync(join(dir, "f.txt"), "x");
    const res = await validateTargetPath(join(dir, "f.txt"), identity, []);
    assert.equal(res.canonical, join(dir, "f.txt"));
  });
});

// ── Workspace identity gate ──────────────────────────────────────────────────

describe("path validation — workspace identity gate", () => {
  it("allows a valid path through validateToolPath", async () => {
    const { dir, identity } = makeWorkspace();
    const f = join(dir, "f.txt");
    writeFileSync(f, "x");
    await validateToolPath(f, "edit (write)", stubContext({ workspace: identity }));
  });

  it("fails closed when no workspace is established", async () => {
    const f = "/tmp/anything";
    await assertRejected(
      () => validateToolPath(f, "write (writeFile)", stubContext({ workspace: null })),
      "workspace-unavailable",
    );
  });

  it("fails closed when workspace initialization failed", async () => {
    const { identity } = makeWorkspace();
    await assertRejected(
      () => validateToolPath(join(identity.path, "f"), "edit (access)", stubContext({ workspace: identity, error: "boom" })),
      "workspace-unavailable",
    );
  });

  it("fails closed when the workspace was removed", async () => {
    const { dir, identity } = makeWorkspace();
    rmSync(dir, { recursive: true, force: true });
    const idx = created.indexOf(dir);
    if (idx >= 0) created.splice(idx, 1);
    await assertRejected(
      () => validateToolPath(join(dir, "f.txt"), "edit (write)", stubContext({ workspace: identity })),
      "workspace-unavailable",
    );
  });

  it("fails closed when the workspace was replaced (dev/ino change)", async () => {
    const { dir, identity } = makeWorkspace();
    const f = join(dir, "f.txt");
    writeFileSync(f, "x");
    // Sanity: valid before replacement.
    await validateToolPath(f, "edit (write)", stubContext({ workspace: identity }));
    // Replace the directory at the same path (new inode).
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    const idx = created.indexOf(dir);
    if (idx >= 0) created.splice(idx, 1);
    await assertRejected(
      () => validateToolPath(f, "edit (write)", stubContext({ workspace: identity })),
      "workspace-unavailable",
    );
  });

  it("re-validates on each call: a path valid before a workspace swap is refused after", async () => {
    const { dir, identity } = makeWorkspace();
    const f = join(dir, "f.txt");
    writeFileSync(f, "x");
    const ctx = stubContext({ workspace: identity });
    await validateToolPath(f, "edit (access)", ctx);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    const idx = created.indexOf(dir);
    if (idx >= 0) created.splice(idx, 1);
    await assertRejected(() => validateToolPath(f, "edit (write)", ctx), "workspace-unavailable");
  });
});
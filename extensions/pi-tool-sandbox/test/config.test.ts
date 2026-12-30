/**
 * Tests for configuration path handling and filename derivation.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { projectConfigFilename, projectConfigPath, getConfigRoot } from "../config/config.ts";
import { normalizeMountPath, validateMount } from "../config/schema.ts";
import type { SandboxMount } from "../config/schema.ts";

describe("projectConfigFilename", () => {
  it("produces deterministic output for the same path", () => {
    const p1 = projectConfigFilename("/home/user/my-project");
    const p2 = projectConfigFilename("/home/user/my-project");
    assert.equal(p1, p2);
  });

  it("includes a hash suffix to avoid collisions", () => {
    const p1 = projectConfigFilename("/home/alice/work/project-a");
    const p2 = projectConfigFilename("/home/bob/work/project-a");
    // Same slug but different hashes
    assert.notEqual(p1, p2);
  });

  it("sanitizes non-alphanumeric characters in slug", () => {
    const filename = projectConfigFilename("/home/user/My_Project (v2)");
    // Slug is sanitized to lowercase alphanumeric + hyphens; hash is 12 hex chars
    assert.match(filename, /^[a-z0-9]+(-[a-z0-9]+)*-[a-f0-9]{12}\.json$/);
  });

  it("does not use slash-to-underscore encoding alone", () => {
    const p1 = projectConfigFilename("/home/alice/work/project-a");
    const p2 = projectConfigFilename("/home/bob/work/project-a");
    // These would collide with simple underscore replacement but not with hash
    assert.notEqual(p1, p2);
  });
});

describe("projectConfigPath", () => {
  it("returns a path under the config root", () => {
    const cfgPath = projectConfigPath("/home/user/project");
    assert.ok(cfgPath.startsWith(getConfigRoot()));
    assert.ok(cfgPath.endsWith(".json"));
  });
});

describe("normalizeMountPath", () => {
  it("accepts valid absolute paths", () => {
    assert.equal(normalizeMountPath("/usr/bin"), "/usr/bin");
    assert.equal(normalizeMountPath("/tmp"), "/tmp");
  });

  it("rejects relative paths", () => {
    assert.equal(normalizeMountPath("usr/bin"), null);
    assert.equal(normalizeMountPath("./relative"), null);
  });

  it("rejects paths with traversal", () => {
    assert.equal(normalizeMountPath("/usr/../etc"), null);
    assert.equal(normalizeMountPath("/a/b/../../c"), null);
  });
});

describe("validateMount", () => {
  it("accepts valid ro-bind mount", () => {
    const mount: SandboxMount = { type: "ro-bind", source: "/usr/bin", target: "/usr/bin" };
    assert.equal(validateMount(mount), null);
  });

  it("rejects ro-bind with root source", () => {
    const mount: SandboxMount = { type: "ro-bind", source: "/", target: "/usr" };
    assert.ok(typeof validateMount(mount) === "string");
  });

  it("rejects ro-bind with root target", () => {
    const mount: SandboxMount = { type: "ro-bind", source: "/usr/bin", target: "/" };
    assert.ok(typeof validateMount(mount) === "string");
  });

  it("accepts session-tmp for /tmp only", () => {
    const mount: SandboxMount = { type: "session-tmp", target: "/tmp" };
    assert.equal(validateMount(mount), null);
  });

  it("rejects session-tmp for non-tmp targets", () => {
    const mount: SandboxMount = { type: "session-tmp", target: "/var/tmp" };
    assert.ok(typeof validateMount(mount) === "string");
  });

  it("accepts tmpfs mount", () => {
    const mount: SandboxMount = { type: "tmpfs", target: "/cache" };
    assert.equal(validateMount(mount), null);
  });
});

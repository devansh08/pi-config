import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { realpath, lstat, stat, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import type { SandboxConfig } from "./schema.ts";
import { validateConfig } from "./schema.ts";

// ── Config directory ─────────────────────────────────────────────────────────

const CONFIG_ROOT = join(
  process.env.XDG_CONFIG_HOME || join(process.env.HOME ?? "/tmp", ".config"),
  "pi",
  "tool-sandbox",
  "projects",
);

/** Ensure the config root directory exists with restrictive permissions */
async function ensureConfigRoot(): Promise<void> {
  if (!existsSync(CONFIG_ROOT)) {
    mkdirSync(CONFIG_ROOT, { recursive: true, mode: 0o700 });
  }
}

// ── Project identity / filename ──────────────────────────────────────────────

/**
 * Derive a config filename from the canonical project path.
 * Format: <slug>-<sha256_prefix>.json
 * The slug is the last path component, sanitized to [a-z0-9-].
 */
export function projectConfigFilename(canonicalPath: string): string {
  const base = canonicalPath.split("/").filter(Boolean).pop() ?? "unknown";
  // Sanitize slug: lowercase, keep alphanumeric and hyphens, truncate
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "unknown";
  const hash = createHash("sha256").update(canonicalPath).digest("hex").slice(0, 12);
  return `${slug}-${hash}.json`;
}

export function projectConfigPath(canonicalPath: string): string {
  return join(CONFIG_ROOT, projectConfigFilename(canonicalPath));
}

// ── Read and validate config ─────────────────────────────────────────────────

/**
 * Discriminator for config read failures.
 *  - "missing": the config file does not exist (caller may auto-generate)
 *  - "invalid": the file exists but could not be read, parsed, or validated
 *    (callers must fail closed and never silently overwrite it)
 */
export type ConfigReadErrorCode = "missing" | "invalid";

/**
 * Read a project config file. Returns the parsed SandboxConfig or an error.
 * Fails closed if the file does not exist.
 *
 * The `code` field distinguishes a missing config (auto-generation may be
 * appropriate) from an existing-but-invalid config (must be reported to the
 * user, e.g. a legacy config containing `pid: false`).
 */
export async function readProjectConfig(
  canonicalPath: string,
): Promise<SandboxConfig | { error: string; code: ConfigReadErrorCode }> {
  const cfgPath = projectConfigPath(canonicalPath);

  if (!existsSync(cfgPath)) {
    return {
      code: "missing" as const,
      error: [
        `No sandbox config found for: ${canonicalPath}`,
        `Expected config at: ${cfgPath}`,
        "A default config is generated automatically for this project on first run.",
      ].join("\n"),
    };
  }

  // Ownership/type verification — reject symlinked configs, non-regular
  // files, and configs not owned by the current user. A symlinked config
  // could redirect the mount policy to an attacker-chosen file, and
  // access(F_OK) alone does not catch any of these (a previous comment
  // here claimed this check existed; it is now actually implemented).
  // Checked BEFORE reading so a hostile target is never parsed.
  let lst;
  try {
    lst = await lstat(cfgPath);
  } catch {
    return { code: "invalid", error: `Config file not accessible: ${cfgPath}` };
  }
  if (lst.isSymbolicLink()) {
    return {
      code: "invalid",
      error: `Config file must be a regular file, not a symlink: ${cfgPath}`,
    };
  }
  if (!lst.isFile()) {
    return { code: "invalid", error: `Config path is not a regular file: ${cfgPath}` };
  }
  if (
    typeof lst.uid === "number" &&
    typeof process.getuid === "function" &&
    lst.uid !== process.getuid()
  ) {
    return {
      code: "invalid",
      error: `Config file is not owned by the current user: ${cfgPath}`,
    };
  }

  let raw: string;
  try {
    raw = readFileSync(cfgPath, "utf-8");
  } catch (err) {
    return { code: "invalid", error: `Failed to read config: ${(err as Error).message}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { code: "invalid", error: `Invalid JSON in config: ${cfgPath}` };
  }

  const validationError = validateConfig(parsed);
  if (typeof validationError === "string") {
    return { code: "invalid", error: `Config validation failed: ${validationError}` };
  }

  return parsed as SandboxConfig;
}

// ── Write config atomically (for future use) ─────────────────────────────────

export async function writeProjectConfigAtomic(
  canonicalPath: string,
  config: SandboxConfig,
): Promise<void> {
  await ensureConfigRoot();
  const cfgPath = projectConfigPath(canonicalPath);
  const tmpPath = cfgPath + `.tmp.${Date.now()}`;
  await writeFile(tmpPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  await rename(tmpPath, cfgPath);
}

// ── Canonical path resolution ────────────────────────────────────────────────

/**
 * Resolve the current working directory to a canonical absolute path.
 * Returns null if the path does not exist or cannot be resolved.
 */
export async function resolveCanonicalPath(path: string): Promise<string | null> {
  try {
    const resolved = await realpath(path);
    // Must be a DIRECTORY (it is the sandbox --chdir target). Checking
    // R_OK|X_OK alone let a regular file through, which failed later with a
    // cryptic bwrap error; verify the directory type explicitly.
    const st = await stat(resolved);
    if (!st.isDirectory()) return null;
    return resolved;
  } catch {
    return null;
  }
}

// ── Config directory accessor (for tests / diagnostics) ───────────────────────

export function getConfigRoot(): string {
  return CONFIG_ROOT;
}

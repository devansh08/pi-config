/**
 * Strict TypeScript schema for the sandbox project configuration.
 * No shell fragments, no arbitrary Bubblewrap flags — only validated fields.
 */

import { realpathSync } from "node:fs";

// ── Mount types ──────────────────────────────────────────────────────────────

export interface RoBindMount {
  type: "ro-bind";
  /** Absolute host path that must exist */
  source: string;
  /** Absolute sandbox destination (must not be "/") */
  target: string;
}

export interface SessionTmpMount {
  type: "session-tmp";
  /** Only "/tmp" is accepted in V1 */
  target: string;
}

export interface TmpfsMount {
  type: "tmpfs";
  target: string;
  /** Size in bytes; optional, defaults to kernel default */
  size?: number;
}

export type SandboxMount = RoBindMount | SessionTmpMount | TmpfsMount;

// ── Namespace settings ───────────────────────────────────────────────────────

export interface NamespaceSettings {
  user: boolean;
  ipc: boolean;
  uts: boolean;
  net?: boolean; // false or omitted means unshare network (V1 default)
}

/**
 * Namespace settings as they may appear in a config file.
 *
 * `pid` is a legacy field from configs generated before PID namespace
 * isolation became unconditional. It is no longer part of the public
 * {@link NamespaceSettings} interface:
 *  - absent: accepted (current format)
 *  - true:   accepted as a redundant legacy setting
 *  - false:  rejected — PID isolation cannot be disabled
 *
 * Runtime validation of this field lives in {@link validateConfig}.
 */
export type LegacyNamespaceSettings = NamespaceSettings & { pid?: boolean };

// ── Top-level config ────────────────────────────────────────────────────────

export interface SandboxConfig {
  version: 1;
  mounts: SandboxMount[];
  network: false; // V1 always disables network
  namespaces: NamespaceSettings;
}

// ── Validation helpers ───────────────────────────────────────────────────────

/** Absolute path must start with "/" and contain no NUL or ".." components */
function isValidAbsoluteTarget(p: string): boolean {
  if (p !== "/" && !p.startsWith("/")) return false;
  if (p.includes("..") || p.includes("\0")) return false;
  return true;
}

/** Normalize a path and verify it is absolute with no traversal */
export function normalizeMountPath(p: string): string | null {
  if (!p || !isValidAbsoluteTarget(p)) return null;
  // Collapse redundant slashes but keep leading slash
  const parts = p.split("/").filter(Boolean);
  for (const part of parts) {
    if (part === ".." || part.includes("\0")) return null;
  }
  return "/" + parts.join("/");
}

// ── Mount source denylist (enforced security policy) ────────────────────────

/**
 * Host paths that must NEVER be exposed to the sandbox, regardless of
 * configuration. The README's "security properties" are enforced policy here,
 * not merely descriptions of the default template:
 *
 *   /      — the entire host root
 *   /proc  — host process information (cmdline, environ, fd tables, pidfds)
 *   /run   — host runtime state, including Unix sockets
 *   /sys   — host kernel interface
 *   /dev   — host devices (bwrap's own --dev /dev already provides a
 *            minimal private /dev inside the sandbox)
 *
 * A read-only mount is NOT sufficient protection for these: filesystem write
 * protection says nothing about IPC — a mounted Unix socket remains fully
 * usable via connect(), and /proc exposes far more than regular files.
 *
 * `/home` is deliberately NOT denied: exposing selected directories such as
 * ~/bin is a supported, intended use case.
 */
export const DENIED_MOUNT_SOURCES: readonly string[] = ["/", "/proc", "/run", "/sys", "/dev"];

/**
 * True when a ro-bind source must never be mounted. Sources are compared
 * after canonicalization: lexically normalized first (traversal components
 * are already rejected by the caller), then resolved through symlinks where
 * the path exists — so alias tricks like `/tmp/proc -> /proc` cannot slip
 * past the denylist. A path that does not exist falls back to its lexical
 * form (validateMountSources rejects non-existent sources at startup
 * anyway). Subpaths of a denied directory (e.g. /proc/sys, /dev/shm) are
 * denied as well; only `/` itself is special-cased by the lexical check.
 */
export function isDeniedMountSource(source: string): boolean {
  let canonical = normalizeMountPath(source) ?? source;
  try {
    canonical = realpathSync(canonical);
  } catch {
    // Path does not exist: keep the normalized lexical form.
  }
  for (const denied of DENIED_MOUNT_SOURCES) {
    if (canonical === denied) return true;
    if (denied !== "/" && canonical.startsWith(denied + "/")) return true;
  }
  return false;
}

export function validateMount(m: SandboxMount): string | null {
  // Target must be absolute and not root
  const target = normalizeMountPath(m.target);
  if (!target) return `invalid mount target: ${m.target}`;
  if (target === "/") return "mount target cannot be '/'";

  switch (m.type) {
    case "ro-bind": {
      const source = m.source;
      if (!source || source === "/") return "ro-bind source must be a non-root absolute path";
      if (source.includes("..") || source.includes("\0")) return "ro-bind source contains traversal";
      // Enforced security policy: protected host paths are never mountable,
      // even read-only (see DENIED_MOUNT_SOURCES).
      if (isDeniedMountSource(source)) {
        return `ro-bind source is a protected host path and can never be mounted (denied: ${DENIED_MOUNT_SOURCES.join(", ")}): ${source}`;
      }
      break;
    }
    case "session-tmp": {
      if (m.target !== "/tmp") return "session-tmp is only allowed for target '/tmp'";
      break;
    }
    case "tmpfs": {
      // OK — size is optional
      break;
    }
  }
  return null;
}

export function validateConfig(cfg: unknown): string | null {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    return "config must be a JSON object";
  }

  const obj = cfg as Record<string, unknown>;

  // version
  if (obj.version !== 1) return `unsupported config version: ${obj.version}`;

  // mounts
  if (!Array.isArray(obj.mounts)) return "mounts must be an array";
  for (const m of obj.mounts) {
    if (!m || typeof m !== "object" || !m.type) return "each mount must have a 'type' field";
    const err = validateMount(m as SandboxMount);
    if (err) return `mount validation failed: ${err}`;
  }

  // Check for duplicate targets
  const targets = new Set<string>();
  for (const m of obj.mounts as SandboxMount[]) {
    if (targets.has(m.target)) return `duplicate mount target: ${m.target}`;
    targets.add(m.target);
  }

  // network — V1 must be false
  if (obj.network !== false) return "network must be false in V1";

  // namespaces
  if (!obj.namespaces || typeof obj.namespaces !== "object" || Array.isArray(obj.namespaces)) {
    return "namespaces must be an object";
  }
  const ns = obj.namespaces as Record<string, unknown>;
  for (const key of ["user", "ipc", "uts"]) {
    if (typeof ns[key] !== "boolean") return `namespaces.${key} must be boolean`;
  }

  // Legacy `pid` setting — PID namespace isolation is now unconditional and
  // no longer configurable. Backward-compatibility rules:
  //   absent → accepted; true → accepted (redundant legacy);
  //   false → rejected with an explanatory error; anything else → invalid.
  if ("pid" in ns) {
    if (ns.pid === false) {
      return (
        'namespaces.pid cannot be false: PID namespace isolation is mandatory and can no longer '
        + 'be disabled through project configuration. Remove the "pid": false entry from your config.'
      );
    }
    if (typeof ns.pid !== "boolean") {
      return `namespaces.pid must be boolean`;
    }
    // pid === true — redundant legacy setting, accepted for backward compatibility.
  }

  // Reject unsupported mount types silently — only known types are allowed
  const knownTypes = new Set(["ro-bind", "session-tmp", "tmpfs"]);
  for (const m of obj.mounts as SandboxMount[]) {
    if (!knownTypes.has(m.type)) return `unsupported mount type: ${m.type}`;
  }

  // Reject writable bind mounts in V1
  for (const m of obj.mounts as SandboxMount[]) {
    if (m.type === "bind" || m.type === "dev-bind") {
      return `writable host bind (${m.type}) is not allowed in V1`;
    }
  }

  // Reject proc mount in V1
  for (const m of obj.mounts as SandboxMount[]) {
    if (m.type === "proc") {
      return "proc mount type is not enabled in V1";
    }
  }

  return null; // valid
}

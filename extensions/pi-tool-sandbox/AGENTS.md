# AGENTS.md — Guidance for Agents Working on pi-tool-sandbox

> **Maintenance rule (mandatory):** Every agent making a change to this
> extension MUST update this file in the same change if the architecture,
> file layout, protocol, security policy, config format, testing workflow, or
> project status changes. Treat this file as part of the deliverable.

## What this project is

A Pi extension (`~/.pi/agent/extensions/pi-tool-sandbox/`) that replaces Pi's
built-in bash tool execution with commands run inside a **persistent
Bubblewrap sandbox**. One sandbox per project, alive across bash calls.
Details for end users live in `README.md`.

## Current status

- **Implemented and working:** persistent sandbox, read-only configured mounts
  plus a dedicated read/write session workspace bind, no network, mandatory
  PID namespace isolation, mandatory seccomp
  signal-isolation filter (protects the in-sandbox Node server and PID 1
  from being signalled by commands), mandatory per-command command-isolation
  filter (denies `setsid`/`setpgid` for Bash and descendants via the native
  command launcher), real command cancellation over a JSONL protocol
  (SIGTERM → 3 s grace → SIGKILL to the command's process group),
  process-group cleanup on normal completion (when the Bash leader exits,
  remaining group members are terminated through the same shared idempotent
  SIGTERM/SIGKILL mechanism used by cancellation; the leader's exit code is
  preserved; the request completes only after cleanup reaches a terminal
  condition), config-driven mount policy with safe reload, fail-closed
  execution, fixed session workspace identity (see below).
- **Session workspace identity:** every Pi session captures
  the directory it started in as a fixed **workspace identity** (canonical
  absolute path + filesystem dev/inode), established once at `session_start`
  and immutable for the session — bash `cd`, per-command cwd, and nested tool
  invocations never move it. Identity validation (existence, directory type,
  accessibility, host-process writability, symlink canonicalization) fails
  closed with actionable errors; a removed or replaced workspace (detected
  via dev/inode or path re-resolution) is never silently substituted.
  Sandboxes record the workspace identity they were created for; reuse
  requires it to match (config-hash/generation semantics and the JSONL
  protocol are unchanged). Resumption recovers the identity from a session
  custom entry (`pi.appendEntry`, customType
  `pi-tool-sandbox-workspace`) and re-validates it; `reason: "new"` always
  captures fresh. A running sandbox is unaffected by host-side workspace
  replacement (its mount refers to the original object); recreation is
  gated by re-validation. **The workspace was initially mounted read-only; the writable workspace bind
  and the host-side Edit/Write tool wrapping were added subsequently (both
  see below).** New modules: `workspace/identity.ts` (identity
  type, `initializeWorkspace`, `validateWorkspaceIdentity`, equality),
  `workspace/session.ts` (session_start capture/recovery/persistence).
  Tests: `test/workspace.test.ts`.
- **Writable workspace mount:** the session workspace is
  mounted into the sandbox as a dedicated **read/write bind** — the only
  automatically granted read/write host-directory mount — generated from the
  session workspace identity (never from a per-command cwd, `projectPath`, or
  a user-configurable mount entry; there is deliberately NO general-purpose
  read/write bind type). Parent directories are protected with a synthetic
  scaffold under a read-only tmpfs at the shallowest synthetic ancestor,
  remounted read-only (`--remount-ro`) AFTER the workspace bind is stacked on
  top. Empirically (bubblewrap 0.13.1) `--chmod` is insufficient: bwrap's
  synthetic dirs are owned by the mapped uid and can be `chmod u+w`'d from
  inside, after which the workspace parent could be renamed — a read-only
  mount cannot be reverted, and host-backed paths are never chmod'ed/remounted
  because that mutates host inodes. The workspace root is a mount point, so it
  cannot be renamed/removed from inside (`mv`/`rmdir` → EBUSY). A legacy
  ro-bind with source==target==workspace.path is recognized as the legacy
  project self-bind and omitted; any other mount targeting the workspace root,
  a non-`ro-bind` covering a strict workspace ancestor, or a nested mount whose
  destination is missing inside the workspace all fail startup closed (no
  read-only fallback, no unsandboxed path, never creating dirs inside the
  workspace). The workspace bind is NOT part of the config hash (the workspace
  is session-scoped and immutable). New module: `manager/mount-plan.ts`
  (unified mount planning + fail-closed validation; sync so
  `buildBubblewrapArgs` stays sync). Tests:
  `test/workspace-mount-integration.test.ts` (real Bubblewrap) plus mount-plan
  unit tests in `test/builder.test.ts`.
- **Host-side Edit/Write workspace guard:** Pi's built-in
  Edit and Write tools operate on the HOST filesystem (not the sandbox). They
  are wrapped — not replaced: the built-in definitions are created via
  `createEditToolDefinition()`/`createWriteToolDefinition()` with custom
  `EditOperations`/`WriteOperations`, preserving the built-in schema, argument
  preparation, exact-match editing, filename-spelling fallback, diff/patch,
  renderers, per-file mutation queues, and abort handling. Every filesystem
  operation (Edit's access/readFile/writeFile, Write's mkdir/writeFile) is
  validated against the fixed session workspace identity immediately before it
  runs and RE-validated on every operation (a path that passed `access()` is
  not assumed valid at `writeFile()` time): component-aware lexical
  containment (`..` normalized; `/project-a-evil` is not within `/project-a`),
  symlink resolution (escapes / dangling / loops rejected), new-target
  resolution (the nearest existing ancestor must be inside the workspace and be
  a directory), and nested-mount shadowing (a path at or beneath a configured
  mount destination nested inside the workspace is refused — the mount
  plan, read from the workspace's project config, is the authoritative source).
  Rejections never carry `code: "ENOENT"`, so Edit's fallback logic cannot
  mistake a policy rejection for a missing file. The Read tool is deliberately
  unchanged. Both tools are registered with `executionMode: "sequential"`, so
  Pi's agent loop runs any assistant-message batch containing Edit or Write
  entirely sequentially in source order (Bash-only / Read-only batches keep the
  default parallel behaviour); this is per-tool, not a global change. The
  validation is an ACCESS-CONTROL LAYER, not kernel-enforced isolation — a
  TOCTOU race against hostile concurrent host processes remains (documented).
  New modules: `workspace/path-validation.ts` (shared validator +
  `WorkspacePathError`), `workspace/tool-operations.ts` (guarded
  `EditOperations`/`WriteOperations`). `SandboxManager` exposes
  `getProtectedMountTargets()`; `manager/mount-plan.ts` exposes
  `extractNestedMountTargets()`. Tests: `test/path-validation.test.ts`,
  `test/edit-write-tools.test.ts`, `test/sequential-execution.test.ts`,
  `test/extension-registration.test.ts`, `test/mount-awareness.test.ts`.
- **Full-stack integration & security verification:**
  End-to-end verification of the completed writable sandbox across components
  (NO new runtime behaviour — verification + documentation only). Confirmed: one
  authoritative workspace identity drives both the sandbox mount and the
  Edit/Write boundary; Bash and host-side Edit/Write observe consistent
  workspace contents; Bash-created attack vectors (escaping / file-replacing /
  looping / dangling symlinks, symlinks into nested mounts) and model-supplied
  escapes (`..`, absolute, sibling-prefix) are refused with external files
  untouched (internal symlinks are followed); mixed Bash/Edit/Write batches run
  sequentially through the REAL registered tools + REAL agent loop + REAL
  sandbox (bash's cleanup settles before a following edit/write); Edit/Write
  protected-mount targets reflect the CURRENT project config immediately while
  the running sandbox converges via the config-hash recreation check — the
  transient divergence is benign and self-healing (documented in
  `SandboxManager.getProtectedMountTargets()` + README); an invalid config fails
  BOTH Edit/Write and bash closed; two sessions over one project directory keep
  independent sandboxes + session `/tmp`; and process-group cleanup stops
  workspace mutation after Bash completes. NOTED: a symlink loop is refused by
  Pi's built-in mutation queue (raw `ELOOP`, raised before our validator runs)
  — still a refusal, nothing is modified; our own `symlink-loop` rejection is
  covered at the validator level (`path-validation.test.ts`). New tests:
  `test/full-stack-integration.test.ts`, `test/sequential-real-tools.test.ts`.
- **Post-review hardening (2026-06):** dead-server auto-recovery (server-exit
  notification marks the instance failed; the next exec replaces it),
  timeout-as-cancellation (a host timeout now sends the same JSONL cancel and
  the per-project mutex is held until server-side completion), cwd validation
  via `fs.stat` (no throwaway bash probe — removes the shell-injection vector
  and the unfiltered-validation process), launcher + server process-topology
  verification (pid == pgid == sid, fail closed with exit 127), enforced
  ro-bind source denylist (`/`, `/proc`, `/run`, `/sys`, `/dev` and subpaths,
  realpath-canonicalized), config symlink/ownership verification,
  auto-generated configs and Node discovery without hardcoded per-host paths
  (nvm `current` symlink), removal of the silently-ignored `options.env`
  field, bounded server-stderr retention, and test-suite environment
  preflight checks with explicit skips. The development-era `diagnostics/`
  throwaway probe directory was removed (2026-06): every behaviour it probed
  empirically (seccomp fd transport, signal policy, process topology,
  fail-closed paths) is now codified in `test/` and documented in README/code
  comments.

If you add a new feature or change behaviour, update this status section in
the same change.

## Repository layout

```
index.ts                      Extension entry: registers the wrapped "bash" tool AND the workspace-guarded
                              built-in "edit"/"write" replacements (createEditToolDefinition/
                              createWriteToolDefinition with guarded operations, executionMode
                              "sequential"), wires SandboxManager, and runs the session workspace
                              lifecycle (session_start capture/recovery via workspace/session.ts;
                              session_shutdown disposal). Only activates when PI_SANDBOX_MODE=sandbox.
manager/
  sandbox-manager.ts          Per-runtime SandboxManager: Map<projectPath, instance>,
                              config reload detection, auto-generation of configs, disposal,
                              session workspace identity (set once at session_start, immutable;
                              validated before every sandbox creation/recreation), and
                              getProtectedMountTargets() (nested-mount destinations inside the
                              workspace, read from the workspace's project config, for host-side
                              Edit/Write validation).
  sandbox-instance.ts         One live Bubblewrap child + protocol client per project;
                              records the workspace identity it was created for.
  sandbox-builder.ts          Builds the bwrap argv (namespaces, seccomp FD, launcher mount,
                              env incl. base64 command filter, server mount at
                              /opt/pi-bwrap/server.mjs); delegates mount construction to
                              manager/mount-plan.ts; discovers node; resolves the command
                              launcher binary (prebuilt per-arch, or compile-once fallback).
  mount-plan.ts               Unified mount planning: turns the config's mounts + the session
                              workspace identity into an ordered list of bwrap mount ops
                              (--dev, /run tmpfs, synthetic read-only workspace scaffold, --dir
                              setup, containing ro-binds, the read/write workspace bind, nested
                              mounts, unrelated configured mounts, --remount-ro, arch symlinks,
                              /tmp session bind, server/launcher mounts). Fail-closed validation
                              (conflicting workspace-root mounts, writable ancestors, missing
                              nested destinations, missing ro-bind sources, removed workspace);
                              recognizes + omits the legacy project self-bind. Sync, so
                              buildBubblewrapArgs stays sync. Also exports
                              extractNestedMountTargets() (mount destinations nested strictly
                              inside the workspace — the host-side Edit/Write shadow set).
workspace/
  path-validation.ts          Shared host-side path validator: component-aware lexical
                              containment, symlink resolution (escape/dangling/loop rejection),
                              new-target resolution via the nearest existing ancestor, and
                              nested-mount shadowing; fail-closed WorkspacePathError (never
                              ENOENT). validateToolPath() applies the session workspace gate
                              (initialization failure / unestablished / invalidated) per operation.
  tool-operations.ts          Guarded EditOperations/WriteOperations: Pi's built-in local fs calls
                              with validateToolPath() in front of every access/readFile/writeFile/
                              mkdir, re-validating per operation.
  identity.ts                 Workspace identity: canonical path + dev/ino; initializeWorkspace
                              (validation: absolute, exists, directory, accessible, writable,
                              symlink canonicalization — all fail closed),
                              validateWorkspaceIdentity (async; replacement/removal detection)
                              and validateWorkspaceIdentitySync (sync twin used by the mount
                              plan — keep the two in lockstep).
  session.ts                  Session lifecycle: establishWorkspaceIdentity on session_start
                              (fresh capture for "new"; recovery + re-validation of the persisted
                              identity for resume/fork/reload/startup), persistence via
                              pi.appendEntry (customType pi-tool-sandbox-workspace; never in the
                              general project config).
launcher/
  command-launcher.c          Native launcher: reads a compiled cBPF program from an inherited
                              fd, validates it, installs it as an additional seccomp filter
                              (setsid/setpgid → EPERM), then execve()s bash. Never forks;
                              preserves pid/pgid/sid. Fail closed on any error.
  build.sh                    Compiles the launcher for the current arch into bin/.
  bin/command-launcher-<arch> Prebuilt command launcher binary, one per supported
                              architecture built by build.sh. Shipped so no compiler is
                              needed at runtime; resolveCommandLauncherPath() compiles from
                              source once if no binary exists for the running arch.
server/
  sandbox-server.mjs          Long-lived Node server running INSIDE the sandbox
                              (plain .mjs, no TS). Decodes the command filter at startup
                              (fail closed), spawns the launcher per command with the filter
                              on fd 3, tracks activeCommands, implements cancellation and
                              process-group cleanup: one shared idempotent mechanism
                              (SIGTERM → 3 s grace → SIGKILL, bounded completion wait) used
                              by explicit cancellation AND normal Bash leader completion
                              (group-existence check via kill(-pgid, 0) on the leader's
                              exit event; the leader's exit code is always the reported one).
transport/
  protocol.ts                 JSONL message types: ready/data/exit (server→host),
                              exec/cancel/shutdown (host→server). PROTOCOL_VERSION = 1.
  client.ts                   Host-side SandboxClient: pipe I/O, request tracking,
                              abort/cancel lifecycle, disconnection cleanup.
seccomp/
  filter.ts                   cBPF seccomp program builders: (1) sandbox-wide signal-isolation
                              policy, (2) per-command command-isolation policy (setsid/setpgid
                              → EPERM). Shared per-arch syscall numbers (x86_64 + aarch64)
                              and disassembler. The two policies are logically independent.
config/
  schema.ts                   Config types + validation (mount types, namespaces).
  config.ts                   Config read/write paths (~/.config/pi/tool-sandbox/projects/).
  hash.ts                     Project path → filename slug+hash derivation.
test/                         Unit/integration/security tests (see Testing below).
  preflight.ts                Test environment preflight checks (detached-spawn
                              capability, /proc readability, bwrap availability);
                              suites depending on a missing precondition skip
                              explicitly with a printed reason instead of
                              producing environment-shaped "product" failures.
README.md                     User-facing docs: config format, security properties.
```

There is no build step: TypeScript is run via `node --experimental-strip-types`
(Pi hosts TS natively). `package.json` only declares the extension entry.
`node_modules` is a symlink to the Pi installation's node_modules.

## How it works (key mechanics)

1. **Session workspace identity:** at `session_start`, the extension captures
   the session's initial directory (Pi's authoritative session cwd — never
   `process.cwd()`), canonicalizes it, verifies it is an accessible directory
   writable by the host process, and records `{path, dev, ino}` as the
   session's immutable workspace identity (`workspace/session.ts`). The
   identity is persisted as a session custom entry and recovered (and
   re-validated) on resume/fork/reload; `reason: "new"` always captures fresh.
   `SandboxManager.setWorkspace()` accepts it exactly once. A failed capture
   is recorded on the manager and every subsequent bash call refuses with the
   same actionable error — no substitute directory, no unsandboxed fallback.
   One extension runtime == one Pi session (Pi reloads extensions on session
   replacement), so sandbox ownership is per-session by construction.
2. **Sandbox lifecycle:** `SandboxManager` maps canonical project paths to
   live sandbox instances. On each bash call it loads the project config
   (`~/.config/pi/tool-sandbox/projects/<slug>-<hash>.json`), compares its
   hash against the running instance, and restarts the sandbox if the policy
   changed. Missing config ⇒ a default config is auto-generated (first run);
   existing-but-invalid config ⇒ hard refusal (fail-closed; never silently
   overwritten, never falls back to unsandboxed bash). Config files are
   verified before reading (regular file, not a symlink, owned by the current
   user). A dead in-sandbox server never bricks a project: the client's
   server-exit notification marks the instance failed, and the next exec
   replaces it automatically. Sandbox **reuse** additionally requires the
   instance's recorded workspace identity to match the manager's; before any
   **creation/recreation** the manager re-validates the workspace identity
   against the filesystem (a removed or replaced workspace refuses startup).
   A running sandbox is deliberately NOT re-validated — its Bubblewrap mount
   refers to the original filesystem object regardless of host-path changes.
3. **Launch:** the mount plan (`manager/mount-plan.ts`) turns the config's
   mounts + the session workspace identity into an ordered list of bwrap mount
   ops: `--dev /dev`, a `--tmpfs /run`, a synthetic read-only tmpfs scaffold at
   the shallowest ancestor of the workspace, the `--dir` setup (only targets
   that need created dirs), containing read-only binds, the **read/write
   workspace bind** at the workspace path, nested mounts, unrelated configured
   mounts, `--remount-ro` on the scaffold, arch symlinks (`/bin`, `/lib`,
   `/lib64`), the `/tmp` session bind, and the server/launcher ro-binds under
   `/opt`. bwrap is then spawned with `--unshare-pid` (unconditional),
   `--unshare-net`, `--cap-drop ALL`, `--seccomp 3` (mandatory). The env is
   cleared (`--clearenv`); `SANDBOX_CONFIG_HASH`/`SANDBOX_GENERATION` are
   passed via `--setenv`. Parent protection relies on the read-only tmpfs +
   `--remount-ro` — NOT `--chmod` (bwrap's synthetic dirs are owned by the
   mapped uid and can be `chmod u+w`'d from inside, after which the workspace
   parent could be renamed; a read-only mount cannot be reverted, and
   host-backed paths are never chmod'ed/remounted because that mutates host
   inodes). The workspace root is a mount point, so `mv`/`rmdir` on it fail with
   EBUSY. Mount-plan validation is fail closed (conflicting workspace-root
   mounts, writable ancestors, missing nested destinations, missing ro-bind
   sources, removed workspace); a failure refuses startup and cleans up the
   session temp dir. A legacy ro-bind with source==target==workspace.path is
   recognized as the legacy project self-bind and omitted (the writable
   workspace bind replaces it).
4. **Protocol:** JSONL over the bwrap stdin/stdout pipes. Host sends
   `exec {id, command, cwd}`; server streams `data {id, stream, base64}` and
   one `exit {id, code, signal}` per command. Cancellation reuses the same
   `id` via a `cancel {id}` message (see README "Command cancellation").
   The client also exposes a server-lifecycle completion callback
   (`onComplete`) that fires exactly once when protocol tracking ends —
   separately from the caller promise's settlement (abort/timeout reject the
   caller early while the server keeps cleaning up). The manager holds the
   per-project mutex until this fires, so a timed-out/aborted command blocks
   the next one until it is truly finished server-side.
5. **Timeouts are cancellations:** a host-side timeout fires the same
   AbortController → JSONL cancel → SIGTERM/SIGKILL path as an explicit
   abort, while preserving the `timeout:<ms>` caller-visible error. Late
   output from a timed-out command is dropped by the client (aborted
   requests), so nothing reaches a settled tool call's handler.
6. **Dead-server recovery:** the manager wires the client's server-exit
   notification; an unexpected server exit marks the instance `failed`, and
   the next `exec` disposes it and starts a replacement (concurrent callers
   are serialized by the per-project mutex and deduped by the startup
   promise). The project is never permanently bricked by a dead server.
7. **Cancellation and process-group cleanup:** bash is spawned `detached`
   (own session/group, pgid = sid = own pid). The server keeps a lifecycle
   entry per command ID from acceptance (`validating` phase, via a throwaway
   `test -d` cwd check) through `running`, `cleaning` (cleanup in progress),
   to `done`. Cancel ⇒ SIGTERM to the process group, 3 s grace, then SIGKILL.
   **Normal Bash leader exit also triggers cleanup** when the process group
   still has members (checked with signal 0 against the negative pgid, on the
   leader's `exit` event — not on stream `close`, because background
   descendants may hold the output pipes open). Both paths share ONE
   idempotent termination mechanism: SIGTERM → 3 s grace → SIGKILL → poll for
   group disappearance, bounded by a 5 s post-SIGKILL deadline; the group may
   disappear early (completion is not delayed). Exactly one `exit` is ever
   emitted (143/137 for signal-killed leaders), and it is sent only after
   cleanup reaches a terminal condition, always carrying the **Bash leader's**
   exit code/signal — background processes terminated during cleanup never
   overwrite it. The caller's promise rejects with `aborted` immediately on
   cancellation, but the client keeps tracking the request until the server
   reports exit.
8. **Command launcher and command isolation:** the server does NOT spawn
   `/usr/bin/bash` directly. It spawns the native launcher
   (`/opt/pi-bwrap/command-launcher`, ro-mounted) with `detached: true` and a
   fourth stdio pipe at fd 3 carrying the compiled command-isolation filter
   (base64 in `SANDBOX_COMMAND_FILTER_B64`, delivered via bwrap `--setenv`,
   decoded once at server startup). The launcher reads the program to EOF,
   validates it, enables `PR_SET_NO_NEW_PRIVS`, installs it as an additional
   seccomp filter (`setsid`/`setpgid` → EPERM, stacked on the sandbox-wide
   signal filter), closes the fd, and `execve()`s bash. Ordering invariant:
   Node's `detached: true` establishes the session/group BEFORE the launcher
   exists, so the command filter can never undo the group membership the
   cancellation path signals. The launcher never forks; pid/pgid/sid survive
   execve, so `entry.pid` stays valid. Any launcher failure ⇒ bash never
   runs (fail closed; no unfiltered fallback). The server also fails closed
   at startup if the filter env var is missing/invalid.
9. **Host-side Edit/Write tools:** Pi's built-in Edit and Write
   operate on the HOST filesystem (not the sandbox), so they are wrapped, not
   replaced: the extension creates the built-in definitions
   (`createEditToolDefinition` / `createWriteToolDefinition`) with custom
   `EditOperations` / `WriteOperations` (`workspace/tool-operations.ts`) that
   run every filesystem call through `validateToolPath`
   (`workspace/path-validation.ts`) first. Validation uses the SAME session
   workspace identity as the sandbox (read from the manager — never
   `process.cwd()` or a per-call cwd), re-validates on EVERY operation (a path
   that passed `access()` is re-checked at `writeFile()`), and refuses
   outside-workspace / symlink-escape / dangling / loop / nested-mount-shadowed
   paths with a `WorkspacePathError` that is never `ENOENT` (so Edit's
   filename-spelling fallback cannot mask a policy rejection as "missing").
   Nested-mount destinations come from `SandboxManager.getProtectedMountTargets()`
   (the workspace's project config; `extractNestedMountTargets` in the mount
   plan). Both tools are registered with `executionMode: "sequential"`, so Pi's
   agent loop runs any batch containing Edit or Write entirely sequentially
   (Bash-only/Read-only batches stay parallel). The Read tool is untouched.
   This is an access-control layer, not kernel-enforced isolation (TOCTOU
   remains against hostile concurrent host processes).

## Security invariants — do not break these

These are load-bearing; changes in these areas require new tests in
`test/security.test.ts` or the cancellation/integration tests:

- **Fail-closed everywhere.** Any config, mount, bwrap, or seccomp failure
  must refuse execution. There is no unsandboxed or unfiltered fallback path.
- **PID namespace isolation is mandatory** and must never become
  configurable. Legacy `"pid": false` configs are rejected at validation.
- **The seccomp signal-isolation filter is mandatory.** Policy (README +
  `seccomp/filter.ts` header comment is the source of truth): denials with
  `EPERM` for `kill`/`rt_sigqueueinfo` toward pids {1, 2, -1, -2},
  `tgkill`/`rt_tgsigqueueinfo` toward tgids {1, 2}, and `tkill` +
  `pidfd_send_signal` unconditionally. Filter compares only the low 32 bits
  of the pid arg (kernel truncates to s32 — this is intentional).
- **The Node server's own `kill(-childPgid, …)` pattern (child pgid ≥ 3)
  must keep working** — it is the cancellation path. Do not widen the filter
  to block negative targets ≤ -3.
- **Exactly-one-exit guarantee** per command ID; duplicate cancels are
  idempotent; a command that was cancelled during cwd validation must never
  start.
- **A command request is not complete merely because the Bash leader
  exited.** The lifecycle entry stays in `activeCommands` (phase `cleaning`)
  until process-group cleanup reaches a terminal condition (group gone, or
  the bounded post-SIGKILL deadline). Cleanup is idempotent and shared by
  cancellation, timeouts, and normal completion — there must never be two
  independent SIGTERM/SIGKILL escalation paths or duplicate timers. The Bash
  leader's exit status must remain independent of the exit statuses of
  background processes terminated during cleanup.
- **The command-isolation filter is mandatory for every command.** There is
  no path on which a command runs without it: the server refuses to start
  without a valid filter (`SANDBOX_COMMAND_FILTER_B64`), and the launcher
  exits without executing bash if the filter is missing, empty, malformed,
  or rejected by the kernel. Do not add any fallback that bypasses the
  launcher. The launcher must never fork, never call setsid/setpgid itself,
  and must preserve pid/pgid/sid across execve (the cancellation contract).
- **The two seccomp policies are independent.** The sandbox-wide signal
  filter is applied by bwrap at startup and protects the server; the
  command filter is applied per command by the launcher and protects the
  process-group invariant. Never merge them into one program, and never let
  command-isolation concerns modify the signal policy (or vice versa).
- **No user-configurable writable host binds** (`bind`/`proc` mount types are
  rejected in config validation — there is deliberately NO general-purpose
  read/write bind type). The ONLY read/write host-directory mount is the
  session workspace bind, generated automatically from the workspace identity
  (never from config). Besides the workspace and optional tmpfs, only `/tmp`
  (host tmp dir) is writable inside.
- **The workspace bind is the only writable host-directory mount and is
  fail-closed.** It is derived from the session workspace identity — never from
  a per-command cwd, `projectPath`, or a config entry. Its parent directories
  are protected with a synthetic read-only tmpfs scaffold + `--remount-ro`;
  never use `--chmod` for this (bwrap synthetic dirs are owned by the mapped
  uid and can be made writable from inside), and never chmod/remount a
  host-backed (bind-mounted) path — that mutates host inodes. The workspace
  root must remain a mount point (not renamable/removable from inside).
  Mount-plan validation must stay fail closed: a conflicting mount at the
  workspace root, a non-`ro-bind` covering a strict workspace ancestor, a
  nested mount whose destination is missing inside the workspace, or a missing
  ro-bind source all refuse startup — never a read-only fallback, never an
  unsandboxed path, and never silently creating directories inside the
  workspace. The workspace bind is not part of the config hash (the workspace
  is session-scoped and immutable).
- **ro-bind sources are validated against an enforced denylist**:
  `/`, `/proc`, `/run`, `/sys`, `/dev` and their subpaths can never be
  mounted, even read-only (mounted Unix sockets remain usable; `/proc`
  exposes far more than files). Sources are canonicalized with `realpath`
  before comparison so symlink aliases cannot evade the check. `/home` is
  deliberately NOT denied — selective subdirectory mounts (e.g. `~/bin`) are
  an intended use case. The README's "security properties" are this enforced
  policy, not merely template defaults.
- **cwd validation never spawns a shell**: the server validates the working
  directory with `fs.stat` (no `bash -c "test -d …"` probe — that was a
  shell-injection vector and spawned a process outside the command-isolation
  launcher).
- **Process-topology invariant (pid == pgid == sid) is verified, not
  assumed**: the native launcher checks it before installing the filter or
  exec'ing Bash, and the server re-checks group existence synchronously after
  spawn; violations fail closed with exit 127 (never a fabricated 137, never
  an uncontained command).
- **Config files are verified before reading**: symlinked configs, non-regular
  files, and files not owned by the current user are rejected.
- **The session workspace identity is fixed and fail-closed**: it is
  established once per session (session_start) from Pi's authoritative
  session cwd — never from `process.cwd()` or a per-command cwd — and is
  immutable for the session's lifetime. Every sandbox creation/recreation
  re-validates the identity (path re-resolution + dev/inode comparison)
  against the filesystem first; a removed, replaced, or symlink-swapped
  workspace refuses startup with an actionable error — never silently
  mounts a substitute directory. Sandbox reuse requires the instance's
  recorded workspace identity to match. A running sandbox is deliberately
  NOT re-validated (its mount refers to the original filesystem object).
  Workspace state lives in the session (custom entry), never in the general
  project configuration, and one extension runtime owns exactly one
  session's manager — do not introduce cross-session workspace or sandbox
  sharing. The writable bind derived from the identity lives in
  `manager/mount-plan.ts`, not in `workspace/`.
- **Host-side Edit/Write are workspace-guarded and fail closed, but are NOT a
  kernel-enforced boundary.** Every Edit/Write filesystem operation validates
  its absolute path against the fixed session workspace identity (component-
  aware containment, symlink resolution, new-parent checks, nested-mount
  shadowing) immediately before the operation and refuses with a non-`ENOENT`
  `WorkspacePathError`. Do NOT reintroduce an `ENOENT`-coded rejection (Edit
  would treat it as "try another spelling" and silently mask the policy
  refusal), do NOT derive the workspace from the cwd or `process.cwd()`, and do
  NOT add any Edit/Write path that bypasses validation. The built-in Edit/Write
  logic must stay Pi's own (wrap the pluggable operations; never reimplement
  the tool, schema, diff/patch, renderers, mutation queues, or abort handling).
  Sequential execution must stay PER-TOOL (`executionMode: "sequential"` on the
  edit/write definitions) — never flip Pi's global `toolExecution` config.
  Document the TOCTOU limitation honestly: TypeScript validation narrows the
  race window but does not defend against hostile concurrent host processes.
- The server runs as plain `.mjs` inside the sandbox — it cannot import the
  host TypeScript. Anything the server needs must be self-contained in
  `server/sandbox-server.mjs` or delivered via the startup channel (env vars /
  filter FD), not by importing host modules.
- Do not expose secrets or filters through the writable `/tmp` mount. The
  command filter travels via the trusted startup channel (bwrap `--setenv`,
  base64) and a per-command pipe fd — never via `/tmp`.
- The launcher runs as plain C with no dependencies beyond libc/prctl;
  prebuilt launcher binaries ship in `launcher/bin/`. `resolveCommandLauncherPath()`
  compiles from `launcher/command-launcher.c` once if the binary for the
  running architecture is missing (fail closed if no compiler is available).
  Rebuild with `launcher/build.sh` after changing the C source.

## Testing

```bash
cd ~/.pi/agent/extensions/pi-tool-sandbox
node --experimental-strip-types --test test/*.test.ts
```

Tests spawn **real Bubblewrap sandboxes** (integration + security tests), so
they need a working bwrap and the sandbox prerequisites on the host.
Coverage map:

- `test/config.test.ts`, `test/hash.test.ts`, `test/validation.test.ts` — config layer (validation now includes the enforced ro-bind source denylist, incl. symlink-alias evasion).
- `test/builder.test.ts` — bwrap argv construction (incl. launcher mount and command-filter delivery, fail-closed on missing launcher / invalid filter) and the mount plan: workspace rw-bind generation, parent-protection scaffold + `--remount-ro` ordering, legacy self-bind omission, deterministic op ordering, and the fail-closed validation matrix (conflicting workspace-root mount, writable ancestor, missing nested destination, missing ro-bind source, removed workspace).
- `test/protocol.test.ts`, `test/client.test.ts` — JSONL protocol and host client (incl. abort/cancel lifecycle and the server-lifecycle `onComplete` completion signal: exactly-once, not fired on abort until server exit, fired on transport failure / never-sent).
- `test/server-cancellation.test.ts` — in-sandbox server cancellation semantics (validation-window cancels, duplicate cancels, SIGTERM/SIGKILL escalation, group survivors, shutdown) plus cwd validation: shell metacharacters in legitimate paths, command-substitution cwd never executes, non-directory cwd rejected.
- `test/server-cleanup.test.ts` — normal-completion process-group cleanup: no-survivor fast path, one/multiple background children, natural child exit during grace (early completion, no SIGKILL), SIGTERM-ignoring child → escalation, late output delivered during cleanup, closed output pipes still detected via the group, cancel-during-cleanup idempotency, entry registration/removal, spawn failures leave no stale entries, group-existence checks.
- `test/seccomp.test.ts` — signal-isolation cBPF program structure, per-arch syscall numbers, disassembler.
- `test/command-isolation.test.ts` — command-isolation cBPF program: setsid/setpgid denial, permitted operations, per-arch tables + cross-ABI collision guards, architecture gate.
- `test/launcher.test.ts` — native launcher in isolation: filter validation failures (empty/malformed/kernel-rejected/missing fd) never execute bash; cwd/env/arg-boundary preservation; no-fork; pid/pgid/sid preservation across execve; enforcement proof. (The launcher's own topology-invariant check is not unit-testable — no portable way to deny setsid to a child of the test process; see the note at the end of the file.)
- `test/security.test.ts` — end-to-end: filter permits legitimate signals, blocks those targeting server/init.
- `test/command-isolation-integration.test.ts` — real Bubblewrap with both filters: normal shell operation, raw setsid/setpgid denials, setsid utility, nohup group containment, controls, cancellation through the launcher, signal policy unchanged.
- `test/command-cleanup-integration.test.ts` — real Bubblewrap cleanup end-to-end: background termination verified from the HOST /proc (not just the exit code), exit-code preservation (0/1), late output, closed pipes, cancellation/timeout behaviour, persistent-server reuse, bounded dispose() during in-flight cleanup.
- `test/cancellation-integration.test.ts` — full-stack abort through real bwrap + seccomp.
- `test/integration.test.ts` — full-stack exec happy paths, sandbox persistence, dead-server recovery (host-kill of the sandbox process; next exec replaces the instance; concurrent recovery creates exactly one replacement), and timeout cancellation semantics (late output suppressed; per-project serialization held until server-side completion).
- `test/preflight.ts` — environment preflight (detached-spawn capability, /proc readability, bwrap availability); suites whose preconditions are missing skip explicitly with a printed reason rather than failing with environment-shaped errors.
- `test/workspace.test.ts` — workspace identity and session lifecycle: initializeWorkspace validation matrix (absolute/symlink/equivalent spellings accepted; relative, missing, broken-symlink, regular-file, inaccessible, non-writable rejected; fs errors actionable), validateWorkspaceIdentity replacement/removal/symlink-swap detection via dev+ino, identity equality semantics, SandboxManager workspace gating (set-once immutability, initialization-failure refusal, validation-before-creation, ungated transitional state, dispose clearing), session lifecycle via establishWorkspaceIdentity + mock ExtensionAPI (fresh capture + persistence, resume/fork/reload recovery and re-validation, "new" always fresh, legacy/malformed entry fallback, branch→entries fallback, repeated-dispatch stability, factory wiring incl. the PI_SANDBOX_MODE gate), and real-sandbox checks (instance carries the workspace identity independently of per-command cwd; running sandbox unaffected by host-path replacement; recreation after replacement refused).
- `test/workspace-mount-integration.test.ts` — real-Bubblewrap workspace-mount behaviour: workspace writes (create/modify/mkdir/rename/remove) persist to the host and the persistent server stays functional; parent directories non-writable; workspace root not renamable/removable; sibling project directories inaccessible; system directories read-only; host config inaccessible + unmodified; nested read-only mount inside the workspace rejects writes (incl. via symlink); a read-only parent mount can contain the writable workspace; session /tmp writable, independent of the workspace, isolated between instances; startup fails closed on a conflicting workspace-root mount, missing nested destination, writable ancestor, and removed workspace. Project/workspace dirs live OUTSIDE /tmp (the session tmp bind would shadow /tmp mounts, and a workspace under /tmp is a writable-ancestor conflict by design).
- `test/path-validation.test.ts` — the shared host-side path validator: component-aware containment (sibling-prefix rejection), existing/new target resolution, symlink escape/dangling/loop, `..` normalization, nested-mount shadowing (adjacency + symlink-into-mount), and the workspace identity gate (unestablished / failed init / removed / replaced / re-validation between calls).
- `test/edit-write-tools.test.ts` — the REAL built-in Edit and Write tools with the guarded operations: in-workspace edits/writes (multiple edits, relative/absolute paths, nested dir creation, internal symlinks, filename-spelling fallback, diff/patch details, abort signals, mutation-queue serialization) and refusals (outside workspace, `..` escape, symlink escape, dangling symlink, nested ro-bind/tmpfs destinations) that leave external files untouched and never report ENOENT for a policy rejection.
- `test/sequential-execution.test.ts` — real Pi agent-loop batch execution (`Agent` + mocked stream function) with recording stand-in tools: mixed Bash/Edit/Write batches run entirely sequentially in source order (each tool fully settles before the next begins); Bash-only/Read-only batches keep parallel behaviour; the extension does not globally serialize tool execution.
- `test/extension-registration.test.ts` — the real extension factory through a mock `ExtensionAPI`: bash/edit/write replace the built-ins (read stays built-in/unregistered, no duplicate registration), original schemas/renderers/argument-normalization preserved (compared against a fresh built-in definition), edit/write sequential + bash default, workspace identity flows from session_start into the guarded operations, Edit/Write fail closed when workspace initialization failed, no-op without `PI_SANDBOX_MODE`.
- `test/mount-awareness.test.ts` — end-to-end nested-mount awareness: `SandboxManager.getProtectedMountTargets()` reports the nested-mount destinations from the workspace's project config (empty when no config; unrelated mounts excluded), and Edit/Write refuse paths beneath them while ordinary workspace files remain editable. Uses an isolated `XDG_CONFIG_HOME` (set before importing the manager/config modules).
- `test/full-stack-integration.test.ts` — real Bubblewrap + host-side Edit/Write over ONE shared workspace: cross-tool filesystem consistency (bash creates → edit modifies → bash reads; write creates → bash reads; a long mixed sequence; a fresh sandbox sees a host edit); Bash-created attack vectors (escaping / file-replacing / looping / dangling symlinks, a symlink into a nested read-only mount) and model-supplied escapes (`..`, absolute, sibling-prefix) refused with external files untouched, internal symlinks followed; Edit/Write track config changes immediately while the running sandbox converges at the next bash call, and an invalid config fails both closed; two sessions over one project directory keep independent sandboxes + session `/tmp`; a background writer cannot keep mutating the workspace after its Bash invocation completes. Project/workspace dirs live OUTSIDE /tmp.
- `test/sequential-real-tools.test.ts` — the REAL registered extension tools (bash executing in a live sandbox, edit/write host-side) driven through the REAL Pi agent loop with a mocked stream function: mixed Bash/Edit/Write batches run entirely sequentially in source order, and the tools cooperate on one workspace (bash's cleanup settles before a following edit/write; a write's file is visible to a following bash). Replicates the real ctxFactory cwd injection (the Agent calls `execute` with no ctx).

Run the full suite after changes to `manager/`, `server/`, `seccomp/`,
`launcher/`, `transport/`, or `workspace/`. Any change to the seccomp policy, the launcher,
or spawn options must be covered by `security.test.ts`,
`command-isolation-integration.test.ts`, `launcher.test.ts`, and
`cancellation-integration.test.ts`. Changes to the server's command lifecycle
(cleanup, escalation, exit reporting) must be covered by
`server-cancellation.test.ts`, `server-cleanup.test.ts`, and
`command-cleanup-integration.test.ts`. Changes to workspace identity
capture/validation/recovery must be covered by `workspace.test.ts`. Changes to
the mount plan / workspace bind (op ordering, parent protection, legacy
self-bind, fail-closed validation) must be covered by `builder.test.ts` and
`workspace-mount-integration.test.ts`. Changes to the host-side Edit/Write
path validation, the guarded operations, the workspace gate, or the sequential
registration must be covered by `path-validation.test.ts`,
`edit-write-tools.test.ts`, `sequential-execution.test.ts`,
`extension-registration.test.ts`, and `mount-awareness.test.ts`. Changes to the
cross-tool integration (the shared workspace, real-tool sequential dispatch, or
Edit/Write↔sandbox config convergence) must be covered by
`full-stack-integration.test.ts` and `sequential-real-tools.test.ts`.

## Conventions

- Host code: TypeScript ESM (`import`/`export`), run with type stripping —
  no enums/namespaces/parameter properties; no build step, so avoid
  TS-only runtime features.
- Server code: single self-contained `.mjs` file, no dependencies.
- Launcher code: single self-contained C file, no dependencies beyond
  libc/prctl/read/execve; built by `launcher/build.sh` (or compiled on first
  use by `resolveCommandLauncherPath()`).
- Comments favor "why" — the seccomp filters and cancellation code encode a
  lot of empirically verified reasoning (process topology, thread tids,
  kernel truncation behavior, the launcher ordering invariant); preserve/
  extend that rationale when editing.
- Errors are user-facing and must be actionable (e.g. missing config ⇒ print
  the expected config path; invalid workspace ⇒ name the offending path and
  what is wrong with it).
- Workspace identity (`workspace/`): the identity is `{path, dev, ino}` with
  `path` always canonical; validation is fail-closed with
  `WorkspaceError` (machine-readable `code`). Session persistence uses
  `pi.appendEntry` (custom entry) — never the general project configuration.
  The writable bind derived from the identity lives in `manager/mount-plan.ts`,
  not here — do not add mount behaviour to `workspace/`.
- Mount plan (`manager/mount-plan.ts`): the workspace bind is generated
  automatically from the workspace identity — do NOT add a general-purpose
  read/write mount type or a user-configurable rw-bind. Parent protection is a
  read-only tmpfs + `--remount-ro` (never `--chmod`; never chmod/remount a
  host-backed path — it mutates host inodes). `validateWorkspaceIdentitySync`
  and the async `validateWorkspaceIdentity` are twins — keep them in lockstep.
  `buildBubblewrapArgs` and `buildMountPlan` stay synchronous.
- Host-side Edit/Write (`workspace/path-validation.ts`,
  `workspace/tool-operations.ts`): wrap Pi's built-in Edit/Write operations —
  NEVER reimplement the tools, and NEVER register a custom Read. Validation is
  fail-closed with `WorkspacePathError` (machine-readable `code`, never
  `ENOENT`); the workspace comes from the session identity (via the manager),
  never the cwd/`process.cwd()`. Nested-mount shadow set comes from
  `SandboxManager.getProtectedMountTargets()`. Keep `executionMode:
  "sequential"` on edit/write (per-tool; do not touch Pi's global
  `toolExecution`). Describe the validation honestly as an access-control
  layer, not kernel-enforced isolation (TOCTOU remains).
- Supported architectures for seccomp: x86_64 and aarch64 only; unsupported
  arch must fail loudly, never produce a partial filter.
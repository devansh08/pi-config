# Pi Tool Sandbox Extension

Runs Pi's bash tool inside a persistent [Bubblewrap](https://github.com/containers/bubblewrap) sandbox.

## Features

- **Persistent sandbox**: One Bubblewrap process per project, alive across bash calls
- **Writable session workspace**: the session's workspace — the directory Pi started in, captured once per session — is mounted **read/write** through a dedicated bind, so the agent can create, modify, and delete its own files. This is the only automatically granted read/write host-directory mount: every other configured mount keeps its configured (typically read-only) permissions, the workspace's parent directories are protected against modification, and session `/tmp` is the only other writable location (see [Writable workspace mount](#writable-workspace-mount))
- **Workspace-guarded Edit and Write**: Pi's built-in Edit and Write tools keep their full built-in behaviour, but every host-side filesystem operation is validated against the fixed session workspace — no escapes via `..` or symlinks, new files and nested directories are supported, and nested-mount destinations are protected — and both tools run sequentially in any mixed tool batch. The Read tool is unchanged (see [Host-side Edit and Write tools](#host-side-edit-and-write-tools))
- **No network access**: V1 disables networking entirely
- **Mandatory PID namespace isolation**: every sandbox invocation runs in a private PID namespace; it cannot be disabled through configuration
- **Signal isolation (seccomp)**: sandboxed commands cannot signal or terminate the persistent Node server or the Bubblewrap helper — enforced by a mandatory seccomp-BPF filter (see [Signal isolation](#signal-isolation-seccomp))
- **Process-group isolation (command launcher)**: every command runs through a native seccomp-launcher that denies `setsid`/`setpgid`, so Bash and its descendants cannot escape their process group — closing the cancellation-escape routes the signal filter alone cannot cover (see [Command isolation](#command-isolation-process-group-isolation))
- **Real command cancellation**: aborting a Bash call sends a JSONL cancel to the in-sandbox server, which SIGTERMs the command's process group and escalates to SIGKILL after a 3 s grace period (see [Command cancellation](#command-cancellation))
- **Process-group cleanup on completion**: when a Bash command finishes, any remaining processes in its process group (e.g. background jobs) are terminated — SIGTERM first, SIGKILL after a 3 s grace period — while the leader's original exit code is preserved (see [Command cancellation](#command-cancellation))
- **Config-driven policy**: JSON config at `~/.config/pi/tool-sandbox/projects/` controls what's mounted
- **Safe config reload**: Policy changes restart the sandbox on the next bash call
- **Fixed session workspace**: the directory Pi started in is captured once per session as the sandbox's workspace identity (canonical path + filesystem dev/inode); it stays fixed for the whole session regardless of `cd`/cwd changes, is recovered on session resume, and a removed or replaced workspace is refused instead of silently substituted (see [Workspace identity](#workspace-identity-session-lifecycle))
- **Fail-closed**: Invalid config refuses execution; missing config is auto-generated on first run; never falls back to unsandboxed bash
- **Dead-server recovery**: if the in-sandbox server dies unexpectedly, the next bash call automatically replaces it

## Installation

The extension is auto-discovered from `~/.pi/agent/extensions/pi-tool-sandbox/`.

**Activation requires an environment variable:** the extension is a no-op unless
`PI_SANDBOX_MODE=sandbox` is set in Pi's environment (it is normally set by the
`PI_SANDBOX_MODE=sandbox` alias/wrapper). Without it, Pi runs its built-in,
UNSANDOXED bash — there is no warning and no sandbox. If you intend to use the
sandbox, make sure the variable is set before starting Pi.

Reload Pi with `/reload` or restart to activate.

## Configuration

Create a config file at:

```
~/.config/pi/tool-sandbox/projects/<slug>-<hash>.json
```

The filename is derived from your project's canonical path. On first run in a
project without an existing config, a default config is **generated
automatically** at that path (and a note is printed). An existing-but-invalid
config is never overwritten or ignored — execution is refused until you fix it.

### Example config

```json
{
  "version": 1,
  "mounts": [
    { "type": "ro-bind", "source": "/usr/bin", "target": "/usr/bin" },
    { "type": "ro-bind", "source": "/usr/lib", "target": "/usr/lib" },
    { "type": "ro-bind", "source": "/usr/share", "target": "/usr/share" },
    { "type": "ro-bind", "source": "/home/devansh/bin", "target": "/home/devansh/bin" },
    { "type": "ro-bind", "source": "/home/devansh/work/my-project", "target": "/home/devansh/work/my-project" },
    { "type": "session-tmp", "target": "/tmp" }
  ],
  "network": false,
  "namespaces": {
    "user": true,
    "ipc": true,
    "uts": true
  }
}
```

### Namespace settings

| Setting | Meaning |
|---------|---------|
| `user` | Unshare the user namespace (`--unshare-user`) |
| `ipc` | Unshare the IPC namespace (`--unshare-ipc`) |
| `uts` | Unshare the UTS namespace (`--unshare-uts`) |

PID namespace isolation is **mandatory** and is not listed above: every sandbox invocation always requests a private PID namespace via `--unshare-pid`. It cannot be disabled through project configuration. If Bubblewrap cannot create the required PID namespace, sandbox startup fails — there is no fallback to the host PID namespace.

Legacy configurations generated before this change are handled as follows:

- Configurations without a `pid` property: accepted (current format).
- Legacy configurations with `"pid": true`: accepted; the setting is redundant because PID isolation is always on.
- Legacy configurations with `"pid": false`: **rejected at validation time**. Remove the `"pid": false` entry from your config before startup — PID isolation can no longer be turned off.

Note: PID namespace isolation protects the host process namespace (sandboxed processes cannot see or signal host processes), but it does not, by itself, isolate the persistent in-sandbox Node server from the bash commands it spawns — inside the sandbox they share one PID namespace. The seccomp signal-isolation filter (see below) closes that gap for signalling: commands cannot signal the server or the namespace init, while still being able to manage their own child processes.

### Mount types

| Type | Description | V1 status |
|------|-------------|-----------|
| `ro-bind` | Host path mounted read-only | ✅ Allowed |
| `session-tmp` | Per-runtime `/tmp` bind | ✅ Allowed (target must be `/tmp`) |
| `tmpfs` | Writable memory-backed fs | ✅ Allowed |
| `bind` | Writable host bind | ❌ Rejected in V1 |
| `proc` | New procfs | ❌ Rejected in V1 |

There is intentionally **no read/write host-bind mount type**: the only
read/write host-directory mount is the session workspace, granted automatically
from the session workspace identity (see
[Writable workspace mount](#writable-workspace-mount)). A `ro-bind` whose
`source` and `target` both equal the workspace path is treated as the legacy
project self-bind and replaced by that writable bind.

### Security properties

These properties are **enforced by the config schema**, not merely described:
`ro-bind` sources are canonicalized (symlinks resolved) and validated against a
denylist before the sandbox starts. A source that resolves to any of
`/`, `/proc`, `/run`, `/sys`, or `/dev` (or a subpath thereof) is rejected —
read-only mounts do not count as protection for these, because mounted Unix
sockets remain usable and `/proc` exposes far more than files. Selected
subdirectories of `/home` (e.g. `~/bin`) ARE allowed — that is an intended
use case.

- No host `/` root bind (enforced)
- No full home directory mount (enforced for the paths above; selective `/home` subdirectory mounts are allowed by design)
- No host `/run`, `/proc`, `/sys`, `/dev` mounts (enforced, including via symlink aliases and subpaths)
- Network namespace unshared (no network access)
- PID namespace unshared (mandatory — sandboxed processes have a private process namespace)
- All capabilities dropped (`--cap-drop ALL`)
- Seccomp filter mandatory: signals targeting the in-sandbox Node server (PID 2), the namespace init (PID 1), or their process groups are denied with `EPERM`; alternative delivery mechanisms (`tkill`, `tgkill`, `rt_sigqueueinfo`, `rt_tgsigqueueinfo`, `pidfd_send_signal`) toward protected targets are denied too
- Command-isolation filter mandatory: every command is launched through a native seccomp launcher that additionally denies `setsid`/`setpgid` with `EPERM` — commands and their descendants cannot create or join another session or process group
- Process-group cleanup: when a Bash command completes (or is cancelled), remaining processes in its process group are terminated (SIGTERM, then SIGKILL after a 3 s grace period), so background jobs cannot outlive their command
- The session workspace is the only automatically granted read/write host-directory mount; its parent directories are read-only (synthetic scaffold + `--remount-ro`), the workspace root cannot be renamed or removed from inside the sandbox, and sibling directories are not exposed (see [Writable workspace mount](#writable-workspace-mount))
- Host-side Edit/Write operations are validated against the session workspace (component-aware containment, symlink resolution, new-parent checks, nested-mount shadowing) and refuse anything outside it — an access-control layer, not kernel-enforced isolation (see [Host-side Edit and Write tools](#host-side-edit-and-write-tools))
- Config stored outside sandbox with `0600` permissions

## Workspace identity (session lifecycle)

Every Pi session has a **workspace**: the directory Pi started in. It is the
session's fixed directory boundary and the root of the dedicated read/write
workspace bind that lets the agent edit its own files (see
[Writable workspace mount](#writable-workspace-mount)).

### How the workspace is established

At `session_start`, the extension captures the session's initial working
directory (Pi's authoritative session cwd — never `process.cwd()` or any
per-command cwd) and resolves it into a **workspace identity**:

- the **canonical absolute path** (symlinks resolved, so alias paths and
  equivalent spellings never create divergent identities);
- the **filesystem device and inode numbers** of the resolved directory.

Initialization fails closed with an actionable error when the candidate is
relative, missing, a broken symlink, not a directory, not accessible, or not
writable by the host process. No other directory is ever substituted.

### Why the workspace stays fixed

The identity is captured **once per session** and is immutable for the
session's lifetime. Nothing moves it:

- Bash `cd` (relative or absolute);
- per-command `cwd` requests (each command still runs in its own cwd — the
  workspace is metadata about the session, not about a command);
- tool invocations from nested directories;
- changes to the agent's working directory.

### How workspace identity affects sandbox reuse

Each sandbox instance records the workspace identity it was created for.
Sandbox **reuse** requires the same workspace identity (plus the same config
hash); instances from different workspaces can never be shared. The existing
configuration-hash and generation semantics are unchanged — the workspace is
represented separately as part of the sandbox instance identity, and the
JSONL protocol is untouched.

**Session ownership:** Pi reloads extensions on every session replacement
(`/new`, `/resume`, `/fork`, `/reload`), so each session gets its own
extension runtime and its own `SandboxManager`. Two sessions in the same
directory get independent sandboxes and independent workspace state — there
is no cross-session sandbox sharing by construction.

### Session resumption

The identity is persisted in the session itself (a session custom entry via
`pi.appendEntry` — never in the general project configuration) and recovered
on `resume`/`fork`/`reload`: the **original** session's workspace is
restored and re-validated against the filesystem. A genuinely new session
(`reason: "new"`) always captures a fresh workspace. If the recovered
workspace no longer exists, or a different filesystem object now occupies its
pathname, the session's sandbox execution refuses with a clear error instead
of adopting the replacement.

### Workspace changes outside the sandbox

Host-side operations (rename, delete, recreate, symlink swap) on the
workspace directory are handled separately for running vs. new sandboxes:

- an **already-running sandbox** is unaffected — its Bubblewrap mount refers
to the original filesystem object regardless of later host-path changes, and
keeps working;
- **sandbox recreation** (config change, server death, …) re-validates the
workspace identity first. A removed or replaced workspace refuses creation;
the extension never silently mounts a replacement directory.

## Writable workspace mount

The session workspace is mounted into the sandbox as a **dedicated read/write
bind** — the only automatically granted read/write host-directory mount. This
is what lets the agent create, modify, and delete its own project files through
the sandboxed bash tool. Everything else stays read-only.

### How the mount is built

The mount is generated automatically from the session's **workspace identity**
(see [Workspace identity](#workspace-identity-session-lifecycle)) — never from
a per-command `cwd`, never from `projectPath`, and never from a
user-configurable mount entry. At sandbox creation the extension:

1. re-validates the workspace identity against the filesystem (a removed or
   replaced directory fails closed);
2. builds a synthetic parent scaffold and puts a **read-only tmpfs** at the
   shallowest synthetic ancestor of the workspace;
3. bind-mounts the workspace directory **read/write** at its own path;
4. remounts the synthetic ancestor **read-only** (`--remount-ro`).

Because the workspace is a mount point, it cannot be renamed or removed from
inside the sandbox (`mv`/`rmdir` fail with "Device or resource busy"), and its
parent directories are read-only. The workspace therefore cannot be moved out
from under the session, and sibling project directories are not exposed — the
synthetic parent scaffold is empty rather than a view of the host's real parent.

### Why a read-only tmpfs parent (not `--chmod`)

Parent protection uses a read-only **mount**, not `--chmod`. Empirically
(bubblewrap 0.13.1), synthetic directories bwrap creates are owned by the mapped
user, so `--chmod 0555` is trivially reverted from inside the sandbox with
`chmod u+w` — after which the workspace's parent can be renamed, moving the
workspace. A read-only mount cannot be reverted that way. `--remount-ro` is
non-recursive, so the workspace bind stacked on top stays read/write, and the
read-only enforcement applies only to the synthetic scaffold — never to any
host-backed path (remounting a bind-mounted host path read-only would mutate
the host inode's mode, so host-backed mounts are never chmod'ed or remounted).

### Legacy read-only project mounts

A config that still contains a read-only mount whose `source` and `target` both
equal the workspace path (the shape auto-generated before writable-workspace
support) is recognized as the legacy project self-bind and **omitted** — the
writable workspace bind replaces it. Any other mount targeting the workspace
root is a conflict and fails startup (below).

### Failures (all fail closed)

Sandbox startup is refused — never silently worked around — when:

- a mount other than the legacy self-bind targets the workspace root
  (**conflicting mount**);
- a configured mount covers a **strict ancestor** of the workspace with anything
  other than `ro-bind` (**writable-ancestor conflict**) — the workspace's
  parents must be non-writable;
- a nested mount's destination does not already exist **inside** the workspace
  (the extension never creates directories inside the workspace just to mount
  over them);
- an `ro-bind` source does not exist on the host;
- the workspace no longer exists or was replaced (dev/inode mismatch) — see
  [Workspace identity](#workspace-identity-session-lifecycle).

There is no read-only fallback and no unsandboxed path: if the workspace mount
cannot be built exactly as specified, the command does not run.

### What stays true

- Other configured mounts keep their permissions: `ro-bind` stays read-only
  (including nested mounts inside the workspace), `tmpfs` stays writable,
  `session-tmp` stays the per-runtime `/tmp`.
- The workspace bind is **not** part of the config hash — the workspace is
  session-scoped and immutable, so config-reload semantics are unchanged.
- The signal-isolation and command-isolation seccomp filters, the cancellation
  path, and process-group cleanup are all unchanged — the workspace mount does
  not touch process topology.

## Host-side Edit and Write tools

Pi's built-in **Edit** and **Write** tools operate on the **host** filesystem —
not inside the Bubblewrap sandbox. The extension keeps Pi's built-in
implementations (schema, argument preparation, exact-match replacement,
filename-spelling fallback, diff and patch generation, renderers, per-file
mutation queues, abort handling) and wraps their filesystem operations with
**workspace validation**, so host-side edits and writes cannot escape the
session workspace. The **Read** tool is left completely unchanged.

Bash (sandboxed) and Edit/Write (host-side) operate on the **same** workspace
directory, so a file Bash creates is immediately visible to Edit/Write and vice
versa; when a tool batch mixes them, sequential execution (below) keeps their
filesystem effects ordered — a Bash command's process-group cleanup settles
before a following Edit/Write, and an Edit/Write completes before a following
Bash.

### What is validated

Every filesystem operation (Edit's `access`/`readFile`/`writeFile`, Write's
`mkdir`/`writeFile`) is validated against the fixed session workspace identity
immediately before it runs, and **re-validated on every operation** — a path
that passed an earlier check is not assumed to still be valid at write time:

- **Lexical containment**: the path must be inside the canonical workspace
  (component-aware — a sibling like `/project-a-evil` is NOT inside
  `/project-a`); `..` components are normalized and checked against the
  boundary.
- **Symlink resolution**: existing targets are resolved through symlinks and
  must remain inside the workspace. A symlink (or an intermediate component)
  that escapes the workspace, points at an unavailable host path, is dangling,
  or forms a loop is rejected.
- **New targets**: Write can create files and nested directories that do not
  yet exist. The nearest existing ancestor is resolved and must be inside the
  workspace and be a directory; dangling symlink components are rejected.
- **Nested mount shadowing**: a configured mount nested inside the workspace
  makes Bash see a *different* filesystem object there. Host-side Edit/Write
  refuse paths at or beneath such a destination (the mount plan is the
  authoritative source for these, read from the workspace's project config)
  rather than silently mutating the underlying host directory.

Relative paths keep Pi's existing working-directory resolution; the workspace
boundary is independent of the current cwd. Rejected operations never touch any
file outside the workspace, and a rejection is never reported as "file not
found" — so Edit's filename-fallback logic cannot mask a policy rejection as a
missing file.

### Sequential execution

Edit and Write are registered with `executionMode: "sequential"`. When an
assistant-message tool batch contains either Edit or Write, Pi's agent loop runs
the **entire batch sequentially** in the model's original order — so a Bash
command in the same batch cannot modify a path concurrently with a host-side
edit/write, a Bash command's process-group cleanup completes before a following
Edit/Write (and Edit/Write completes before a following Bash). Bash-only and
Read-only batches keep their normal parallel behaviour. This is a per-tool
setting, not a global change to Pi's tool execution configuration.

### Consistency with the running sandbox

Edit/Write and the sandbox derive their mount policy from the **same project
config**, and the two stay consistent. Edit/Write re-read the workspace's
current config on **every operation**, so they enforce the policy the config
describes right now. The running sandbox is kept consistent with that config by
the **config-hash check**: each instance records the hash of the config it was
built from, and the next bash call whose hash differs **replaces** the instance
— so the two views converge at the first bash call after any config edit.

The only window in which they can differ is between a config edit and the next
bash call (Edit/Write never trigger a recreation), and that divergence is
benign and self-healing in both directions: adding a nested mount only makes
Edit/Write protect a destination slightly early (safe over-restriction), and
removing one only lets a host-side write touch a path the still-running sandbox
sees as its *mount source* — never the host directory underneath — after which
the recreation makes the host path authoritative, exactly as the new config
intends. Neither direction can escape the sandbox or corrupt its view. A failed
recreation leaves the old instance unreachable (bash keeps refusing) while
Edit/Write enforce the current config; an **invalid** config fails both
Edit/Write and bash closed.

### Scope and limits (not a kernel-enforced boundary)

This validation is an **additional access-control layer, not a kernel-enforced
filesystem boundary**. A theoretical race remains if another host process
replaces a symlink or directory between a validation and the operation it
guards. Sequential execution, the per-file mutation queues, re-validating at
each operation, and the fixed workspace identity narrow the practical window but
do not eliminate it; other Pi sessions and external host processes can still
modify the workspace concurrently. Protection against hostile concurrent host
processes would require filesystem-enforced isolation.

## Signal isolation (seccomp)

Every sandbox is launched with a compiled seccomp-BPF filter passed to Bubblewrap via `--seccomp FD` (the manager writes the program to an inherited pipe on fd 3 and closes it). The filter is **mandatory and non-configurable**: if it cannot be built or installed, sandbox startup fails — there is no unsandboxed or unfiltered fallback.

### Process topology (verified empirically)

Inside the sandbox's private PID namespace:

| PID | Process | Protected? |
|-----|---------|------------|
| 1 | Bubblewrap helper (namespace init — its death tears down the whole namespace) | ✅ yes |
| 2 | Persistent Node server (~7 threads; main thread tid = 2) | ✅ yes |
| ≥ 3 | Bash command children (spawned detached: own session/group, pgid = sid = own pid) | ❌ no |

### Policy (default action: `ALLOW`)

| Syscall | Denied when | Action |
|---------|-------------|--------|
| `kill(pid, sig)` | `pid ∈ {1, 2, -1, -2}` | `EPERM` |
| `tkill(tid, sig)` | always | `EPERM` |
| `tgkill(tgid, tid, sig)` | `tgid ∈ {1, 2}` | `EPERM` |
| `rt_sigqueueinfo(pid, …)` | `pid ∈ {1, 2, -1, -2}` | `EPERM` |
| `rt_tgsigqueueinfo(tgid, …)` | `tgid ∈ {1, 2}` | `EPERM` |
| `pidfd_send_signal(…)` | always | `EPERM` |

Rationale:

- `kill(1)`/`kill(2)`: killing the namespace init destroys the whole sandbox (including the server); killing PID 2 kills the server directly.
- `kill(-1)`: the broadcast form reaches every process except namespace init — including the server. `kill(-2)`: targets PGID 2 (the server's group); defensive, no such group exists today.
- `kill(0)` (the caller's own process group) is **allowed**: commands run detached, so they can never be in the server's group.
- Negative targets ≤ `-3` name other process groups and are **allowed** — this is exactly the `kill(-childPgid, SIGTERM/SIGKILL)` pattern the Node server uses to cancel commands.
- `tkill` is blocked unconditionally: it targets a thread by tid, and the server's worker-thread tids are dynamic; killing any of its threads is a threat (killing the main thread terminates the whole process). Nothing legitimate in this environment uses `tkill`.
- `tgkill`/`rt_tgsigqueueinfo` are filtered by `tgid`: all server threads share tgid 2, so blocking `tgid ∈ {1, 2}` protects every thread of the server and the init helper.
- `pidfd_send_signal` is blocked unconditionally: its first argument is a file descriptor, not a pid, so it cannot be filtered by target. (`pidfd_open` itself remains allowed — without `pidfd_send_signal` a pidfd cannot deliver signals.)
- The kernel truncates the 64-bit pid argument to `s32`, so the filter compares only the low 32 bits of `arg0` — this also catches truncation tricks like `kill(0x100000002)` (treated by the kernel as `kill(2)`).

All denials return `EPERM` (errno 1); a denied operation never kills the caller — the command just sees a normal error.

### What is preserved

- Bash job control: `kill <child-pid>`, `wait`, job termination — all untouched.
- Node's cancellation path: `process.kill(-childPgid, SIGTERM/SIGKILL)` (pgid ≥ 3) still works, including the 3 s SIGKILL escalation.
- The JSONL protocol and persistent-server behaviour: rejected signalling attempts do not disturb the server; subsequent requests keep working (covered by `test/security.test.ts`).

### Scope

This filter provides **signal isolation only**. It does not protect process memory or other resources — a command cannot read the server's memory through any syscall the filter touches, but broader process-memory protection (e.g. Yama LSM, `PR_SET_PTRACE` restrictions, cgroup limits) is explicitly out of scope for this layer and can be evaluated separately. It also does not restrict process-group *membership* changes — that is the job of the command-isolation filter below.

## Command isolation (process-group isolation)

The signal-isolation filter protects *who can be signalled*. It does not stop a command from *moving itself out of the process group the server's cancellation targets* — a `setsid` or `setpgid` call would let a background child escape both the SIGTERM and the SIGKILL escalation. Command isolation closes that gap with a second, independent seccomp filter installed per command.

### How it works

The extension ships a small native launcher (`launcher/command-launcher.c`, prebuilt per supported architecture in `launcher/bin/`). The in-sandbox server no longer spawns `/usr/bin/bash` directly; it spawns the launcher, which:

1. reads a compiled cBPF program from an inherited per-command pipe (fd 3);
2. validates it (non-empty, whole instructions, within the kernel limit);
3. enables `PR_SET_NO_NEW_PRIVS` and installs the program as an **additional** seccomp filter (filters stack; restrictions are cumulative; they are inherited across fork/exec and survive execve);
4. closes the descriptor and replaces itself with Bash via `execve()`.

The launcher **never forks** and never creates a session or process group of its own. Any failure (missing/invalid filter, prctl failure, execve failure) prints a diagnostic to stderr and exits non‑zero **without executing Bash** — there is no unfiltered fallback path.

### Policy (default action: `ALLOW`)

| Syscall | Denied when | Action |
|---------|-------------|--------|
| `setsid()` | always | `EPERM` |
| `setpgid()` | always | `EPERM` |

The `setpgrp()` library interface is covered as well: on Linux glibc implements it via `setpgid(0, 0)`, and neither supported ABI has a separate `setpgrp` syscall.

Why these two:

- `setsid()` creates a new session **and** a new process group — the classic daemonization escape from the group the server cancels.
- `setpgid()` creates a process group or moves a process into another one — the same escape via job-control-style group manipulation.
- Everything else remains allowed: ordinary child creation (`fork`/`clone`/`vfork`), `execve`, `getpgid`/`getsid`, waiting, and signalling of own children all keep working (verified by `test/command-isolation-integration.test.ts`).

### Why the ordering matters

The server spawns the launcher with Node's `detached: true`, so the command's session and process group are established (by `setsid` in the forked child, before exec) **before** the launcher exists — while only the sandbox-wide signal filter is active. The command filter is installed afterwards and therefore cannot undo the group membership the server's cancellation (`kill(-childPgid, SIGTERM/SIGKILL)`) relies on. Because the launcher only installs a filter and `execve()`s (no fork, no group changes), **PID, PGID and SID are preserved**: the PID the server tracks remains the PID of Bash, and the group the server signals remains the command's group.

The launcher binary is mounted read-only at `/opt/pi-bwrap/command-launcher` (outside the writable session `/tmp`). The compiled filter is delivered to the server through the trusted startup channel (a `bwrap --setenv` variable, base64), decoded once at startup, and handed to each launcher on a per-command pipe — the filter is never exposed through the writable `/tmp` mount. The server refuses to start without a valid filter (fail closed).

### Compatibility restrictions (intentional)

Denying `setpgid()`/`setsid()` is not harmless to every program — it is a real restriction on process-group management:

- The `setsid(1)` utility and anything calling `setsid()`/`setpgid()` directly (e.g. double-fork daemons, some process supervisors like `systemd-run`, shells with interactive job control enabled via `set -m`) will see `EPERM` and may fail or behave differently.
- Ordinary non-interactive Bash usage — pipelines, command substitution, subshells, background jobs (`&` + `wait`), `nohup`, `trap` — is unaffected: none of these require the denied syscalls.
- Background processes started with `&`/`nohup` stay in the command's process group. The filter **prevents membership changes**; terminating those processes is the job of the server's process-group cleanup, which runs both on explicit cancellation and when the Bash leader exits normally (see [Command cancellation](#command-cancellation)). Because `setsid()`/`setpgid()` are denied, no descendant can move out of the group the cleanup signals.

### Relationship to the signal-isolation filter

The two policies are logically independent programs:

| Filter | Scope | Installed by | Responsibility |
|---|---|---|---|
| Signal isolation | Entire sandbox (server + commands) | Bubblewrap at startup | Protect the persistent server from signalling |
| Command isolation | Each command + its descendants | The launcher, per command | Prevent session/process-group escape |

They stack: a command runs under both. The signal-isolation policy is never modified by command-isolation concerns and vice versa.

## Command cancellation

When Pi aborts a Bash invocation (the caller's `AbortSignal` fires), the extension does not merely abandon the host-side promise — it terminates the actual command inside the sandbox.

### Propagation through the JSONL protocol

1. The extension passes the caller's `AbortSignal` to the protocol client when sending the `exec` request. The command ID is generated at submission time and travels with the `exec` message.
2. If the signal is **already aborted**, the request is rejected immediately and **no `exec` message is sent** — Bash is never launched.
3. If the signal fires while the command is running, the client:
   - marks the request as cancellation-requested (repeated abort events are harmless — exactly one cancellation is ever sent);
   - writes **one `cancel` JSONL message** carrying the **same command ID** as the original `exec` (no second identifier, no separate channel — both messages travel the same stdin stream, so their order is guaranteed);
   - rejects the caller's promise with the existing `aborted` error convention.
4. The in-sandbox server receives the `cancel`, looks the command up, and runs its cancellation logic (below).

### Command IDs and lifecycle correlation

Every command has exactly one lifecycle entry on the server, created **when the exec request is accepted** — before the Bash process exists. The entry tracks a phase (`validating` → `running` → `cleaning` → `done`) plus cancellation state. A `cancel` message references the same ID as the `exec`, so cancellation can never be confused with another command, even when commands overlap. A command is **not complete merely because the Bash leader exited**: while process-group cleanup is pending the entry stays registered (phase `cleaning`), and the `exit` message is sent only once cleanup reaches a terminal condition.

### Process-group cleanup: SIGTERM → SIGKILL escalation

Every Bash invocation owns a **dedicated process group**: the server spawns each command `detached` through the native launcher (pgid = sid = the command's own pid), and the launcher preserves pid/pgid/sid across `execve()`. Because the command-isolation filter denies `setsid()`/`setpgid()`, no descendant can leave that group — so the recorded command pid doubles as the process-group id that cleanup signals.

Cleanup is a **single idempotent mechanism**, shared by explicit cancellation, timeouts (which reject through cancellation), and normal Bash completion:

1. **Trigger.** Cancellation triggers cleanup while the command is running. Normal completion triggers cleanup when the Bash leader's `exit` event fires and the process group still has members (checked with signal 0 against the negative pgid). Cleanup is deliberately initiated on the leader's *exit* event, not on stdout/stderr `close`: background descendants may inherit the output pipes and keep them open after the leader exits, so waiting for stream closure could leave them running indefinitely.
2. **SIGTERM** is sent to the process group.
3. A **3-second grace period** starts. If the group disappears during it, the request completes **early** — there is no reason to burn the full grace period.
4. If members remain (e.g. `trap '' TERM`), a **SIGKILL** to the same group is sent after the grace period.
5. The server keeps checking for the group's disappearance, **bounded by a cleanup deadline** (5 s after SIGKILL); the request then completes regardless, so processes stuck in uninterruptible kernel sleep can never hang a request forever.
6. The command is reported **exactly once**, carrying the **Bash leader's original exit code/signal** — processes terminated during cleanup never overwrite it.

The escalation is armed **once** per command: duplicate cancel messages are idempotent, a cancel arriving while automatic cleanup is already running is recognised as a no-op (the entry is still registered, so it is found and honoured), and the leader's exit handler never arms a second escalation when termination is already in progress. Output produced by background descendants during cleanup continues to be streamed to the host.

Exit-code semantics:

| Bash leader result | Background cleanup | Reported exit code |
|---|---|---:|
| Normal exit 0 | children SIGTERMed | 0 |
| Normal exit 1 | children SIGTERMed | 1 |
| Normal exit 0 | SIGTERM followed by SIGKILL | 0 |
| Killed by SIGTERM | remaining members cleaned up | 143 |
| Killed by SIGKILL | remaining members cleaned up | 137 |

For explicit host-side cancellation, the caller-facing `aborted` rejection behaviour is unchanged (the caller's promise rejects the moment the signal fires, independently of when server-side cleanup finishes).

### Completion timing

For normal completion, the `exit` message — and therefore the host's Bash invocation result — is sent only after process-group cleanup reaches a terminal condition. A Bash call that left background processes behind therefore completes once those processes have been terminated: SIGTERM-terminable children typically cost a fraction of a second (early completion), while SIGTERM-ignoring children cost the full 3 s grace period plus SIGKILL. This prevents a tool call from “completing” while background processes are still running or still holding its output pipes.

### Cancellation during command startup

Before launching Bash, the server validates the working directory with a
`stat()` call (no shell process is involved — an earlier implementation used a
throwaway `test -d` bash probe, which was a shell-injection vector and spawned
a process outside the command-isolation launcher). Cancellation can arrive
during that validation window — historically a gap where the cancel found no
running command and was lost, after which the command would start anyway.
This is closed:

- the lifecycle entry exists from the moment the exec is accepted (phase `validating`);
- a cancel arriving during validation is **recorded**, the validation process is stopped, and the actual Bash command is **never started**; the server reports completion exactly once (exit `143`, mirroring a SIGTERM termination);
- a command never starts after its cancellation has been accepted.

### Caller rejection vs. server-side cleanup

Cancellation separates two lifecycles:

- **Caller lifecycle**: the execution promise rejects with `aborted` the moment the signal fires — the caller is not kept waiting for the kill to land.
- **Protocol lifecycle**: the client keeps tracking the request internally until the server reports the command's exit, *even though the caller's promise has already settled*. This prevents stale pending requests and ensures late `data`/`exit` messages for the cancelled command are consumed safely instead of disrupting subsequent commands. If the sandbox dies during cancellation, all tracked requests are cleaned up — the client never waits indefinitely for an exit that will never arrive.

The persistent sandbox remains fully operational after any cancellation: cancelled commands are cleaned up server-side and the next command runs on the same instance (no restart).

### Limitations

- Cancellation and completion cleanup target the command's **process group**. Historically, a command that deliberately **detached** from its process group (e.g. `setsid`, `setpgid`, or a double-fork daemon) could escape both the SIGTERM and the SIGKILL escalation. That escape route is closed: the command-isolation filter (see [Command isolation](#command-isolation-process-group-isolation)) denies `setsid`/`setpgid` with `EPERM`, so no descendant can leave the group the cleanup signals.
- This is **process-group containment, not a substitute for stronger cgroup-based process containment**: processes stuck in uninterruptible kernel sleep (D state) may not disappear immediately even after SIGKILL — the bounded cleanup deadline lets the request complete anyway.
- Process-group signalling has a **theoretical PID/PGID-reuse limitation**: if the group's pid were reused for a new process group within the cleanup window, the existence check or an escalation signal could target the wrong group. In a fresh PID namespace with sequential pid allocation this does not occur in practice; termination state always stays associated with the original command request.
- On server exit, pending escalations are dropped: Bubblewrap tears down the whole namespace when the server dies, so nothing needs escalating. Shutdown drains bounded: in-flight cleanup is allowed to finish within the drain window, and a forced exit follows if the deadline is reached.

## Testing

```bash
# Run unit + integration + security tests (spawns real sandboxes)
node --experimental-strip-types --test test/*.test.ts
```

Cancellation coverage:

- `test/client.test.ts` — host-side client: abort lifecycle, JSONL cancel message shape/ID correlation, pending-request and listener cleanup, post-abort output handling, server disconnection, cancel-delivery failure;
- `test/server-cancellation.test.ts` — in-sandbox server: cancellation during working-directory validation, duplicate cancels, SIGTERM/SIGKILL escalation timing, process-group cleanup (survivors that outlive the Bash leader; completion waits for cleanup), exactly-one-exit guarantee;
- `test/server-cleanup.test.ts` — in-sandbox server: normal-completion process-group cleanup (no children, one/multiple background children, natural child exit during the grace period, SIGTERM-ignoring child → SIGKILL escalation, late output delivered during cleanup, closed output pipes still detected), cancellation/cleanup interaction (idempotent no-op, no duplicate timers), lifecycle correctness (entry registration/removal, exactly one exit, spawn failures leave no stale entries), process-group existence checks;
- `test/cancellation-integration.test.ts` — end-to-end with real Bubblewrap + seccomp: abort through the full manager stack, SIGKILL escalation for a SIGTERM-ignoring command, validation-phase abort, sandbox persistence across cancellations, disposal;
- `test/security.test.ts` — verifies the seccomp filter permits the server's `kill(-pgid)` cancellation pattern while blocking signals toward the server/init;
- `test/command-isolation.test.ts` — unit tests for the command-isolation filter: setsid/setpgid denial, permitted operations (fork/execve/getpgid/getsid/prctl), per-architecture syscall tables with cross-ABI collision guards, architecture gate;
- `test/launcher.test.ts` — the native launcher in isolation: valid/empty/malformed/kernel-rejected/missing filter handling (fail closed, bash never executes), cwd/env/argument-boundary preservation, no-fork, PID/PGID/SID preservation across execve, and enforcement of the installed filter;
- `test/command-isolation-integration.test.ts` — real Bubblewrap with both filters: normal shell operation (pipelines, substitution, subshells, background jobs), raw setsid/setpgid denials, setsid utility failure, nohup children staying in the group, controls (getpgid/getsid/fork), cancellation through the launcher, and the unchanged signal-isolation policy.
- `test/command-cleanup-integration.test.ts` — real Bubblewrap with both filters: background-process termination verified from the HOST /proc (single/multiple children, SIGTERM-ignoring escalation), exit-code preservation (0 and 1), late output delivery, closed-pipe detection, cancellation and timeout behaviour through the shared cleanup, persistent-server reuse, and bounded dispose() during in-flight cleanup.
- `test/workspace.test.ts` — workspace identity and session lifecycle: canonicalization and fail-closed validation of the initial directory (symlinks, missing, files, permissions, relative paths), replacement/removal detection via dev/inode, identity equality, SandboxManager workspace gating and immutability, session capture/resume/reload recovery from persisted session entries, factory wiring (mock `ExtensionAPI`), and real-sandbox checks that the instance carries the workspace identity independently of per-command cwd while a running sandbox stays unaffected by host-path replacement.
- `test/workspace-mount-integration.test.ts` — real Bubblewrap workspace-mount behavior: workspace writes (create/modify/mkdir/rename/remove) persist to the host and the persistent server stays functional; parent directories are non-writable; the workspace root cannot be renamed or removed; sibling project directories are inaccessible; system directories stay read-only; the host config is inaccessible and unmodified; a nested read-only mount inside the workspace rejects writes (including through symlinks); a read-only parent mount can contain the writable workspace; session `/tmp` stays writable, independent of the workspace, and isolated between instances; and startup fails closed on a conflicting workspace-root mount, a missing nested destination, a writable ancestor, and a removed workspace.
- `test/path-validation.test.ts` — the shared workspace path validator: component-aware containment, existing/new target resolution, symlink escapes/dangling/loops, `..` normalization, nested-mount shadowing (including adjacency and symlink-into-mount), and the workspace identity gate (missing / established / replaced / failed initialization).
- `test/edit-write-tools.test.ts` — the real built-in Edit and Write tools with the guarded operations: in-workspace edits/writes (multiple edits, relative/absolute paths, nested directory creation, internal symlinks, filename-spelling fallback, diff/patch details, abort signals, mutation-queue serialization) and refusals (outside workspace, `..` escape, symlink escape, dangling symlink, nested ro-bind/tmpfs destinations) that leave external files untouched.
- `test/sequential-execution.test.ts` — real Pi agent-loop batch execution with a mocked stream function: mixed Bash/Edit/Write batches run entirely sequentially in source order (each tool fully settles before the next begins); Bash-only/Read-only batches keep their parallel behaviour; the extension does not globally serialize tool execution.
- `test/extension-registration.test.ts` — the real extension factory through a mock `ExtensionAPI`: bash/edit/write replace the built-ins (read stays built-in and unregistered), original schemas/renderers/argument-normalization preserved, edit/write sequential + bash default, the workspace identity flows from `session_start` into the guarded operations, Edit/Write fail closed when workspace initialization failed, and the factory is a no-op without `PI_SANDBOX_MODE`.
- `test/mount-awareness.test.ts` — end-to-end nested-mount awareness: the manager reports nested-mount destinations from the workspace's project config, and Edit/Write refuse paths beneath them while ordinary workspace files remain editable.
- `test/full-stack-integration.test.ts` — real Bubblewrap + host-side Edit/Write over one shared workspace: Bash and Edit/Write observe consistent workspace contents (bash creates → edit modifies → bash reads; write creates → bash reads; a long mixed sequence; a fresh sandbox sees a host edit); Bash-created attack vectors (escaping / file-replacing / looping / dangling symlinks, a symlink into a nested read-only mount) and model-supplied escapes (`..`, absolute, sibling-prefix names) are refused with external files untouched, while internal symlinks are followed correctly; Edit/Write track config changes immediately while the running sandbox converges at the next bash call, and an invalid config fails both closed; two sessions over one project directory keep independent sandboxes and session `/tmp`; and a background writer cannot keep mutating the workspace after its Bash invocation completes.
- `test/sequential-real-tools.test.ts` — the real registered extension tools (bash executing in a live sandbox, edit/write host-side) driven through the real Pi agent loop: mixed Bash/Edit/Write batches run entirely sequentially in source order and the tools cooperate on one workspace — bash's cleanup settles before a following edit/write, and a write's file is visible to a following bash.

## Architecture

```
Pi process
└── Bash sandbox extension
    ├── SandboxManager (per-runtime)
    │   └── Map<projectPath, SandboxInstance>
    │       ├── Bubblewrap child process
    │       │   └── mounts: workspace (rw), server.mjs + command-launcher (ro), /tmp (rw)
    │       ├── Protocol client (JSONL over pipes)
    │       └── Host /tmp/pi-bwrap-XXXXXX directory
    │
    ├── Host-side Edit/Write wrappers (built-in tools, unchanged logic)
    │   └── every fs operation validated against the session workspace identity
    │       (+ nested-mount destinations) before it runs; edit/write sequential
    │
    └── In-sandbox Node server (long-lived)
        └── Per command: spawn command-launcher (detached, filter on fd 3)
            └── launcher installs command-isolation seccomp filter, then
                execve()s /usr/bin/bash --noprofile --norc -c <cmd>
            (tracked by command ID from acceptance until process-group
             cleanup completes; cleanup = SIGTERM/SIGKILL to the command's
             process group, shared by cancellation and normal completion)
```

### End-to-end data flow (one authoritative workspace identity)

1. Pi establishes the session workspace; the extension captures its canonical
   identity **once** at `session_start` (see [Workspace identity](#workspace-identity-session-lifecycle)).
2. `SandboxManager` creates/reuses the sandbox for the project, mounting that
   identity read/write (and protecting its parents read-only).
3. Bash commands run inside Bubblewrap against the mounted workspace.
4. Edit/Write run through Pi's built-in implementations on the host; every
   filesystem operation is validated against the **same** captured identity
   (plus nested-mount destinations read from the same project config).
5. Sequential execution coordinates mixed Bash/Edit/Write batches.
6. `session_shutdown` disposes the sandbox and its temporary resources.

The captured identity is the single source of truth for both the sandbox mount
and the Edit/Write boundary — there is no second, divergent workspace
definition, and neither side ever derives the workspace from a per-command cwd
or `process.cwd()`.

Request lifecycle (one command):

```
Host                                      Sandbox
  │ 1. exec {id, command, cwd}  ───────────▶  │
  │                                          │ 2. register id (phase: validating)
  │                                          │ 3. validate cwd (stat)
  │                                          │ 4. spawn launcher detached + filter fd 3
  │                                          │    (launcher: install filter → execve bash;
  │                                          │     pid/pgid/sid unchanged)   (phase: running)
  │ 5. data {id, base64}        ◀───────────  │    (output streamed; continues during
  │                                          │     cleanup)
  │ 6. [abort] cancel {id}     ───────────▶  │ 6a. leader exits, group empty → exit
  │                                          │ 6b. leader exits with survivors, or
  │                                          │     cancel → SIGTERM → group (3 s) →
  │                                          │     SIGKILL (phase: cleaning)
  │ 7. exit {id, code, signal} ◀────────────  │    (exactly one exit, reported after
  │                                          │     cleanup completes; leader's code)
```

## Limitations (V1)

- Only the session workspace is writable. Other project directories and all other host paths remain read-only, and there is no general-purpose read/write bind type — the workspace bind is granted automatically from the session workspace identity and nothing else (see [Writable workspace mount](#writable-workspace-mount))
- No persistent shell state (`cd` and variables don't persist across calls)
- No network access
- No seccomp-based resource limits (CPU/memory); the seccomp filters restrict signal delivery and session/process-group membership changes only (see [Signal isolation](#signal-isolation-seccomp) and [Command isolation](#command-isolation-process-group-isolation))
- Commands within one sandbox can disrupt each other through the filesystem (signal-based disruption of the server is blocked; commands can still target each other's processes — all command PIDs are ≥ 3 and unprotected by design)
- Programs that require creating/joining a separate session or process group (the `setsid` utility, interactive job control, some process supervisors) are restricted by the command-isolation filter — see [Compatibility restrictions](#compatibility-restrictions-intentional)
- Host-side Edit/Write validation is an access-control layer, not kernel-enforced isolation: a hostile concurrent host process can still race a symlink/directory swap between a validation and the operation it guards (see [Host-side Edit and Write tools](#host-side-edit-and-write-tools))

## Fail-closed behavior

The extension refuses to execute when:

- Config file is missing → a default config is generated automatically for the project (first-run convenience); execution proceeds with the generated policy
- Config file exists but is invalid (bad JSON, schema violation, legacy `pid: false`, symlinked or foreign-owned file, denied mount source) → refusal with details; the file is never silently overwritten
- Config exists but a mount source doesn't exist on host → startup failure
- Workspace invalid at session start (relative, missing, broken symlink, not a directory, not accessible, not writable) → sandboxed execution unavailable for the session with an actionable error; no substitute directory
- Workspace removed or replaced (different dev/inode at the same pathname, symlink swap) before sandbox creation/recreation → refusal; a replacement directory is never silently mounted
- Workspace mount plan invalid (a conflicting mount targets the workspace root, a non-`ro-bind` mount covers a strict workspace ancestor, a nested mount's destination is missing inside the workspace, or an `ro-bind` source is missing) → startup refused with details; the workspace is never silently remounted read-only or dropped
- Bubblewrap fails to start → no fallback to unsandboxed bash
- Server crashes → pending commands rejected; the dead instance is replaced automatically on the next bash call (no manual intervention needed)
- Edit/Write target a path outside the session workspace, escape via a symlink, or lie beneath a nested mount destination → refusal; the operation never touches a file outside the workspace. A failed workspace initialization refuses every Edit/Write operation (no fallback to the cwd or an unsandboxed write)

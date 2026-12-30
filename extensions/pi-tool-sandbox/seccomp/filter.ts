/**
 * Seccomp filter builder for the pi-tool-sandbox extension.
 *
 * This module produces TWO logically independent cBPF seccomp programs:
 *
 * 1. The SIGNAL-ISOLATION filter ({@link buildSeccompFilter} / {@link
 *    buildHostSeccompFilter}), applied sandbox-wide by Bubblewrap at
 *    startup. It prevents sandboxed commands from signalling or terminating
 *    the persistent Node server (and the Bubblewrap PID-1 helper), while
 *    preserving Bash's ability to manage its own child processes and Node's
 *    process-group cancellation (kill(-pgid, SIGTERM/SIGKILL)).
 *
 * 2. The COMMAND-ISOLATION filter ({@link buildCommandIsolationFilter} /
 *    {@link buildHostCommandIsolationFilter}), installed per command by the
 *    native launcher (launcher/command-launcher.c) on top of the signal
 *    filter. It denies setsid(2) and setpgid(2) with EPERM for Bash and all
 *    its descendants, so a command cannot establish a new session or create/
 *    join a different process group — closing the process-group escape
 *    routes (setsid, double-fork supervisors) that the signal filter alone
 *    cannot cover. Ordinary child creation, execve, getpgid/getsid and all
 *    other syscalls remain allowed.
 *
 * Both policies share the architecture-gating and syscall-number resolution
 * machinery below. The two programs are kept strictly separate: the signal
 * filter is never modified by command-isolation concerns and vice versa.
 *
 * The output is a byte buffer in the format accepted by Bubblewrap's
 * `--seccomp FD` option: a sequence of little-endian `struct sock_filter`
 * instructions (code:u16, jt:u8, jf:u8, k:u32 — 8 bytes each), which the
 * kernel accepts for SECCOMP_SET_MODE_FILTER.
 *
 * ── Process topology this filter protects (verified empirically) ──────────
 * Inside the sandbox's private PID namespace:
 *   PID 1  — the Bubblewrap helper process. It remains as the namespace's
 *            init; if it dies, the whole PID namespace is torn down and the
 *            Node server dies with it. It shares PGID=1/SID=1 with Node.
 *   PID 2  — the persistent Node server (~7 threads; main thread tid == 2).
 *   PID ≥3 — bash command children, spawned detached (own session/group,
 *            pgid == sid == own pid), parented by the Node server.
 *
 * ── Policy (default action: ALLOW) ────────────────────────────────────────
 *   kill(pid, sig)              EPERM when pid ∈ {1, 2, -1, -2}
 *   tkill(tid, sig)             EPERM always
 *   tgkill(tgid, tid, sig)      EPERM when tgid ∈ {1, 2}
 *   rt_sigqueueinfo(pid, ...)   EPERM when pid ∈ {1, 2, -1, -2}
 *   rt_tgsigqueueinfo(tgid,...) EPERM when tgid ∈ {1, 2}
 *   pidfd_send_signal(...)      EPERM always
 *
 * Rationale:
 *   - PID 1 and PID 2 are the only processes that must never be signalled
 *     by sandboxed commands. Positive targets other than 1/2 can only be
 *     the caller's own descendants (bash managing its jobs).
 *   - pid == -1 is the broadcast form ("every process except init"), which
 *     reaches the Node server; pid == -2 targets PGID 2 (defensive — no
 *     such group exists today, but blocking it costs nothing).
 *   - pid == 0 (caller's own process group) is allowed: bash commands are
 *     spawned detached, so they can never be in the Node server's group.
 *   - Negative targets ≤ -3 name other process groups; the Node server's
 *     cancellation path uses kill(-child_pgid) with child pgid ≥ 3 and must
 *     keep working.
 *   - tkill is blocked unconditionally: it targets a thread by tid, and the
 *     Node server's worker-thread tids are dynamic (not knowable at filter
 *     build time). Killing any of its threads is a threat (killing the main
 *     thread terminates the whole process — verified empirically). Nothing
 *     legitimate in this environment uses tkill.
 *   - tgkill/rt_tgsigqueueinfo are filtered by tgid: all Node server threads
 *     share tgid 2, so blocking tgid ∈ {1, 2} protects every thread of the
 *     server and the bwrap helper while leaving other thread groups alone.
 *   - pidfd_send_signal is blocked unconditionally: its first argument is a
 *     file descriptor, not a pid, so it cannot be filtered by target; it is
 *     the only way to signal through a PID file descriptor, and nothing
 *     legitimate in this environment uses it. (pidfd_open itself is left
 *     allowed — without pidfd_send_signal a pidfd cannot deliver signals.)
 *   - The kernel truncates the 64-bit pid argument to s32 (pid_t), so the
 *     filter compares only the low 32 bits of arg0. This also catches
 *     truncation tricks like kill(0x100000002) which the kernel treats as
 *     kill(2).
 *
 * All denials return EPERM (errno 1); no denied operation kills the caller.
 *
 * ── Empirical validation of Node's own signal usage ───────────────────────
 * Before choosing this policy we verified (via LD_PRELOAD syscall probes and
 * workload tests) that the Node server's normal operation — spawn, stream,
 * reap, timers, worker_threads lifecycle — uses only kill(-pgid, ...) for
 * cancellation and never issues tkill/tgkill/rt_sigqueueinfo/pidfd_send_signal.
 */

// ── cBPF instruction encoding ───────────────────────────────────────────────
// struct sock_filter { __u16 code; __u8 jt; __u8 jf; __u32 k; } — little-endian.
// Jump semantics: target_instruction_index = current_index + 1 + offset.

/** BPF classes (code & 0x07) */
const BPF_LD = 0x00;
const BPF_JMP = 0x05;
const BPF_RET = 0x06;

/** BPF size field (code & 0x18): word-sized load */
const BPF_W = 0x00;

/** BPF mode (LD): absolute load from seccomp_data */
const BPF_ABS = 0x20;

/** Jump op (code & 0xf0) */
const BPF_JEQ = 0x10;

/** Operand source flag: immediate K */
const BPF_K = 0x00;

// ── seccomp_data field offsets (bytes) ──────────────────────────────────────
// struct seccomp_data { int nr; __u32 arch; __u64 instruction_pointer; __u64 args[6]; }

const OFF_NR = 0; // syscall number (s32)
const OFF_ARCH = 4; // architecture (u32)
// args[0] starts at offset 16 (after nr:4 + arch:4 + instruction_pointer:8).
// On little-endian hosts the low 32 bits of a 64-bit argument are at +16.
const OFF_ARG0_LO = 16;

// ── seccomp return actions ──────────────────────────────────────────────────

export const SECCOMP_RET_ALLOW = 0x7fff0000;
export const SECCOMP_RET_ERRNO = 0x00050000; // returns an errno (data = errno value)
export const SECCOMP_RET_KILL_PROCESS = 0x80000000;

/** errno values */
export const EPERM = 1;

// ── Linux audit architectures ───────────────────────────────────────────────

export const AUDIT_ARCH_X86_64 = 0xc000003e;
export const AUDIT_ARCH_AARCH64 = 0xc00000b7;

// ── Syscall numbers per architecture ───────────────────────────────────────
// The signal-delivery syscalls do NOT share a common numbering across ABIs.
// x86_64 uses its own table (arch/x86/entry/syscalls/syscall_64.tbl); aarch64
// uses the asm-generic table (asm-generic/unistd.h). Only pidfd_send_signal
// (424) and pidfd_open (434) happen to coincide. Using one table for both
// silently disables protections (missed denials) or produces spurious EPERMs
// — e.g. on aarch64 syscall 200 is `bind` and 234 is `remap_file_pages`, so
// an x86_64-numbered filter would deny those instead of the intended targets.
// Numbers verified against the kernel headers on the build host (ausyscall /
// asm/unistd_64.h and asm-generic/unistd.h).

/**
 * Syscall numbers per architecture, covering both filter policies:
 * the six signal-delivery syscalls (signal-isolation filter) and the two
 * session/process-group syscalls (command-isolation filter).
 */
export interface ArchSyscalls {
  readonly kill: number;
  readonly tkill: number;
  readonly tgkill: number;
  readonly rt_sigqueueinfo: number;
  readonly rt_tgsigqueueinfo: number;
  readonly pidfd_send_signal: number;
  /**
   * setsid(2) / setpgid(2). On Linux the setpgrp() library interface is
   * implemented via setpgid(0, 0), so denying setpgid covers setpgrp as
   * well; neither ABI has a separate setpgrp syscall.
   */
  readonly setsid: number;
  readonly setpgid: number;
}

/** x86_64 syscall numbers (asm/unistd_64.h). */
export const X86_64_SYSCALLS: ArchSyscalls = Object.freeze({
  kill: 62,
  tkill: 200,
  tgkill: 234,
  rt_sigqueueinfo: 129,
  rt_tgsigqueueinfo: 297,
  pidfd_send_signal: 424,
  setsid: 112,
  setpgid: 109,
});

/** aarch64 syscall numbers (asm-generic/unistd.h). */
export const AARCH64_SYSCALLS: ArchSyscalls = Object.freeze({
  kill: 129,
  tkill: 130,
  tgkill: 131,
  rt_sigqueueinfo: 138,
  rt_tgsigqueueinfo: 240,
  pidfd_send_signal: 424,
  setsid: 157,
  setpgid: 154,
});

/**
 * Resolve the syscall-number table for a supported architecture.
 * Throws for unsupported architectures — callers must fail closed.
 */
export function syscallsForArch(arch: "x86_64" | "aarch64"): ArchSyscalls {
  if (arch === "x86_64") return X86_64_SYSCALLS;
  if (arch === "aarch64") return AARCH64_SYSCALLS;
  throw new Error(`unsupported architecture for seccomp syscall table: ${arch}`);
}

/**
 * x86_64 syscall-number aliases, retained for backwards compatibility with
 * existing callers and tests. NOTE: these are x86_64-specific — do NOT use
 * them for other architectures; use {@link syscallsForArch} instead.
 */
export const SYS_kill = X86_64_SYSCALLS.kill;
export const SYS_rt_sigqueueinfo = X86_64_SYSCALLS.rt_sigqueueinfo;
export const SYS_tkill = X86_64_SYSCALLS.tkill;
export const SYS_tgkill = X86_64_SYSCALLS.tgkill;
export const SYS_rt_tgsigqueueinfo = X86_64_SYSCALLS.rt_tgsigqueueinfo;
export const SYS_pidfd_send_signal = X86_64_SYSCALLS.pidfd_send_signal;

// ── Policy constants ────────────────────────────────────────────────────────

/**
 * File descriptor number used to hand the compiled filter to Bubblewrap
 * (`bwrap --seccomp FD`). The manager spawns bwrap with a fourth stdio
 * pipe at this index and writes the filter blob to it, then closes it
 * (EOF) — bwrap reads until EOF and applies the filter before exec.
 * This constant is the contract between the builder (argv) and the
 * manager (stdio array); both must use it.
 */
export const SECCOMP_FILTER_FD = 3;

/** PIDs that must never be signalled by sandboxed commands (kill arg0). */
export const PROTECTED_PIDS: readonly number[] = [1, 2, -1, -2];

/** Thread-group IDs whose threads must never be signalled (tgkill arg0). */
export const PROTECTED_TGIDS: readonly number[] = [1, 2];

// ── Assembler ───────────────────────────────────────────────────────────────

type JumpTarget = number | { label: string };

interface Inst {
  code: number;
  jt: JumpTarget;
  jf: JumpTarget;
  k: number;
}

/**
 * Minimal two-pass cBPF assembler with symbolic labels.
 *
 * Pass 1 emits instructions, recording label positions. Pass 2 resolves
 * label references to relative jump offsets (target = from + 1 + offset)
 * and serializes the program.
 */
class Assembler {
  private insts: Inst[] = [];
  private labels = new Map<string, number>();

  emit(code: number, jt: JumpTarget, jf: JumpTarget, k: number): number {
    this.insts.push({ code, jt, jf, k });
    return this.insts.length - 1;
  }

  label(name: string): void {
    if (this.labels.has(name)) {
      throw new Error(`seccomp assembler: duplicate label '${name}'`);
    }
    this.labels.set(name, this.insts.length);
  }

  /** A = *(u32 *)(seccomp_data + off) */
  ldAbs(off: number): void {
    this.emit(BPF_LD | BPF_W | BPF_ABS, 0, 0, off);
  }

  /** if A == k: jump jt, else jf */
  jeq(k: number, jt: JumpTarget, jf: JumpTarget): void {
    this.emit(BPF_JMP | BPF_JEQ | BPF_K, jt, jf, k >>> 0);
  }

  /** return action */
  ret(action: number): void {
    this.emit(BPF_RET | BPF_K, 0, 0, action >>> 0);
  }

  assemble(): Buffer {
    const n = this.insts.length;
    const resolved: Array<{ code: number; jt: number; jf: number; k: number }> = [];

    for (let i = 0; i < n; i++) {
      const ins = this.insts[i];
      resolved.push({
        code: ins.code & 0xffff,
        jt: this.resolveTarget(ins.jt, i),
        jf: this.resolveTarget(ins.jf, i),
        k: ins.k >>> 0,
      });
    }

    const buf = Buffer.allocUnsafe(n * 8);
    for (let i = 0; i < n; i++) {
      const r = resolved[i];
      if (r.jt < 0 || r.jt > 255 || r.jf < 0 || r.jf > 255) {
        throw new Error(`seccomp assembler: jump offset out of u8 range at instruction ${i}`);
      }
      buf.writeUInt16LE(r.code, i * 8);
      buf.writeUInt8(r.jt, i * 8 + 2);
      buf.writeUInt8(r.jf, i * 8 + 3);
      buf.writeUInt32LE(r.k, i * 8 + 4);
    }
    return buf;
  }

  private resolveTarget(target: JumpTarget, fromIdx: number): number {
    if (typeof target === "number") return target;
    const labelIdx = this.labels.get(target.label);
    if (labelIdx === undefined) {
      throw new Error(`seccomp assembler: unresolved label '${target.label}'`);
    }
    return labelIdx - (fromIdx + 1);
  }
}

// ── Filter construction ─────────────────────────────────────────────────────

/**
 * Build the complete seccomp filter program for the given architecture.
 */
export function buildSeccompFilter(arch: "x86_64" | "aarch64"): Buffer {
  const archValue = arch === "x86_64" ? AUDIT_ARCH_X86_64 : AUDIT_ARCH_AARCH64;
  const sys = syscallsForArch(arch);
  const p = new Assembler();

  // ── Architecture gate ───────────────────────────────────────────────────
  // A filter compiled for the wrong architecture cannot interpret syscall
  // numbers safely — fail closed by killing the process.
  p.ldAbs(OFF_ARCH);
  p.jeq(archValue, { label: "dispatch" }, { label: "kill_process" });

  p.label("dispatch");
  p.ldAbs(OFF_NR);

  // ── kill(pid, sig): block protected pid targets ────────────────────────
  p.jeq(sys.kill, { label: "body_kill" }, { label: "after_kill" });

  p.label("body_kill");
  p.ldAbs(OFF_ARG0_LO);
  // Each check: match → shared EPERM ret; no match → fall through.
  for (const pid of PROTECTED_PIDS) {
    p.jeq(pid, { label: "eperm" }, 0);
  }
  p.ret(SECCOMP_RET_ALLOW);

  // ── after_kill: dispatch continues for other syscalls ──────────────────
  p.label("after_kill");

  // ── tkill(tid, sig): block unconditionally ─────────────────────────────
  p.jeq(sys.tkill, { label: "eperm" }, { label: "after_tkill" });
  p.label("after_tkill");

  // ── tgkill(tgid, tid, sig): block protected thread groups ──────────────
  p.jeq(sys.tgkill, { label: "body_tgkill" }, { label: "after_tgkill" });

  p.label("body_tgkill");
  p.ldAbs(OFF_ARG0_LO);
  for (const tgid of PROTECTED_TGIDS) {
    p.jeq(tgid, { label: "eperm" }, 0);
  }
  p.ret(SECCOMP_RET_ALLOW);

  p.label("after_tgkill");

  // ── rt_sigqueueinfo(pid, sig, info): block protected pid targets ───────
  p.jeq(sys.rt_sigqueueinfo, { label: "body_rsigq" }, { label: "after_rsigq" });

  p.label("body_rsigq");
  p.ldAbs(OFF_ARG0_LO);
  for (const pid of PROTECTED_PIDS) {
    p.jeq(pid, { label: "eperm" }, 0);
  }
  p.ret(SECCOMP_RET_ALLOW);

  p.label("after_rsigq");

  // ── rt_tgsigqueueinfo(tgid, tid, sig, info): block protected groups ────
  p.jeq(sys.rt_tgsigqueueinfo, { label: "body_rtgsiq" }, { label: "after_rtgsiq" });

  p.label("body_rtgsiq");
  p.ldAbs(OFF_ARG0_LO);
  for (const tgid of PROTECTED_TGIDS) {
    p.jeq(tgid, { label: "eperm" }, 0);
  }
  p.ret(SECCOMP_RET_ALLOW);

  p.label("after_rtgsiq");

  // ── pidfd_send_signal(pfd, sig, info, flags): block unconditionally ────
  p.jeq(sys.pidfd_send_signal, { label: "eperm" }, { label: "allow" });

  // ── Default: allow everything else ─────────────────────────────────────
  p.label("allow");
  p.ret(SECCOMP_RET_ALLOW);

  // ── Denials and terminal actions ───────────────────────────────────────
  p.label("eperm");
  p.ret(SECCOMP_RET_ERRNO | EPERM);

  p.label("kill_process");
  p.ret(SECCOMP_RET_KILL_PROCESS);

  return p.assemble();
}

/**
 * Build the signal-isolation filter for the current host architecture.
 * Throws if the architecture is not supported — callers must fail closed.
 */
export function buildHostSeccompFilter(): Buffer {
  const arch = process.arch;
  if (arch === "x64") return buildSeccompFilter("x86_64");
  if (arch === "arm64") return buildSeccompFilter("aarch64");
  throw new Error(`unsupported architecture for seccomp filter: ${arch}`);
}

// ── Command-isolation filter ────────────────────────────────────────────────

/**
 * Build the command-isolation filter program for the given architecture.
 *
 * Policy (default action: ALLOW):
 *   setsid()  → EPERM   (no new sessions / process groups)
 *   setpgid() → EPERM   (no creating or joining another process group;
 *                        also covers the setpgrp() library interface, which
 *                        on Linux is implemented via setpgid(0, 0))
 *
 * This filter is installed by the native launcher (launcher/command-launcher.c)
 * per command, stacked on top of the sandbox-wide signal-isolation filter
 * (seccomp filters stack; restrictions are cumulative; filters are inherited
 * across fork/exec and survive execve). Bash and every descendant therefore
 * cannot escape their original process group via these syscalls, while
 * ordinary child creation, execve, getpgid/getsid and signalling of own
 * children remain fully functional.
 *
 * The architecture gate works exactly as in the signal filter: a program
 * compiled for the wrong architecture cannot interpret syscall numbers
 * safely, so it kills the process (fail closed) instead of silently doing
 * nothing. Unsupported architectures must never reach this function —
 * {@link buildHostCommandIsolationFilter} throws first.
 */
export function buildCommandIsolationFilter(arch: "x86_64" | "aarch64"): Buffer {
  const archValue = arch === "x86_64" ? AUDIT_ARCH_X86_64 : AUDIT_ARCH_AARCH64;
  const sys = syscallsForArch(arch);
  const p = new Assembler();

  // ── Architecture gate ───────────────────────────────────────────────────
  p.ldAbs(OFF_ARCH);
  p.jeq(archValue, { label: "dispatch" }, { label: "kill_process" });

  p.label("dispatch");
  p.ldAbs(OFF_NR);

  // ── setsid(): deny unconditionally ──────────────────────────────────────
  // A successful setsid() creates a new session and process group, which
  // would let the command escape the group the server's cancellation
  // (kill(-pgid)) targets.
  p.jeq(sys.setsid, { label: "eperm" }, { label: "after_setsid" });
  p.label("after_setsid");

  // ── setpgid(): deny unconditionally ─────────────────────────────────────
  // setpgid(pid, pgid) creates a new process group or moves a process into
  // another one — both are escape routes. (setpgrp() == setpgid(0, 0) via
  // glibc; no separate syscall on either supported ABI.)
  p.jeq(sys.setpgid, { label: "eperm" }, { label: "allow" });

  // ── Default: allow everything else ─────────────────────────────────────
  p.label("allow");
  p.ret(SECCOMP_RET_ALLOW);

  // ── Denials and terminal actions ───────────────────────────────────────
  p.label("eperm");
  p.ret(SECCOMP_RET_ERRNO | EPERM);

  p.label("kill_process");
  p.ret(SECCOMP_RET_KILL_PROCESS);

  return p.assemble();
}

/**
 * Build the command-isolation filter for the current host architecture.
 * Throws if the architecture is not supported — callers must fail closed.
 */
export function buildHostCommandIsolationFilter(): Buffer {
  const arch = process.arch;
  if (arch === "x64") return buildCommandIsolationFilter("x86_64");
  if (arch === "arm64") return buildCommandIsolationFilter("aarch64");
  throw new Error(`unsupported architecture for command-isolation filter: ${arch}`);
}

// ── Diagnostics / testing helpers ───────────────────────────────────────────

/**
 * Decode a serialized filter back into a human-readable instruction list.
 * Intended for unit tests and debugging output — not used at runtime.
 */
export function disassembleFilter(buf: Buffer): string[] {
  const lines: string[] = [];
  const n = buf.length / 8;
  for (let i = 0; i < n; i++) {
    const code = buf.readUInt16LE(i * 8);
    const jt = buf.readUInt8(i * 8 + 2);
    const jf = buf.readUInt8(i * 8 + 3);
    const k = buf.readUInt32LE(i * 8 + 4);
    let desc: string;
    const cls = code & 0x07;
    if (cls === BPF_LD && (code & 0xe0) === BPF_ABS) {
      desc = `ld [${k}]`;
    } else if (cls === BPF_JMP && (code & 0xf0) === BPF_JEQ) {
      desc = `jeq ${k} -> +${jt} / -${jf}`;
    } else if (cls === BPF_RET) {
      desc = `ret 0x${k.toString(16)}`;
    } else {
      desc = `??? code=0x${code.toString(16)} jt=${jt} jf=${jf} k=${k}`;
    }
    lines.push(`[${i}] ${desc}`);
  }
  return lines;
}
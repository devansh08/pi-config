/**
 * Unit tests for the command-isolation seccomp filter.
 *
 * The command-isolation filter is the SECOND of the two policies in
 * seccomp/filter.ts. It is installed per command by the native launcher
 * (launcher/command-launcher.c), stacked on top of the sandbox-wide
 * signal-isolation filter, and denies:
 *
 *   setsid()  → EPERM   (no new sessions / process groups)
 *   setpgid() → EPERM   (no creating or joining another process group;
 *                        covers the setpgrp() library interface, which on
 *                        Linux is implemented via setpgid(0, 0))
 *
 * Everything else — fork/clone, execve, getpgid, getsid, signalling of own
 * children, prctl — must remain allowed. The signal-isolation policy is a
 * separate program and is deliberately NOT part of this filter (the two
 * policies are logically independent; see the header of seccomp/filter.ts).
 *
 * Validation approach (mirrors test/seccomp.test.ts):
 *  1. Structural checks (instruction layout, encoding, architecture gate).
 *  2. Semantic checks via a miniature cBPF interpreter that executes the
 *     program against synthetic seccomp_data records — this verifies the
 *     actual enforcement policy without needing a real sandbox.
 *  3. Per-architecture syscall-number tables verified against the kernel
 *     headers, including cross-ABI collision guards (aarch64 numbers 109/112
 *     are timer_getoverrun/clock_settime, NOT setpgid/setsid; x86_64 numbers
 *     154/157 are modify_ldt/prctl, NOT setpgid/setsid — using the wrong
 *     table must never produce spurious denials of those).
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  buildCommandIsolationFilter,
  buildHostCommandIsolationFilter,
  disassembleFilter,
  syscallsForArch,
  X86_64_SYSCALLS,
  AARCH64_SYSCALLS,
  AUDIT_ARCH_X86_64,
  AUDIT_ARCH_AARCH64,
  SECCOMP_RET_ALLOW,
  SECCOMP_RET_ERRNO,
  SECCOMP_RET_KILL_PROCESS,
  EPERM,
} from "../seccomp/filter.ts";

// ── Miniature cBPF interpreter (same engine as test/seccomp.test.ts) ───────

interface SeccompData {
  nr: number;
  arch: number;
  args: bigint[];
}

function buildSeccompDataBuffer(d: SeccompData): Buffer {
  const buf = Buffer.alloc(64);
  buf.writeInt32LE(d.nr, 0);
  buf.writeUInt32LE(d.arch >>> 0, 4);
  for (let i = 0; i < 6; i++) {
    buf.writeBigUInt64LE(BigInt.asUintN(64, d.args[i] ?? 0n), 16 + i * 8);
  }
  return buf;
}

function interpret(prog: Buffer, data: SeccompData): number {
  const mem = buildSeccompDataBuffer(data);
  const n = prog.length / 8;
  let pc = 0;
  let a = 0;
  let steps = 1000;

  while (steps-- > 0) {
    if (pc < 0 || pc >= n) throw new Error(`program counter out of range: ${pc}`);
    const code = prog.readUInt16LE(pc * 8);
    const jt = prog.readUInt8(pc * 8 + 2);
    const jf = prog.readUInt8(pc * 8 + 3);
    const k = prog.readUInt32LE(pc * 8 + 4);
    const cls = code & 0x07;

    if (cls === 0x00 && (code & 0xe0) === 0x20) {
      a = mem.readUInt32LE(k);
      pc += 1;
    } else if (cls === 0x05 && (code & 0xf0) === 0x10) {
      pc += 1 + (a === k ? jt : jf);
    } else if (cls === 0x06) {
      return k;
    } else {
      throw new Error(`unsupported instruction at ${pc}: code=0x${code.toString(16)}`);
    }
  }
  throw new Error("program did not terminate");
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const X64 = AUDIT_ARCH_X86_64;
const ARM64 = AUDIT_ARCH_AARCH64;
const EPERM_ACTION = SECCOMP_RET_ERRNO | EPERM;

function runX64(nr: number, ...args: (number | bigint)[]): number {
  const prog = buildCommandIsolationFilter("x86_64");
  return interpret(prog, {
    nr,
    arch: X64,
    args: args.map((a) => (typeof a === "bigint" ? a : BigInt(a))),
  });
}

function runArm64(nr: number, ...args: (number | bigint)[]): number {
  const prog = buildCommandIsolationFilter("aarch64");
  return interpret(prog, {
    nr,
    arch: ARM64,
    args: args.map((a) => (typeof a === "bigint" ? a : BigInt(a))),
  });
}

// ── Structure ────────────────────────────────────────────────────────────────

describe("command-isolation filter — structure", () => {
  it("produces a non-empty, 8-byte-aligned program", () => {
    const buf = buildCommandIsolationFilter("x86_64");
    assert.ok(buf.length > 0);
    assert.equal(buf.length % 8, 0);
  });

  it("starts with an architecture load and check (fail-closed gate)", () => {
    const lines = disassembleFilter(buildCommandIsolationFilter("x86_64"));
    assert.match(lines[0], /ld \[4\]/); // load arch
    assert.match(lines[1], new RegExp(`jeq ${AUDIT_ARCH_X86_64}`));
  });

  it("uses the aarch64 audit arch when requested", () => {
    const lines = disassembleFilter(buildCommandIsolationFilter("aarch64"));
    assert.match(lines[1], new RegExp(`jeq ${AUDIT_ARCH_AARCH64}`));
  });

  it("ends with terminal RET instructions", () => {
    const lines = disassembleFilter(buildCommandIsolationFilter("x86_64"));
    const last = lines[lines.length - 1];
    assert.match(last, /ret/);
  });

  it("builds a filter for the host architecture", () => {
    const buf = buildHostCommandIsolationFilter();
    assert.ok(buf.length > 0 && buf.length % 8 === 0);
  });

  it("refuses unsupported architectures (never a partial filter)", () => {
    assert.throws(
      () => (buildCommandIsolationFilter as unknown as (a: string) => unknown)("riscv64"),
      /unsupported architecture/,
    );
  });
});

// ── Denied operations (x86_64) ──────────────────────────────────────────────

describe("command-isolation filter — session/process-group syscalls are denied", () => {
  it("x86_64 setsid() → EPERM (unconditional)", () => {
    assert.equal(runX64(X86_64_SYSCALLS.setsid), EPERM_ACTION);
  });

  it("x86_64 setpgid(pid, pgid) → EPERM (unconditional, any arguments)", () => {
    assert.equal(runX64(X86_64_SYSCALLS.setpgid, 0, 0), EPERM_ACTION); // setpgrp() form
    assert.equal(runX64(X86_64_SYSCALLS.setpgid, 1234, 1234), EPERM_ACTION); // join/create another group
    assert.equal(runX64(X86_64_SYSCALLS.setpgid, -1, 0), EPERM_ACTION);
  });

  it("aarch64 setsid() → EPERM using aarch64 numbers", () => {
    assert.equal(runArm64(AARCH64_SYSCALLS.setsid), EPERM_ACTION);
  });

  it("aarch64 setpgid() → EPERM using aarch64 numbers", () => {
    assert.equal(runArm64(AARCH64_SYSCALLS.setpgid, 0, 0), EPERM_ACTION);
    assert.equal(runArm64(AARCH64_SYSCALLS.setpgid, 4242, 4242), EPERM_ACTION);
  });

  it("denials never use KILL actions (the command sees a normal EPERM error)", () => {
    const prog = buildCommandIsolationFilter("x86_64");
    for (const nr of [X86_64_SYSCALLS.setsid, X86_64_SYSCALLS.setpgid]) {
      const action = interpret(prog, { nr, arch: X64, args: [] });
      assert.equal(action & 0xffff0000, SECCOMP_RET_ERRNO);
      assert.equal(action & 0xffff, EPERM);
    }
  });
});

// ── Permitted operations ────────────────────────────────────────────────────

describe("command-isolation filter — ordinary process operations are allowed", () => {
  it("fork/clone, execve, exit remain allowed (x86_64)", () => {
    assert.equal(runX64(57), SECCOMP_RET_ALLOW); // fork
    assert.equal(runX64(56), SECCOMP_RET_ALLOW); // clone
    assert.equal(runX64(59), SECCOMP_RET_ALLOW); // execve
    assert.equal(runX64(60), SECCOMP_RET_ALLOW); // exit
    assert.equal(runX64(58), SECCOMP_RET_ALLOW); // vfork
    assert.equal(runX64(435), SECCOMP_RET_ALLOW); // clone3
  });

  it("getpgid/getsid remain allowed (x86_64: 121/124)", () => {
    assert.equal(runX64(121, 0), SECCOMP_RET_ALLOW); // getpgid
    assert.equal(runX64(124, 0), SECCOMP_RET_ALLOW); // getsid
  });

  it("getpid/getppid/wait remain allowed (x86_64)", () => {
    assert.equal(runX64(39), SECCOMP_RET_ALLOW); // getpid
    assert.equal(runX64(110), SECCOMP_RET_ALLOW); // getppid
    assert.equal(runX64(61), SECCOMP_RET_ALLOW); // wait4
  });

  it("the signal-isolation policy is NOT part of this filter (independence)", () => {
    // kill(2, SIGKILL) toward the server is the SIGNAL filter's job; the
    // command-isolation filter must allow it here (the sandbox-wide filter
    // is what actually denies it). This documents the two-policy split.
    assert.equal(runX64(X86_64_SYSCALLS.kill, 2, 9), SECCOMP_RET_ALLOW);
    assert.equal(runX64(X86_64_SYSCALLS.tkill, 2, 9), SECCOMP_RET_ALLOW);
    assert.equal(runArm64(AARCH64_SYSCALLS.kill, 2, 9), SECCOMP_RET_ALLOW);
  });

  it("prctl remains allowed (x86_64: 157 — the launcher's own install path)", () => {
    // PR_SET_NO_NEW_PRIVS / PR_SET_SECCOMP go through prctl. The command
    // filter is installed AFTER those calls, but stacking a later command's
    // filter must not break prctl for descendants that need it.
    assert.equal(runX64(157, 38, 1, 0, 0, 0), SECCOMP_RET_ALLOW); // prctl(NO_NEW_PRIVS)
    assert.equal(runX64(157, 15, 0, 0, 0, 0), SECCOMP_RET_ALLOW); // prctl(PR_GET_NAME)
  });

  it("unrelated syscalls remain allowed", () => {
    for (const nr of [0, 1, 2, 3, 9, 10, 11, 72, 231, 435]) {
      assert.equal(runX64(nr), SECCOMP_RET_ALLOW, `syscall ${nr} should be allowed`);
    }
  });
});

// ── Architecture correctness / cross-ABI collision guards ──────────────────

describe("command-isolation filter — per-architecture syscall numbers", () => {
  it("x86_64 table matches asm/unistd_64.h", () => {
    assert.equal(X86_64_SYSCALLS.setsid, 112);
    assert.equal(X86_64_SYSCALLS.setpgid, 109);
  });

  it("aarch64 table matches asm-generic/unistd.h", () => {
    assert.equal(AARCH64_SYSCALLS.setsid, 157);
    assert.equal(AARCH64_SYSCALLS.setpgid, 154);
  });

  it("syscallsForArch still resolves both tables and rejects unknown arches", () => {
    assert.equal(syscallsForArch("x86_64"), X86_64_SYSCALLS);
    assert.equal(syscallsForArch("aarch64"), AARCH64_SYSCALLS);
    assert.throws(() => (syscallsForArch as unknown as (a: string) => unknown)("riscv64"));
  });

  it("aarch64 filter does NOT deny the x86_64 numbers 109/112 (no cross-ABI false positives)", () => {
    // On aarch64, 109 is timer_getoverrun and 112 is clock_settime —
    // completely unrelated syscalls. A filter that mistakenly used x86_64
    // numbering would deny timers here. The aarch64 filter must allow them.
    assert.equal(runArm64(109), SECCOMP_RET_ALLOW); // timer_getoverrun
    assert.equal(runArm64(112), SECCOMP_RET_ALLOW); // clock_settime
  });

  it("x86_64 filter does NOT deny the aarch64 numbers 154/157 (modify_ldt/prctl stay usable)", () => {
    // On x86_64, 154 is modify_ldt and 157 is prctl. If the x86_64 filter
    // mistakenly used aarch64 numbering it would deny prctl — breaking the
    // launcher's own install path and everything else using prctl.
    assert.equal(runX64(154), SECCOMP_RET_ALLOW); // modify_ldt
    assert.equal(runX64(157), SECCOMP_RET_ALLOW); // prctl
  });

  it("wrong architecture → KILL_PROCESS (fail closed, never a silent no-op)", () => {
    const prog = buildCommandIsolationFilter("x86_64");
    const action = interpret(prog, { nr: X86_64_SYSCALLS.setsid, arch: ARM64, args: [] });
    assert.equal(action, SECCOMP_RET_KILL_PROCESS);

    const progArm = buildCommandIsolationFilter("aarch64");
    const action2 = interpret(progArm, { nr: AARCH64_SYSCALLS.setsid, arch: X64, args: [] });
    assert.equal(action2, SECCOMP_RET_KILL_PROCESS);
  });
});
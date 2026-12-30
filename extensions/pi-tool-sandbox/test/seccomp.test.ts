/**
 * Unit tests for the seccomp filter builder.
 *
 * The generated cBPF program is validated two ways:
 *  1. Structural checks (instruction layout, encoding).
 *  2. Semantic checks via a miniature cBPF interpreter that executes the
 *     program against synthetic seccomp_data records — this verifies the
 *     actual enforcement policy without needing a real sandbox.
 */

import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import {
  buildSeccompFilter,
  buildHostSeccompFilter,
  disassembleFilter,
  AUDIT_ARCH_X86_64,
  AUDIT_ARCH_AARCH64,
  SECCOMP_RET_ALLOW,
  SECCOMP_RET_ERRNO,
  SECCOMP_RET_KILL_PROCESS,
  EPERM,
  X86_64_SYSCALLS,
  AARCH64_SYSCALLS,
  syscallsForArch,
  SYS_kill,
  SYS_rt_sigqueueinfo,
  SYS_tkill,
  SYS_tgkill,
  SYS_rt_tgsigqueueinfo,
  SYS_pidfd_send_signal,
} from "../seccomp/filter.ts";

// ── Miniature cBPF interpreter ──────────────────────────────────────────────
// Executes a serialized sock_filter program against a synthetic seccomp_data
// record and returns the resulting action value.

interface SeccompData {
  nr: number;
  arch: number;
  args: bigint[]; // up to 6 arguments (u64)
}

function buildSeccompDataBuffer(d: SeccompData): Buffer {
  // struct seccomp_data { int nr; __u32 arch; __u64 instruction_pointer; __u64 args[6]; }
  const buf = Buffer.alloc(64);
  buf.writeInt32LE(d.nr, 0);
  buf.writeUInt32LE(d.arch >>> 0, 4);
  // instruction_pointer at offset 8 — unused by the filter, leave zero
  for (let i = 0; i < 6; i++) {
    // Store as u64 two's complement (the kernel stores raw register values;
    // negative pids appear sign-extended, e.g. -1 → 0xFFFFFFFFFFFFFFFF).
    buf.writeBigUInt64LE(BigInt.asUintN(64, d.args[i] ?? 0n), 16 + i * 8);
  }
  return buf;
}

function interpret(prog: Buffer, data: SeccompData): number {
  const mem = buildSeccompDataBuffer(data);
  const n = prog.length / 8;
  let pc = 0;
  let a = 0; // accumulator A (u32)
  let steps = 1000; // runaway guard

  while (steps-- > 0) {
    if (pc < 0 || pc >= n) throw new Error(`program counter out of range: ${pc}`);
    const code = prog.readUInt16LE(pc * 8);
    const jt = prog.readUInt8(pc * 8 + 2);
    const jf = prog.readUInt8(pc * 8 + 3);
    const k = prog.readUInt32LE(pc * 8 + 4);
    const cls = code & 0x07;

    if (cls === 0x00 && (code & 0xe0) === 0x20) {
      // LD_ABS: A = *(u32 *)(data + k)
      a = mem.readUInt32LE(k);
      pc += 1;
    } else if (cls === 0x05 && (code & 0xf0) === 0x10) {
      // JEQ K
      pc += 1 + (a === k ? jt : jf);
    } else if (cls === 0x06) {
      // RET action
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

function runX64(nr: number, ...args: (number | bigint)[]): number {
  const prog = buildSeccompFilter("x86_64");
  return interpret(prog, {
    nr,
    arch: X64,
    args: args.map((a) => (typeof a === "bigint" ? a : BigInt(a))),
  });
}

function runArm64(nr: number, ...args: (number | bigint)[]): number {
  const prog = buildSeccompFilter("aarch64");
  return interpret(prog, {
    nr,
    arch: ARM64,
    args: args.map((a) => (typeof a === "bigint" ? a : BigInt(a))),
  });
}

const EPERM_ACTION = SECCOMP_RET_ERRNO | EPERM;

// ── Structural tests ────────────────────────────────────────────────────────

describe("seccomp filter — structure", () => {
  it("produces a non-empty, 8-byte-aligned program", () => {
    const buf = buildSeccompFilter("x86_64");
    assert.ok(buf.length > 0);
    assert.equal(buf.length % 8, 0);
  });

  it("starts with an architecture load and check", () => {
    const lines = disassembleFilter(buildSeccompFilter("x86_64"));
    assert.match(lines[0], /ld \[4\]/); // load arch
    assert.match(lines[1], new RegExp(`jeq ${AUDIT_ARCH_X86_64}`));
  });

  it("uses the aarch64 audit arch when requested", () => {
    const lines = disassembleFilter(buildSeccompFilter("aarch64"));
    assert.match(lines[1], new RegExp(`jeq ${AUDIT_ARCH_AARCH64}`));
  });

  it("ends with terminal RET instructions", () => {
    const lines = disassembleFilter(buildSeccompFilter("x86_64"));
    const last = lines[lines.length - 1];
    assert.match(last, /ret/);
  });

  it("builds a filter for the host architecture", () => {
    const buf = buildHostSeccompFilter();
    assert.ok(buf.length > 0 && buf.length % 8 === 0);
  });
});

// ── Semantic tests: prohibited operations ───────────────────────────────────

describe("seccomp filter — prohibited signalling is denied with EPERM", () => {
  it("kill(1, sig) → EPERM (bwrap helper / namespace init)", () => {
    assert.equal(runX64(SYS_kill, 1, 9), EPERM_ACTION);
  });

  it("kill(2, sig) → EPERM (Node server)", () => {
    assert.equal(runX64(SYS_kill, 2, 9), EPERM_ACTION);
  });

  it("kill(-1, sig) → EPERM (broadcast reaches the server)", () => {
    assert.equal(runX64(SYS_kill, -1n, 9), EPERM_ACTION);
  });

  it("kill(-2, sig) → EPERM (defensive: PGID 2)", () => {
    assert.equal(runX64(SYS_kill, -2n, 9), EPERM_ACTION);
  });

  it("kill with truncated pid trick (0x100000002) → EPERM", () => {
    // The kernel truncates the 64-bit arg to s32; low word == 2 must match.
    assert.equal(runX64(SYS_kill, 0x100000002n, 9), EPERM_ACTION);
  });

  it("tkill(anything) → EPERM (unconditional)", () => {
    assert.equal(runX64(SYS_tkill, 3, 9), EPERM_ACTION);
    assert.equal(runX64(SYS_tkill, 2, 9), EPERM_ACTION);
    assert.equal(runX64(SYS_tkill, 999, 15), EPERM_ACTION);
  });

  it("tgkill(1|2, tid, sig) → EPERM (server/bwrap thread groups)", () => {
    assert.equal(runX64(SYS_tgkill, 1, 1, 9), EPERM_ACTION);
    assert.equal(runX64(SYS_tgkill, 2, 2, 9), EPERM_ACTION);
    assert.equal(runX64(SYS_tgkill, 2, 7, 15), EPERM_ACTION);
  });

  it("rt_sigqueueinfo to protected pids → EPERM", () => {
    assert.equal(runX64(SYS_rt_sigqueueinfo, 1, 9, 0n), EPERM_ACTION);
    assert.equal(runX64(SYS_rt_sigqueueinfo, 2, 9, 0n), EPERM_ACTION);
    assert.equal(runX64(SYS_rt_sigqueueinfo, -1n, 9, 0n), EPERM_ACTION);
    assert.equal(runX64(SYS_rt_sigqueueinfo, -2n, 9, 0n), EPERM_ACTION);
  });

  it("rt_tgsigqueueinfo to protected tgids → EPERM", () => {
    assert.equal(runX64(SYS_rt_tgsigqueueinfo, 1, 1, 9, 0n), EPERM_ACTION);
    assert.equal(runX64(SYS_rt_tgsigqueueinfo, 2, 5, 9, 0n), EPERM_ACTION);
  });

  it("pidfd_send_signal(anything) → EPERM (unconditional)", () => {
    assert.equal(runX64(SYS_pidfd_send_signal, 3, 9, 0n, 0n), EPERM_ACTION);
    assert.equal(runX64(SYS_pidfd_send_signal, 0, 0, 0n, 0n), EPERM_ACTION);
  });

  it("denials never use KILL actions", () => {
    // Every prohibited case must return ERRNO(EPERM), not kill the caller.
    const prog = buildSeccompFilter("x86_64");
    const cases: SeccompData[] = [
      { nr: SYS_kill, arch: X64, args: [1n, 9n] },
      { nr: SYS_kill, arch: X64, args: [2n, 9n] },
      { nr: SYS_tkill, arch: X64, args: [3n, 9n] },
      { nr: SYS_tgkill, arch: X64, args: [2n, 2n, 9n] },
      { nr: SYS_pidfd_send_signal, arch: X64, args: [3n, 9n] },
    ];
    for (const c of cases) {
      const action = interpret(prog, c);
      assert.equal(action & 0xffff0000, SECCOMP_RET_ERRNO);
      assert.equal(action & 0xffff, EPERM);
    }
  });
});

// ── Semantic tests: permitted operations ────────────────────────────────────

describe("seccomp filter — legitimate operations are allowed", () => {
  it("kill(3+, sig) → ALLOW (bash managing its own children)", () => {
    assert.equal(runX64(SYS_kill, 3, 15), SECCOMP_RET_ALLOW);
    assert.equal(runX64(SYS_kill, 42, 9), SECCOMP_RET_ALLOW);
  });

  it("kill(0, sig) → ALLOW (caller's own process group)", () => {
    assert.equal(runX64(SYS_kill, 0, 15), SECCOMP_RET_ALLOW);
  });

  it("kill(-pgid≥3, sig) → ALLOW (Node's cancellation path)", () => {
    assert.equal(runX64(SYS_kill, -3n, 15), SECCOMP_RET_ALLOW);
    assert.equal(runX64(SYS_kill, -9n, 9), SECCOMP_RET_ALLOW);
    assert.equal(runX64(SYS_kill, -12345n, 9), SECCOMP_RET_ALLOW);
  });

  it("tgkill to other thread groups → ALLOW", () => {
    assert.equal(runX64(SYS_tgkill, 3, 3, 15), SECCOMP_RET_ALLOW);
    assert.equal(runX64(SYS_tgkill, 100, 100, 9), SECCOMP_RET_ALLOW);
  });

  it("rt_sigqueueinfo to unprotected pids → ALLOW", () => {
    assert.equal(runX64(SYS_rt_sigqueueinfo, 3, 9, 0n), SECCOMP_RET_ALLOW);
    assert.equal(runX64(SYS_rt_sigqueueinfo, -7n, 9, 0n), SECCOMP_RET_ALLOW);
  });

  it("rt_tgsigqueueinfo to unprotected tgids → ALLOW", () => {
    assert.equal(runX64(SYS_rt_tgsigqueueinfo, 3, 3, 9, 0n), SECCOMP_RET_ALLOW);
  });

  it("unrelated syscalls → ALLOW", () => {
    for (const nr of [0, 1, 2, 3, 57, 59, 60, 231, 435]) {
      assert.equal(runX64(nr), SECCOMP_RET_ALLOW, `syscall ${nr} should be allowed`);
    }
  });

  it("negative/unknown syscall numbers → ALLOW (kernel rejects them itself)", () => {
    assert.equal(runX64(-1), SECCOMP_RET_ALLOW);
    assert.equal(runX64(0x7fffffff), SECCOMP_RET_ALLOW);
  });
});

// ── Semantic tests: architecture gate ───────────────────────────────────────

describe("seccomp filter — aarch64 syscall numbering and enforcement", () => {
  // Regression guard for the (now fixed) misconception that the signal
  // syscalls share a common numbering across x86_64 and aarch64. They do
  // not: on aarch64 (asm-generic) kill=129, tkill=130, tgkill=131,
  // rt_sigqueueinfo=138, rt_tgsigqueueinfo=240. The filter must dispatch on
  // the aarch64 numbers, or protections are silently missed (or, worse,
  // unrelated syscalls such as aarch64's bind=200 / remap_file_pages=234
  // are denied instead).

  it("aarch64 table matches the asm-generic kernel headers", () => {
    assert.equal(AARCH64_SYSCALLS.kill, 129);
    assert.equal(AARCH64_SYSCALLS.tkill, 130);
    assert.equal(AARCH64_SYSCALLS.tgkill, 131);
    assert.equal(AARCH64_SYSCALLS.rt_sigqueueinfo, 138);
    assert.equal(AARCH64_SYSCALLS.rt_tgsigqueueinfo, 240);
    assert.equal(AARCH64_SYSCALLS.pidfd_send_signal, 424);
  });

  it("x86_64 and aarch64 tables differ for all but pidfd_send_signal", () => {
    assert.notEqual(X86_64_SYSCALLS.kill, AARCH64_SYSCALLS.kill);
    assert.notEqual(X86_64_SYSCALLS.tkill, AARCH64_SYSCALLS.tkill);
    assert.notEqual(X86_64_SYSCALLS.tgkill, AARCH64_SYSCALLS.tgkill);
    assert.notEqual(X86_64_SYSCALLS.rt_sigqueueinfo, AARCH64_SYSCALLS.rt_sigqueueinfo);
    assert.notEqual(X86_64_SYSCALLS.rt_tgsigqueueinfo, AARCH64_SYSCALLS.rt_tgsigqueueinfo);
    assert.equal(X86_64_SYSCALLS.pidfd_send_signal, AARCH64_SYSCALLS.pidfd_send_signal);
  });

  it("syscallsForArch resolves the right table and rejects unknown arches", () => {
    assert.equal(syscallsForArch("x86_64"), X86_64_SYSCALLS);
    assert.equal(syscallsForArch("aarch64"), AARCH64_SYSCALLS);
    assert.throws(() => (syscallsForArch as unknown as (a: string) => unknown)("riscv64"));
  });

  it("aarch64 kill(1|2|-1|-2) → EPERM using aarch64 numbers", () => {
    assert.equal(runArm64(AARCH64_SYSCALLS.kill, 1, 9), EPERM_ACTION);
    assert.equal(runArm64(AARCH64_SYSCALLS.kill, 2, 9), EPERM_ACTION);
    assert.equal(runArm64(AARCH64_SYSCALLS.kill, -1n, 9), EPERM_ACTION);
    assert.equal(runArm64(AARCH64_SYSCALLS.kill, -2n, 9), EPERM_ACTION);
  });

  it("aarch64 alternative delivery syscalls toward protected targets → EPERM", () => {
    assert.equal(runArm64(AARCH64_SYSCALLS.tkill, 2, 9), EPERM_ACTION);
    assert.equal(runArm64(AARCH64_SYSCALLS.tgkill, 2, 2, 9), EPERM_ACTION);
    assert.equal(runArm64(AARCH64_SYSCALLS.rt_sigqueueinfo, 2, 9, 0n), EPERM_ACTION);
    assert.equal(runArm64(AARCH64_SYSCALLS.rt_tgsigqueueinfo, 2, 5, 9, 0n), EPERM_ACTION);
    assert.equal(runArm64(AARCH64_SYSCALLS.pidfd_send_signal, 3, 9, 0n, 0n), EPERM_ACTION);
  });

  it("aarch64 legitimate operations are allowed", () => {
    assert.equal(runArm64(AARCH64_SYSCALLS.kill, 0, 15), SECCOMP_RET_ALLOW);
    assert.equal(runArm64(AARCH64_SYSCALLS.kill, 3, 15), SECCOMP_RET_ALLOW);
    assert.equal(runArm64(AARCH64_SYSCALLS.kill, -3n, 15), SECCOMP_RET_ALLOW);
    assert.equal(runArm64(AARCH64_SYSCALLS.tgkill, 3, 3, 15), SECCOMP_RET_ALLOW);
    assert.equal(runArm64(0, 0), SECCOMP_RET_ALLOW); // unrelated syscall (io_setup)
  });

  it("aarch64 filter does NOT deny x86_64-numbered or unrelated syscalls (no cross-ABI false positives)", () => {
    // On aarch64, 200 is bind and 234 is remap_file_pages — NOT tkill/tgkill.
    // The aarch64 filter must allow them.
    assert.equal(runArm64(200, 1, 0n, 0n), SECCOMP_RET_ALLOW); // bind on aarch64
    assert.equal(runArm64(234, 1, 0n, 0n), SECCOMP_RET_ALLOW); // remap_file_pages on aarch64
    // x86_64's kill number (62) is not aarch64's kill; on the aarch64 filter
    // it is an unrelated/unused syscall number and must be allowed.
    assert.equal(runArm64(62, 2, 9), SECCOMP_RET_ALLOW);
  });
});

describe("seccomp filter — architecture gate", () => {
  it("wrong architecture → KILL_PROCESS (fail closed)", () => {
    const prog = buildSeccompFilter("x86_64");
    const action = interpret(prog, { nr: SYS_kill, arch: AUDIT_ARCH_AARCH64, args: [3n, 9n] });
    assert.equal(action, SECCOMP_RET_KILL_PROCESS);
  });

  it("matching architecture proceeds to syscall dispatch", () => {
    const prog = buildSeccompFilter("aarch64");
    // aarch64 uses its OWN syscall numbers (kill=129, not x86_64's 62);
    // kill(2) on the aarch64 numbering must still be denied.
    const action = interpret(prog, { nr: AARCH64_SYSCALLS.kill, arch: AUDIT_ARCH_AARCH64, args: [2n, 9n] });
    assert.equal(action, EPERM_ACTION);
  });
});

// ── Regression guard: policy constants ──────────────────────────────────────

describe("seccomp filter — policy constants match the kernel ABI", () => {
  it("SECCOMP_RET_ERRNO is 0x00050000", () => {
    assert.equal(SECCOMP_RET_ERRNO, 0x00050000);
  });

  it("SECCOMP_RET_ALLOW is 0x7fff0000", () => {
    assert.equal(SECCOMP_RET_ALLOW, 0x7fff0000);
  });

  it("x86_64 syscall-number aliases match the kernel table", () => {
    assert.equal(SYS_kill, 62);
    assert.equal(SYS_rt_sigqueueinfo, 129);
    assert.equal(SYS_tkill, 200);
    assert.equal(SYS_tgkill, 234);
    assert.equal(SYS_rt_tgsigqueueinfo, 297);
    assert.equal(SYS_pidfd_send_signal, 424);
    // The aliases must stay in sync with the table they alias.
    assert.equal(SYS_kill, X86_64_SYSCALLS.kill);
    assert.equal(SYS_tkill, X86_64_SYSCALLS.tkill);
    assert.equal(SYS_tgkill, X86_64_SYSCALLS.tgkill);
    assert.equal(SYS_rt_sigqueueinfo, X86_64_SYSCALLS.rt_sigqueueinfo);
    assert.equal(SYS_rt_tgsigqueueinfo, X86_64_SYSCALLS.rt_tgsigqueueinfo);
    assert.equal(SYS_pidfd_send_signal, X86_64_SYSCALLS.pidfd_send_signal);
  });
});
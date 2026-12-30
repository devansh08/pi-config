/*
 * command-launcher.c — seccomp command-isolation launcher for pi-tool-sandbox.
 *
 * Mounted read-only inside the Bubblewrap sandbox at
 * /opt/pi-bwrap/command-launcher. The in-sandbox Node server spawns this
 * program (detached: its own session/process group, pgid == sid == pid)
 * instead of spawning /usr/bin/bash directly. The launcher then:
 *
 *   1. reads a compiled cBPF seccomp program from an inherited descriptor
 *      (the server writes it to a per-command pipe on fd 3 and closes it);
 *   2. validates it (non-empty, 8-byte aligned, within the kernel's
 *      instruction limit);
 *   3. enables PR_SET_NO_NEW_PRIVS and installs the program as an additional
 *      seccomp filter (stacked on top of the sandbox-wide signal-isolation
 *      filter that Bubblewrap already applied to the server);
 *   4. closes the filter descriptor and replaces itself with Bash via
 *      execve() — no fork, no extra process.
 *
 * The installed program denies setsid(2) and setpgid(2) with EPERM, so Bash
 * and every descendant it creates cannot establish a new session or join/
 * create a different process group. (The setpgrp() library interface is
 * covered as well: on Linux glibc implements it via setpgid(0, 0).)
 *
 * ── Ordering invariant (why this exists as a separate process) ────────────
 * The server spawns the launcher with its own session/process group already
 * established (Node's detached: true calls setsid() in the child after
 * fork, BEFORE exec). That happens while only the sandbox-wide signal filter
 * is active. The command filter is installed AFTER the exec of this program,
 * so the group/session membership needed for the server's cancellation
 * (kill(-child_pgid, SIGTERM/SIGKILL)) is fixed before the denial exists.
 * The launcher itself never calls setsid()/setpgid() and never forks: it
 * only installs a filter and execve()s, which preserves pid, pgid and sid.
 * Therefore the PID the server tracks remains the PID of Bash, and the
 * process group the server signals remains the command's group.
 *
 * Fail-closed: any error (missing/unreadable descriptor, invalid program,
 * prctl failure, execve failure) prints a diagnostic to stderr and exits
 * non-zero WITHOUT executing Bash. There is no unfiltered fallback path.
 *
 * Process-topology invariant: the server's cancellation path signals the
 * group -pid, which is only correct if the detached spawn actually made
 * this process its own session/group leader (pgid == sid == pid). If
 * libuv's setsid() failed silently (e.g. denied by an inherited seccomp
 * filter), that assumption breaks and the command would leak out of any
 * cleanup. The launcher therefore verifies pid == pgid == sid before
 * installing anything and fails closed with a DISTINCT exit code (127) so
 * the server can tell a topology failure apart from a command's own exit
 * status (a normal bash exit is never 127 by convention here).
 *
 * Build: see launcher/build.sh (cc -O2, x86_64 and aarch64 supported — the
 * filter it installs is generated host-side by seccomp/filter.ts; this
 * program itself is architecture-independent C using only libc/syscalls).
 */

#define _GNU_SOURCE

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

#include <linux/filter.h> /* struct sock_filter, struct sock_fprog */

/* Some older headers lack these; fall back to the stable kernel ABI values. */
#ifndef PR_SET_NO_NEW_PRIVS
#define PR_SET_NO_NEW_PRIVS 38
#endif
#ifndef PR_SET_SECCOMP
#define PR_SET_SECCOMP 22
#endif
#ifndef SECCOMP_MODE_FILTER
#define SECCOMP_MODE_FILTER 2
#endif

/* Kernel limit (BPF_MAXINSNS) and our own transport cap. The server only
 * ever delivers a program built by seccomp/filter.ts (a handful of
 * instructions), so this is purely defensive. */
#define MAX_FILTER_INSTRS 4096
#define MAX_FILTER_BYTES (MAX_FILTER_INSTRS * sizeof(struct sock_filter))

static void die(const char *msg) {
  fprintf(stderr, "command-launcher: %s\n", msg);
  exit(1);
}

static void die_errno(const char *msg) {
  fprintf(stderr, "command-launcher: %s: %s\n", msg, strerror(errno));
  exit(1);
}

int main(int argc, char **argv) {
  /* ── Argument parsing ───────────────────────────────────────────────────
   * Usage: command-launcher --filter-fd N -- COMMAND [ARGS...]
   *
   * Everything after "--" is passed to execve() verbatim: argument
   * boundaries are preserved, the command string is never reinterpreted,
   * and no other shell is involved. */
  if (argc < 4) {
    die("usage: command-launcher --filter-fd N -- COMMAND [ARGS...]");
  }

  if (strcmp(argv[1], "--filter-fd") != 0) {
    die("first argument must be --filter-fd");
  }

  char *endptr = NULL;
  long fd_long = strtol(argv[2], &endptr, 10);
  if (endptr == argv[2] || *endptr != '\0' || fd_long < 3 || fd_long > 1023) {
    die("--filter-fd requires a descriptor number >= 3");
  }
  int filter_fd = (int)fd_long;

  if (strcmp(argv[3], "--") != 0) {
    die("expected '--' after --filter-fd N");
  }
  if (argc < 5) {
    die("no command specified after '--'");
  }
  /* argv[4..argc-1] is the command + arguments handed to execve(). */

  /* ── Process-topology invariant ─────────────────────────────────────────
   * Verify BEFORE installing the filter or exec'ing Bash that this process
   * is its own session and process-group leader (pid == pgid == sid), as
   * established by the server's detached spawn. If setsid() failed
   * silently, the server's kill(-pid) cancellation/cleanup would target a
   * group that does not exist and the command would leak — so fail closed
   * with a distinct exit code (127). execve() preserves pid/pgid/sid, so
   * this check remains valid for the Bash process that replaces us. */
  {
    pid_t my_pid = getpid();
    pid_t my_pgid = getpgid(0);
    pid_t my_sid = getsid(0);
    if (my_pgid != my_pid || my_sid != my_pid) {
      fprintf(stderr,
              "command-launcher: process topology invariant violated: "
              "pid=%d pgid=%d sid=%d (expected pid == pgid == sid; the "
              "detached spawn failed to create a new session)\n",
              (int)my_pid, (int)my_pgid, (int)my_sid);
      exit(127);
    }
  }

  /* ── Read the compiled program from the inherited descriptor ───────────
   * The writer (Node server) writes the program bytes and closes the pipe;
   * EOF delimits the end of the program. A short or empty read is a
   * failure — never execute Bash without the filter. */
  unsigned char *buf = malloc(MAX_FILTER_BYTES);
  if (buf == NULL) {
    die("out of memory allocating filter buffer");
  }

  size_t len = 0;
  for (;;) {
    if (len == MAX_FILTER_BYTES) {
      die("seccomp filter program exceeds the maximum size");
    }
    ssize_t n = read(filter_fd, buf + len, MAX_FILTER_BYTES - len);
    if (n < 0) {
      if (errno == EINTR) continue;
      die_errno("cannot read the seccomp filter descriptor");
    }
    if (n == 0) break; /* EOF: program complete */
    len += (size_t)n;
  }

  /* ── Validate before installing ─────────────────────────────────────────
   * A seccomp program is an array of 8-byte struct sock_filter
   * instructions. The kernel's cBPF verifier performs the authoritative
   * structural validation at install time; we reject the obvious
   * malformedness here so the failure is reported before any kernel
   * interaction and with a precise diagnostic. */
  if (len == 0) {
    die("the seccomp filter descriptor delivered an empty program");
  }
  if (len % sizeof(struct sock_filter) != 0) {
    die("the seccomp filter program is not a whole number of instructions (length not a multiple of 8)");
  }
  if (len / sizeof(struct sock_filter) > MAX_FILTER_INSTRS) {
    die("the seccomp filter program exceeds the kernel instruction limit");
  }

  /* ── Install ────────────────────────────────────────────────────────────
   * PR_SET_NO_NEW_PRIVS is a prerequisite for installing a filter without
   * CAP_SYS_ADMIN (it is idempotent; the process may already have it via
   * Bubblewrap). SECCOMP_MODE_FILTER stacks: this program is evaluated in
   * addition to the sandbox-wide signal-isolation filter, and the
   * restrictions are cumulative. Filters are inherited across fork/exec
   * and survive execve(), so Bash and every descendant get them. */
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
    free(buf);
    die_errno("prctl(PR_SET_NO_NEW_PRIVS) failed");
  }

  struct sock_fprog prog;
  prog.len = (unsigned short)(len / sizeof(struct sock_filter));
  prog.filter = (struct sock_filter *)buf;

  if (prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog) != 0) {
    free(buf);
    die_errno("prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER) failed");
  }

  /* The descriptor is no longer needed; Bash must not inherit it. */
  close(filter_fd);
  free(buf);

  /* ── Replace this process with Bash ─────────────────────────────────────
   * execve() preserves pid, pgid and sid, and the seccomp filters (including
   * the one just installed) carry over. The launcher creates no process of
   * its own, so the PID the server recorded for this command remains the
   * PID of Bash — the process-group cancellation path (kill(-pid)) keeps
   * working. On failure, exit non-zero: never fall back to running
   * anything unfiltered. */
  execv(argv[4], &argv[4]);
  die_errno("execv failed");

  /* Unreachable: execv() only returns on error. */
  return 1;
}
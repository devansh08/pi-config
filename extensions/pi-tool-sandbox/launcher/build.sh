#!/bin/sh
# Build the command launcher for the current architecture.
#
# This script produces a prebuilt binary for the current architecture in
# launcher/bin/ (command-launcher-<arch>). resolveCommandLauncherPath()
# (manager/sandbox-builder.ts) uses the prebuilt binary for the running
# architecture, compiling from source when none exists. Run it on each
# supported architecture to refresh the shipped binaries.
#
# Supported architectures match the seccomp filter implementation:
# x86_64 and aarch64. The binary itself is plain C (libc + prctl/read/
# execve only) and is architecture-independent; only the filter it installs
# is arch-specific, and that is generated host-side by seccomp/filter.ts.
set -eu

cd "$(dirname "$0")"

ARCH=$(uname -m)
case "$ARCH" in
  x86_64 | aarch64) ;;
  *)
    echo "unsupported architecture: $ARCH (supported: x86_64, aarch64)" >&2
    exit 1
    ;;
esac

CC=${CC:-cc}
mkdir -p bin
"$CC" -O2 -Wall -Wextra -o "bin/command-launcher-$ARCH" command-launcher.c
chmod 755 "bin/command-launcher-$ARCH"
echo "built bin/command-launcher-$ARCH"
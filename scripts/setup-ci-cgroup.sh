#!/usr/bin/env bash
# Creates a delegated cgroup v2 folder for the real sandbox limit tests.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this script as root (for example: sudo bash scripts/setup-ci-cgroup.sh)." >&2
  exit 1
fi

DEST="${1:-/sys/fs/cgroup/coding-terminal-ci}"
ROOT=/sys/fs/cgroup

if [ ! -f "$ROOT/cgroup.controllers" ]; then
  echo "cgroup v2 is not mounted at $ROOT" >&2
  exit 1
fi

for controller in memory cpu; do
  if ! grep -qw "$controller" "$ROOT/cgroup.controllers"; then
    echo "cgroup v2 controller '$controller' is not available" >&2
    exit 1
  fi
  if ! grep -qw "$controller" "$ROOT/cgroup.subtree_control"; then
    printf '+%s\n' "$controller" > "$ROOT/cgroup.subtree_control"
  fi
  if ! grep -qw "$controller" "$ROOT/cgroup.subtree_control"; then
    echo "Could not enable cgroup v2 controller '$controller' in $ROOT" >&2
    exit 1
  fi
done

mkdir -p "$DEST"

for controller in memory cpu; do
  if ! grep -qw "$controller" "$DEST/cgroup.controllers"; then
    echo "cgroup v2 controller '$controller' is not available in $DEST" >&2
    exit 1
  fi
  if ! grep -qw "$controller" "$DEST/cgroup.subtree_control"; then
    printf '+%s\n' "$controller" > "$DEST/cgroup.subtree_control"
  fi
  if ! grep -qw "$controller" "$DEST/cgroup.subtree_control"; then
    echo "Could not enable cgroup v2 controller '$controller' in $DEST" >&2
    exit 1
  fi
done

user="${SUDO_USER:-$(id -un)}"
group="$(id -gn "$user")"
chown -R "$user:$group" "$DEST"
# The runner starts outside $DEST. cgroup v2 checks write access to the common
# ancestor cgroup.procs when a process moves into a child cgroup. Its common
# ancestor with $DEST is the root cgroup, so let the runner migrate processes
# into the delegated folder. The runner already has sudo on this CI host.
chown "$user:$group" "$ROOT/cgroup.procs"

if command -v runuser >/dev/null 2>&1; then
  probe_runner=(runuser -u "$user" --)
elif command -v sudo >/dev/null 2>&1; then
  probe_runner=(sudo -u "$user" --)
else
  echo "Need runuser or sudo to check delegation for user '$user'." >&2
  exit 1
fi

probe="$DEST/coding-terminal-probe-$$"
cleanup_probe() {
  rmdir "$probe" 2>/dev/null || true
}
trap cleanup_probe EXIT

if ! "${probe_runner[@]}" sh -c '
  set -e
  probe="$1"
  mkdir "$probe"
  printf "max\n" > "$probe/memory.max"
  printf "100000 100000\n" > "$probe/cpu.max"
  printf "%s\n" "$$" > "$probe/cgroup.procs"
' sh "$probe"; then
  echo "cgroup delegation check failed for user '$user' in $DEST" >&2
  exit 1
fi
cleanup_probe
trap - EXIT

echo "Delegated cgroup v2 folder ready for $user: $DEST"

#!/usr/bin/env bash
# Creates a delegated cgroup v2 folder for the real sandbox limit tests.
set -euo pipefail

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
done

for controller in memory cpu; do
  if ! grep -qw "$controller" "$ROOT/cgroup.subtree_control"; then
    printf '+%s\n' "$controller" > "$ROOT/cgroup.subtree_control"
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
done

user="${SUDO_USER:-$(id -un)}"
group="$(id -gn "$user")"
chown -R "$user:$group" "$DEST"

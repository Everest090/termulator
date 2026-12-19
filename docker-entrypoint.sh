#!/bin/sh
set -eu

# Some hosts mount the workspace volume or disk as root. Fix its owner before
# starting the server as the non-root bun user.
if [ "$(id -u)" = "0" ]; then
  workspace_dir="${TERMINAL_WORKSPACES_DIR:-/data/workspaces}"
  if [ -d "$workspace_dir" ] && [ "$workspace_dir" != "/" ]; then
    chown -R bun:bun "$workspace_dir"
  fi
  exec su-exec bun:bun "$@"
fi
exec "$@"

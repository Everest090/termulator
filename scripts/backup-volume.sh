#!/usr/bin/env bash
# Back up a workspace volume into a compressed archive.
set -euo pipefail

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "Usage: $0 <volume-name> <backup-folder> [archive-name]" >&2
  exit 2
fi

volume="$1"
backup_dir="$(cd "$2" && pwd)"
archive="${3:-coding-terminal-data.tgz}"

docker run --rm \
  -v "$volume:/data:ro" \
  -v "$backup_dir:/backup" \
  alpine sh -eu -c 'tar czf "/backup/$1" -C /data .' _ "$archive"

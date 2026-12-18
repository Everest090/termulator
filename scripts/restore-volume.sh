#!/usr/bin/env bash
# Restore a workspace volume backup and give the files to the container user.
set -euo pipefail

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "Usage: $0 <volume-name> <backup-folder> [archive-name]" >&2
  exit 2
fi

volume="$1"
backup_dir="$(cd "$2" && pwd)"
archive="${3:-coding-terminal-data.tgz}"
if [ ! -f "$backup_dir/$archive" ]; then
  echo "Backup archive not found: $backup_dir/$archive" >&2
  exit 1
fi

docker run --rm \
  -v "$volume:/data" \
  -v "$backup_dir:/backup:ro" \
  alpine sh -eu -c 'tar xzf "/backup/$1" -C /data; chown -R 1000:1000 /data' _ "$archive"

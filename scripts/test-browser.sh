#!/usr/bin/env bash
# Builds the page and runs the browser tests. On some Linux hosts, Chromium
# may need libraries and fonts kept in .runtime/chromium-libs. Use them only
# outside CI and only when the caller has not set the matching variable.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

bash scripts/setup-rootfs.sh
bun run build

local_libs="$root/.runtime/chromium-libs"
if [ -z "${CI:-}" ] && [ -d "$local_libs" ]; then
  if [ -z "${LD_LIBRARY_PATH+x}" ]; then
    lib_dirs="$(find "$local_libs" -name '*.so*' -printf '%h\n' | sort -u | paste -sd: -)"
    if [ -n "$lib_dirs" ]; then
      export LD_LIBRARY_PATH="$lib_dirs"
    fi
  fi
  local_fonts="$local_libs/etc/fonts/fonts.local.conf"
  if [ -z "${FONTCONFIG_FILE+x}" ] && [ -f "$local_fonts" ]; then
    export FONTCONFIG_FILE="$local_fonts"
  fi
fi

TERMINAL_BROWSER_TEST_REQUIRED=1 bun test tests/browser.test.ts

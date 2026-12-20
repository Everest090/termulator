#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

step() {
  printf '\n==> %s\n' "$1"
}

step "Workflow YAML validation"
bun test tests/workflows.test.ts

step "Typecheck"
bun run typecheck

step "Build"
bun run build

# Server, client and unit tests that do not need the local container image or nginx.
mkdir -p .runtime
step "Focused tests"
bun test \
  tests/auth.test.ts \
  tests/backup-restore.test.ts \
  tests/client-auth.test.ts \
  tests/client-session.test.ts \
  tests/managed-runtime.test.ts \
  tests/observability.test.ts \
  tests/runtime.test.ts \
  tests/sandbox-cgroup.test.ts \
  tests/sandbox-cpu.test.ts \
  tests/sandbox-exit.test.ts \
  tests/sandbox-memory.test.ts \
  tests/sandbox-process.test.ts \
  tests/workspace-delete-policy.test.ts \
  tests/workspace-store.test.ts \
  tests/workspace-upload-busy.test.ts

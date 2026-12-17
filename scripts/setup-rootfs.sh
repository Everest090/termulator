#!/usr/bin/env bash
# Downloads the Alpine Linux root filesystem used as the base for each container
# and installs Python 3, Node.js and npm into it. Run once, or let `bun run dev`
# run it for you. It is idempotent.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME="$ROOT/.runtime"
ROOTFS="$RUNTIME/rootfs"
VERSION="3.20.3"
URL="https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86_64/alpine-minirootfs-${VERSION}-x86_64.tar.gz"

if [ ! -x "$ROOTFS/bin/busybox" ]; then
  echo "Downloading Alpine ${VERSION} root filesystem..."
  mkdir -p "$RUNTIME"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL -o "$tmp/alpine.tgz" "$URL"
  rm -rf "$ROOTFS.new"
  mkdir -p "$ROOTFS.new"
  tar -xzf "$tmp/alpine.tgz" -C "$ROOTFS.new" --no-same-owner
  rm -rf "$ROOTFS"
  mv "$ROOTFS.new" "$ROOTFS"
fi

if [ ! -x "$ROOTFS/usr/bin/python3" ] || [ ! -x "$ROOTFS/usr/bin/node" ] || [ ! -x "$ROOTFS/usr/bin/npm" ]; then
  echo "Installing python3, nodejs and npm into the root filesystem..."
  # apk needs a resolver, /proc and /dev while it works. The install runs in a
  # user namespace, so it needs no root access on this host and the container
  # still has no network when it runs.
  cp /etc/resolv.conf "$ROOTFS/etc/resolv.conf" 2>/dev/null || true
  TOOLS_ROOT="$ROOTFS" /usr/bin/unshare \
    --user --map-root-user --mount --pid --fork -- \
    /bin/sh -s <<'EOS'
set -e
ROOT="$TOOLS_ROOT"
mount --make-rprivate / 2>/dev/null || true
for dev in null zero full random urandom tty; do
  [ -e "$ROOT/dev/$dev" ] || : > "$ROOT/dev/$dev"
  mount --bind "/dev/$dev" "$ROOT/dev/$dev"
done
mount -t proc proc "$ROOT/proc"
exec /usr/sbin/chroot "$ROOT" /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root \
  /sbin/apk add --no-cache python3 nodejs npm
EOS
  rm -f "$ROOTFS/etc/resolv.conf"
  # apk ran with bind-mounted devices; remove the empty placeholder files.
  for dev in null zero full random urandom tty; do
    rm -f "$ROOTFS/dev/$dev"
  done
fi

# Node.js needs jitless mode to fit under the per-process memory cap. Put the
# wrapper in the shared base image once so each sandbox does not have to copy
# the node binary into its writable layer.
if [ -x "$ROOTFS/usr/bin/node" ] && [ ! -e "$ROOTFS/usr/bin/node.real" ]; then
  mv "$ROOTFS/usr/bin/node" "$ROOTFS/usr/bin/node.real"
fi
if [ -x "$ROOTFS/usr/bin/node.real" ]; then
  printf '#!/bin/sh\nexec /usr/bin/node.real --jitless --no-expose-wasm "$@"\n' > "$ROOTFS/usr/bin/node"
  chmod 755 "$ROOTFS/usr/bin/node"
fi

mkdir -p "$ROOTFS/root" "$ROOTFS/tmp"
chmod 1777 "$ROOTFS/tmp"

# Small sample programs, saved in the login home folder.
cat > "$ROOTFS/root/hello.py" <<'PYEOF'
for i in range(1, 4):
    print(f"hello from Python {i}")
PYEOF

cat > "$ROOTFS/root/hello.js" <<'JSEOF'
for (let i = 1; i <= 3; i++) {
  console.log(`hello from Node.js ${i}`)
}
JSEOF
chmod 644 "$ROOTFS/root/hello.py" "$ROOTFS/root/hello.js"

# Prompt and welcome text for the interactive login shell.
mkdir -p "$ROOTFS/etc/profile.d"
cat > "$ROOTFS/etc/profile.d/coding-terminal.sh" <<'EOF'
case "$-" in
  *i*)
    printf '\n\033[1;33mCoding terminal\033[0m - Alpine Linux in an isolated container.\n'
    printf 'Tools: python3 (Python 3), node (Node.js), npm, and BusyBox tools (sh, vi, awk, sed, grep).\n'
    printf '\nSample programs are saved in /root:\n'
    printf '\n/root/hello.py                     Run: python3 hello.py\n'
    printf '  for i in range(1, 4):\n'
    printf '      print(f"hello from Python {i}")\n'
    printf '\n/root/hello.js                     Run: node hello.js\n'
    printf '  for (let i = 1; i <= 3; i++) {\n'
    printf '    console.log(`hello from Node.js ${i}`)\n'
    printf '  }\n'
    printf '\nEdit them with vi, or write your own file and run it.\n'
    printf 'Files in /root are saved for your next session: up to 32 MB total\n'
    printf 'and 1,000 files or folders, with 10 MB per file. Other folders,\n'
    printf 'such as /tmp and /etc, are not saved.\n'
    printf 'No network. pip is not installed, and npm cannot download packages.\n\n'
    ;;
esac
PS1='dev@box:\w\$ '
EOF
chmod 644 "$ROOTFS/etc/profile.d/coding-terminal.sh"

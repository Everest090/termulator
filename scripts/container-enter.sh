#!/bin/sh
# Runs inside the new user, mount, PID, UTS, IPC and network namespaces.
# It mounts a limited tmpfs root, applies kernel limits, and starts the shell.
set -e
ROOT="$1"
BASE="$2"
SEED="$3"
SAVE="$4"
PROCESS_LIMIT="${5:-64}"
MEMORY_BYTES="${6:-536870912}"
DISK_BYTES="${7:-268435456}"
ENTRY_LIMIT="${8:-20000}"

# Do not let bind mounts spread back to the host mount namespace.
mount --make-rprivate / 2>/dev/null || true

# The tmpfs size and inode limits are hard kernel caps for the whole sandbox.
mount -t tmpfs -o "size=$DISK_BYTES,nr_inodes=$ENTRY_LIMIT,mode=755" tmpfs "$ROOT"
cp -a "$BASE"/. "$ROOT"/
if [ -d "$SEED/root" ]; then
  rm -rf "$ROOT/root"
  mkdir -p "$ROOT/root"
  cp -a "$SEED/root/." "$ROOT/root/"
fi
# Node.js needs jitless mode to fit under the memory address space cap.
if [ -x "$ROOT/usr/bin/node" ] && [ ! -e "$ROOT/usr/bin/node.real" ]; then
  mv "$ROOT/usr/bin/node" "$ROOT/usr/bin/node.real"
  printf '#!/bin/sh\nexec /usr/bin/node.real --jitless --no-expose-wasm "$@"\n' > "$ROOT/usr/bin/node"
  chmod 755 "$ROOT/usr/bin/node"
fi

for dev in null zero full random urandom tty; do
  [ -e "$ROOT/dev/$dev" ] || : > "$ROOT/dev/$dev"
  mount --bind "/dev/$dev" "$ROOT/dev/$dev"
done
# Expose only this session's own terminal device. Binding the host /dev/pts
# directory would let one session open the terminals of other sessions.
tty_path="$(readlink /proc/self/fd/0 2>/dev/null || true)"
case "$tty_path" in
  /dev/pts/[0-9]*)
    mkdir -p "$ROOT/dev/pts"
    : > "$ROOT$tty_path"
    mount --bind "$tty_path" "$ROOT$tty_path"
    ;;
esac
chmod 1777 "$ROOT/tmp"

# Kernel limits for every process in this sandbox:
# - RLIMIT_NPROC is counted for this user namespace, so it caps only this
#   sandbox at its own process limit.
# - RLIMIT_AS caps one process at the sandbox memory limit. The node wrapper
#   runs Node.js in jitless mode so it fits under this address space limit.
# - RLIMIT_FSIZE caps each file at 10 MB, RLIMIT_CPU gives 60 seconds and core
#   dumps are off.
status=0
/usr/bin/unshare --pid --fork --mount-proc="$ROOT/proc" -- \
  /usr/bin/prlimit \
  --nproc="$PROCESS_LIMIT:$PROCESS_LIMIT" \
  --as="$MEMORY_BYTES:$MEMORY_BYTES" \
  --fsize=10485760:10485760 \
  --cpu=60:60 \
  --core=0:0 \
  /usr/sbin/chroot "$ROOT" /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  HOME=/root TERM=xterm-256color LANG=C.UTF-8 \
  /bin/sh -c '
    cd /root
    /bin/busybox setsid -c /bin/sh -l
    exit $?
  ' || status=$?

# Copy /root to the host while the tmpfs is still mounted, so a normal shell
# exit can save the workspace after the container is gone.
rm -rf "$SAVE"
mkdir -p "$SAVE/root"
if [ -d "$ROOT/root" ]; then
  cp -a "$ROOT/root/." "$SAVE/root/" 2>/dev/null || true
fi
exit "$status"

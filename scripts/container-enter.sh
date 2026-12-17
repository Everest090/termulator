#!/bin/sh
# Runs inside the new user, mount, PID, UTS, IPC and network namespaces.
# It mounts a shared read-only base image with a limited writable tmpfs layer,
# applies kernel limits, and starts the shell.
set -e
ROOT="$1"
BASE="$2"
SEED="$3"
SAVE="$4"
PROCESS_LIMIT="$5"
MEMORY_BYTES="$6"
DISK_BYTES="$7"
ENTRY_LIMIT="$8"
CPU_SECONDS="${9:-60}"

# Do not let bind mounts spread back to the host mount namespace.
mount --make-rprivate / 2>/dev/null || true

# Keep the base image shared as a read-only lower layer. Only files added or
# changed by this sandbox use its limited tmpfs upper layer. If overlayfs is
# not allowed in this user namespace, fall back to a full tmpfs copy.
INSTANCE="$(dirname "$ROOT")"
UPPER="$INSTANCE/upper"
mkdir -p "$UPPER"
mount -t tmpfs -o "size=$DISK_BYTES,nr_inodes=$ENTRY_LIMIT,mode=700" tmpfs "$UPPER"
mkdir -p "$UPPER/data" "$UPPER/work"
if ! mount -t overlay overlay -o "lowerdir=$BASE,upperdir=$UPPER/data,workdir=$UPPER/work" "$ROOT" 2>/dev/null; then
  umount "$UPPER" 2>/dev/null || true
  mount -t tmpfs -o "size=$DISK_BYTES,nr_inodes=$ENTRY_LIMIT,mode=755" tmpfs "$ROOT"
  cp -a "$BASE"/. "$ROOT"/
fi
if [ -d "$SEED/root" ]; then
  rm -rf "$ROOT/root"
  mkdir -p "$ROOT/root"
  cp -a "$SEED/root/." "$ROOT/root/"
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

# Kernel limits for every process in this sandbox:
# - RLIMIT_NPROC is counted for this user namespace, so it caps only this
#   sandbox at its own process limit.
# - RLIMIT_AS caps each process's virtual address space at the memory limit.
#   The server also puts the sandbox in its own cgroup v2 memory.max cap when
#   the host allows it; that cap covers all processes and tmpfs pages together.
#   Without that cgroup, a host watchdog kills processes when the total memory
#   of the process tree plus sandbox tmpfs passes the cap. RLIMIT_AS stays as
#   the per-process fallback and keeps single-process allocations bounded. The
#   shared node wrapper runs Node.js in jitless mode so it fits under this cap.
# - RLIMIT_FSIZE caps each file at 10 MB and core dumps are off. RLIMIT_CPU
#   is a per-process backstop. The server also caps the total CPU bandwidth
#   and total CPU time for the whole sandbox with a cgroup, or with a host
#   watchdog when the cgroup is not usable.
status=0
/usr/bin/unshare --pid --fork --mount-proc="$ROOT/proc" -- \
  /usr/bin/prlimit \
  --nproc="$PROCESS_LIMIT:$PROCESS_LIMIT" \
  --as="$MEMORY_BYTES:$MEMORY_BYTES" \
  --fsize=10485760:10485760 \
  --cpu="$CPU_SECONDS:$CPU_SECONDS" \
  --core=0:0 \
  /usr/sbin/chroot "$ROOT" /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  HOME=/root TERM=xterm-256color LANG=C.UTF-8 \
  /bin/sh -c '
    cd /root
    /bin/busybox setsid -c /bin/sh -l
    exit $?
  ' || status=$?

# Copy /root to a staging folder while the sandbox root is still mounted, and
# move it into place only after the whole copy succeeds. A failed copy leaves
# no save folder, so the server keeps the previous saved workspace.
STAGE="$SAVE/root.tmp"
if mkdir "$STAGE" && cp -a "$ROOT/root/." "$STAGE/" 2>/dev/null; then
  mv "$STAGE" "$SAVE/root" 2>/dev/null || true
fi
rm -rf "$STAGE" 2>/dev/null || true
exit "$status"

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

# The wrapper writes exit facts here after the login shell exits. The file is
# on the host side, so the report still works when the sandbox disk is full.
LIMIT_FLAGS="$INSTANCE/limit-flags"
: > "$LIMIT_FLAGS"
: > "$ROOT/.limit-flags"
mount --bind "$LIMIT_FLAGS" "$ROOT/.limit-flags" 2>/dev/null || true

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
  /usr/bin/python3 -c '
import errno, json, os, sys
pid = os.fork()
if pid == 0:
    try:
        os.chdir("/root")
        os.execv("/bin/busybox", ["/bin/busybox", "setsid", "-c", "/bin/sh", "-l"])
    finally:
        os._exit(127)
_, status = os.waitpid(pid, 0)
if os.WIFSIGNALED(status):
    sig = os.WTERMSIG(status)
    code = 128 + sig
else:
    sig = 0
    code = os.WEXITSTATUS(status)
process_limit = False
if code == 2:
    # The login shell itself used one process slot, so a full table now has
    # one free slot. Hold one probe child and try a second fork. The second
    # fork fails only when the table was full before the shell exited.
    try:
        read_fd, write_fd = os.pipe()
        holder = os.fork()
        if holder == 0:
            os.close(write_fd)
            try:
                os.read(read_fd, 1)
            finally:
                os._exit(0)
        os.close(read_fd)
        try:
            probe = os.fork()
            if probe == 0:
                os._exit(0)
            os.waitpid(probe, 0)
        except OSError as error:
            process_limit = error.errno == errno.EAGAIN
        finally:
            try:
                os.kill(holder, 9)
            except OSError:
                pass
            os.close(write_fd)
            try:
                os.waitpid(holder, 0)
            except OSError:
                pass
    except OSError:
        pass
disk_full = False
if code != 0:
    probe_path = "/.coding-terminal-disk-probe"
    try:
        fd = os.open(probe_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, b"x")
        finally:
            os.close(fd)
        os.unlink(probe_path)
    except OSError as error:
        if error.errno in (errno.ENOSPC, errno.EDQUOT):
            disk_full = True
        try:
            os.unlink(probe_path)
        except OSError:
            pass
try:
    with open("/.limit-flags", "w") as handle:
        json.dump({"signal": sig, "processLimit": process_limit, "diskFull": disk_full}, handle)
except OSError:
    pass
sys.exit(code)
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

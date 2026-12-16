#!/bin/sh
# Runs inside the new user, mount, PID, UTS, IPC and network namespaces.
# It prepares the private root filesystem, applies limits, and starts the shell.
set -e
ROOT="$1"

# Do not let bind mounts spread back to the host mount namespace.
mount --make-rprivate / 2>/dev/null || true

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
mount -t proc proc "$ROOT/proc"
chmod 1777 "$ROOT/tmp"

# Limits for each process the shell starts:
# -t: CPU seconds, -v: address space in KB, -f: file size (512-byte blocks in
# dash, so 20480 is 10 MB), -c: no core dumps. The process count limit is set
# with prlimit below because dash has no "ulimit -u".
ulimit -t 60 2>/dev/null || true
# Node.js reserves about 2 GB of virtual address space at startup, so the
# address space limit is 2 GB (2097152 KB) per process.
ulimit -v 2097152 2>/dev/null || true
ulimit -f 20480 2>/dev/null || true
ulimit -c 0 2>/dev/null || true

# setsid gives the shell its own session and a controlling terminal, so job
# control, Ctrl+C and full-screen tools like vi work. --wait keeps it as PID 1.
# prlimit sets the process count limit; it counts every process of the server
# user, so the server and all sessions share the value.
exec /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  HOME=/root TERM=xterm-256color LANG=C.UTF-8 \
  /usr/bin/prlimit --nproc=128:128 \
  /usr/bin/setsid --fork --wait --ctty \
  /usr/sbin/chroot "$ROOT" /bin/sh -c 'cd /root && exec /bin/sh -l'

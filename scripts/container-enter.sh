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

case "$0" in
  */*) SCRIPT_DIR="${0%/*}" ;;
  *) SCRIPT_DIR=. ;;
esac
. "$SCRIPT_DIR/chroot-path.sh"
CHROOT="$(resolve_chroot || true)"
if [ -z "$CHROOT" ] || [ ! -x "$CHROOT" ]; then
  echo "Container error: the chroot command is missing." >&2
  exit 1
fi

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

# A normal shell exit writes this host file. The interactive shell uses an
# EXIT trap for exit, command exit, EOF (Ctrl-D), and unalias. Non-interactive
# shells do not read ENV, so /bin/sh wraps command strings, script files and
# stdin scripts and loads exit and command aliases that write the same marker
# only when the shell calls `exit` or `command exit`. The wrapper then skips
# limit probes, so a deliberate shell exit keeps the generic exit message even
# when a disk or process limit is active.
EXPLICIT_EXIT="$INSTANCE/explicit-exit"
: > "$EXPLICIT_EXIT"
: > "$ROOT/.coding-terminal-explicit-exit"
mount --bind "$EXPLICIT_EXIT" "$ROOT/.coding-terminal-explicit-exit" 2>/dev/null || true
cat > "$ROOT/.coding-terminal-shell-env" <<'ENVEOF'
ct_exit() {
  st=$?
  echo explicit 2>/dev/null > /.coding-terminal-explicit-exit || :
  if [ "$#" -gt 0 ]; then \command exit "$@"; fi
  \command exit "$st"
}
ct_command() {
  st=$?
  if [ "${1:-}" != exit ]; then
    \command "$@"
    return
  fi
  shift
  if [ "$#" -eq 0 ]; then set -- "$st"; fi
  ct_exit "$@"
}
alias exit=ct_exit
case $- in
  *i*) trap 'echo explicit 2>/dev/null > /.coding-terminal-explicit-exit || :' 0 ;;
  *) alias command=ct_command ;;
esac
ENVEOF
chmod 644 "$ROOT/.coding-terminal-shell-env"

# Non-interactive command strings, script files and stdin scripts need the
# exit alias too. Parse shell options so combined flags like -ec keep all
# options. Use only shell builtins because the process table may be full.
rm -f "$ROOT/bin/sh"
cat > "$ROOT/bin/sh" <<'SHEOF'
#!/bin/busybox sh
opts=
command_mode=0
stdin_mode=0
noexec_mode=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --)
      shift
      break
      ;;
    -)
      shift
      break
      ;;
    -?*|+?*)
      option=$1
      opts="${opts:+$opts }$option"
      shift
      case "$option" in
        -*c*) command_mode=1 ;;
        -*s*) stdin_mode=1 ;;
        -*n*) noexec_mode=1 ;;
        +*n*) noexec_mode=0 ;;
        -*o|+*o)
          if [ "$#" -gt 0 ]; then
            opts="$opts $1"
            case "$option:$1" in
              -o:noexec) noexec_mode=1 ;;
              +o:noexec) noexec_mode=0 ;;
            esac
            shift
          fi
          ;;
      esac
      ;;
    *)
      break
      ;;
  esac
done
if [ "$noexec_mode" = 1 ]; then
  set -- $opts "$@"
  exec /bin/busybox sh "$@"
fi
if [ "$command_mode" = 1 ]; then
  if [ "$#" -eq 0 ]; then
    echo "sh: -c requires an argument" >&2
    exit 2
  fi
  cmd=$1
  shift
  if [ "$#" -eq 0 ]; then set -- "$0"; fi
  name=$1
  shift
  code='. /.coding-terminal-shell-env
CT_CMD=$1
shift
eval "$CT_CMD"'
  set -- $opts "$code" "$name" "$cmd" "$@"
elif [ "$stdin_mode" = 1 ] || [ "$#" -eq 0 ]; then
  if [ -t 0 ]; then
    set -- $opts "$@"
    exec /bin/busybox sh "$@"
  fi
  code='. /.coding-terminal-shell-env
. /proc/self/fd/0'
  set -- $opts -c "$code" "$0" "$@"
else
  script=$1
  shift
  code='. /.coding-terminal-shell-env
CODING_SCRIPT=$0
case "$CODING_SCRIPT" in */*) ;; *) CODING_SCRIPT=./$CODING_SCRIPT ;; esac
. "$CODING_SCRIPT"'
  set -- $opts -c "$code" "$script" "$@"
fi
exec /bin/busybox sh "$@"
SHEOF
chmod 755 "$ROOT/bin/sh"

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
  "$CHROOT" "$ROOT" /usr/bin/env -i \
  PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  HOME=/root TERM=xterm-256color LANG=C.UTF-8 \
  ENV=/.coding-terminal-shell-env \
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
explicit_exit = False
try:
    with open("/.coding-terminal-explicit-exit") as handle:
        explicit_exit = handle.read().strip() == "explicit"
except OSError:
    pass
process_limit = False
if code == 2 and not explicit_exit:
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
if sig == 0 and code != 0 and not explicit_exit:
    # A signal kill is not a full-disk write failure. SIGXFSZ is reported in
    # the signal flag above and classified from that flag.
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
# no save folder, so the server keeps the previous saved workspace. Mark the
# instance as exiting first, then wait for an in-progress upload so the
# snapshot includes files that upload is writing.
STAGE="$SAVE/root.tmp"
EXITING="$INSTANCE/exiting"
UPLOAD_LOCK="$INSTANCE/upload-lock"
: > "$EXITING" 2>/dev/null || true
lock_held=1
waited=0
deadline=$(( $(date +%s) + 30 ))
while ! mkdir "$UPLOAD_LOCK" 2>/dev/null; do
  if [ "$waited" -ge 1500 ] || [ "$(date +%s)" -ge "$deadline" ]; then
    lock_held=0
    break
  fi
  waited=$((waited + 1))
  sleep 0.01 2>/dev/null || sleep 1
done
if mkdir "$STAGE" && cp -a "$ROOT/root/." "$STAGE/" 2>/dev/null; then
  mv "$STAGE" "$SAVE/root" 2>/dev/null || true
fi
if [ "$lock_held" = 1 ]; then rmdir "$UPLOAD_LOCK" 2>/dev/null || true; fi
rm -rf "$STAGE" 2>/dev/null || true
exit "$status"

# Print the chroot command path. Check fixed system paths first so a
# user-writable folder on PATH cannot supply a different chroot. Ubuntu 24.04
# installs it in /usr/sbin and Ubuntu 26.04 installs it in /usr/bin.
# The first argument is an optional root prefix for tests.
resolve_chroot() {
  _chroot_prefix="${1:-}"
  for _chroot_candidate in /usr/bin/chroot /usr/sbin/chroot /bin/chroot /sbin/chroot; do
    if [ -x "$_chroot_prefix$_chroot_candidate" ]; then
      printf '%s\n' "$_chroot_prefix$_chroot_candidate"
      return 0
    fi
  done
  return 1
}

#!/bin/bash
# Runs one command in a bubblewrap sandbox: no network, a read-only system, a blank home, and from the host only the
# worktree, the temp folder (at /tmp) and the given read-only paths. The environment holds only HOME,
# PATH=/usr/bin:/bin, LANG, TMPDIR and the --env values, plus PWD, which bubblewrap itself sets to the worktree.
# Usage: scripts/sandbox.sh --work DIR --tmp DIR [--ro PATH]... [--env NAME=VALUE]... -- CMD ARGS
# A wrong call exits 125 before anything starts. So does a --work, --tmp or --ro path that, once its links are
# resolved, is the home folder or holds it, holds ~/.config/night-crew, or lies inside it: the env file there holds
# the crew's tokens.
set -euo pipefail

readonly BWRAP=/usr/bin/bwrap
readonly REALPATH=/usr/bin/realpath

refuse() {
  printf 'sandbox.sh: %s\n' "$1" >&2
  exit 125
}

need_value() {
  (($# >= 2)) || refuse "$1 needs a value"
}

# An absolute path that exists and is not the root folder, which would bring the whole host in.
check_path() {
  local what="$1" path="$2"
  [[ "$path" == /* ]] || refuse "$what must be an absolute path: $path"
  [[ "$path" != "/" ]] || refuse "$what must not be the root folder"
  [[ -e "$path" ]] || refuse "$what does not exist: $path"
  private_check "$what" "$path"
}

# True when the first path is the second or lies inside it. Both are resolved paths.
within() {
  local inner="$1" outer="$2"
  [[ "$inner" == "$outer" || "$inner" == "${outer%/}/"* ]]
}

# The home folder and the crew's settings folder never enter the sandbox, not even through a link.
private_check() {
  local what="$1" path="$2" real
  real="$("$REALPATH" -e -- "$path")" || refuse "$what cannot be resolved: $path"
  if within "$home_real" "$real"; then refuse "$what is the home folder or holds it: $path"; fi
  if within "$settings_real" "$real"; then refuse "$what holds $settings_real: $path"; fi
  if within "$real" "$settings_real"; then refuse "$what lies inside $settings_real: $path"; fi
}

work=""
tmp=""
ro=()
env=()
while (($# > 0)); do
  case "$1" in
    --work) need_value "$@"; work="$2"; shift 2 ;;
    --tmp) need_value "$@"; tmp="$2"; shift 2 ;;
    --ro) need_value "$@"; ro+=("$2"); shift 2 ;;
    --env) need_value "$@"; env+=("$2"); shift 2 ;;
    --) shift; break ;;
    *) refuse "unknown option: $1" ;;
  esac
done
(($# > 0)) || refuse "no command was given after --"

[[ -n "$work" ]] || refuse "--work is required"
[[ -n "$tmp" ]] || refuse "--tmp is required"
[[ "${HOME:-}" == /* && "$HOME" != "/" ]] || refuse "HOME must be an absolute path other than /"
[[ -x "$REALPATH" ]] || refuse "realpath is missing: $REALPATH"
home_real="$("$REALPATH" -m -- "$HOME")" || refuse "HOME cannot be resolved: $HOME"
settings_real="$("$REALPATH" -m -- "$HOME/.config/night-crew")" || refuse "the settings folder cannot be resolved"
[[ "$home_real" != "/" ]] || refuse "HOME must not resolve to the root folder"
check_path "--work" "$work"
check_path "--tmp" "$tmp"
[[ -d "$work" ]] || refuse "--work is not a folder: $work"
[[ -d "$tmp" ]] || refuse "--tmp is not a folder: $tmp"
for path in "${ro[@]}"; do check_path "--ro" "$path"; done
for pair in "${env[@]}"; do
  [[ "$pair" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || refuse "--env must be NAME=VALUE: $pair"
  case "${pair%%=*}" in
    HOME | PATH | TMPDIR) refuse "--env may not set ${pair%%=*}" ;;
  esac
done
[[ -x "$BWRAP" ]] || refuse "bubblewrap is missing: $BWRAP"

# A later mount can sit inside an earlier one, so the temp folder comes first, then the blank home, then the worktree
# and the read-only paths, which may lie inside the home folder.
args=(
  --unshare-all --die-with-parent --new-session --clearenv
  --ro-bind /usr /usr --ro-bind /etc /etc
  --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64
  --proc /proc --dev /dev --tmpfs /run
  --bind "$tmp" /tmp
  --tmpfs "$HOME"
  --bind "$work" "$work"
)
for path in "${ro[@]}"; do args+=(--ro-bind "$path" "$path"); done
args+=(
  --chdir "$work"
  --setenv HOME "$HOME" --setenv PATH /usr/bin:/bin --setenv LANG "${LANG:-C.UTF-8}" --setenv TMPDIR /tmp
)
for pair in "${env[@]}"; do args+=(--setenv "${pair%%=*}" "${pair#*=}"); done

exec "$BWRAP" "${args[@]}" -- "$@"

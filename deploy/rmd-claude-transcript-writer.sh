#!/usr/bin/env bash
set -eu

# Run a transcript writer with the shared half of the archive exclusion. The
# lock is provisioned once in the config directory and shared through its binds.
# Keep this shell alive so a child closing inherited descriptors cannot drop it.
if [ -n "${RMD_CLAUDE_TRANSCRIPT_EXECUTABLE:-}" ]; then
  config="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  set -- "$RMD_CLAUDE_TRANSCRIPT_EXECUTABLE" "$@"
elif [ "$#" -ge 2 ]; then
  config="$1"
  shift
else
  config=""
fi
if [[ "$config" != /* ]]; then
  echo 'Usage: rmd-claude-transcript-writer.sh /absolute/claude-config-dir command [arg ...]' >&2
  exit 64
fi
lock="$config/.rmd-transcript-writers.lock"
pin="$config/.rmd-transcript-writers.lock-id"
stable_file() {
  local attrs
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%u:%a' -- "$1" 2>/dev/null)" = 0:444 ] || return 1
  attrs="$(lsattr -d -- "$1" 2>/dev/null)" || return 1
  [[ "${attrs%% *}" == *i* ]]
}
if ! stable_file "$pin" || ! exec 7<"$pin" || ! IFS=' ' read -r config_id lock_id extra <&7 ||
   ! [[ "$config_id" =~ ^[0-9]+:[0-9]+$ && "$lock_id" =~ ^[0-9]+:[0-9]+$ ]] ||
   [ -n "$extra" ] || IFS= read -r extra <&7 || [ -n "$extra" ] ||
   [ "$(stat -Lc '%d:%i' -- "$config" 2>/dev/null)" != "$config_id" ] ||
   ! stable_file "$lock" || ! exec 8<"$lock" ||
   [ "$(stat -Lc '%d:%i' -- /dev/fd/8 2>/dev/null)" != "$lock_id" ] || ! flock -s 8 ||
   ! stable_file "$pin" || [ ! "$pin" -ef /dev/fd/7 ] ||
   ! stable_file "$lock" || [ ! "$lock" -ef /dev/fd/8 ] ||
   [ "$(stat -Lc '%d:%i' -- "$config" 2>/dev/null)" != "$config_id" ]; then
  echo 'Claude transcript writer refused: cannot hold the shared store lock' >&2
  exit 75
fi
exec 7<&-
# A managed SDK may signal only its direct child. Forward cancellation and
# keep the lock while the CLI exits. Its process group still belongs to the SDK.
child=""
interrupted=""
forward_cancellation() {
  interrupted="$1"
  [ -z "$child" ] || kill "-$1" "$child" 2>/dev/null || true
}
trap 'forward_cancellation TERM' TERM
trap 'forward_cancellation INT' INT
# Bash ignores INT and QUIT for asynchronous commands without job control.
CLAUDE_CONFIG_DIR="$config" env --default-signal=INT,QUIT -- "$@" <&0 &
child=$!
[ -z "$interrupted" ] || forward_cancellation "$interrupted"
while true; do
  interrupted=""
  status=0
  wait "$child" || status=$?
  [ -n "$interrupted" ] || exit "$status"
done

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
if [ ! -f "$lock" ] || [ -L "$lock" ] || ! exec 8<"$lock" || ! flock -s 8 ||
   [ ! "$lock" -ef /dev/fd/8 ] || [ -L "$lock" ]; then
  echo 'Claude transcript writer refused: cannot hold the shared store lock' >&2
  exit 75
fi
# A managed SDK may signal only its direct child. Forward cancellation and
# keep the lock while the CLI exits. Its process group still belongs to the SDK.
child=""
interrupted=0
forward_cancellation() {
  interrupted=1
  [ -z "$child" ] || kill -TERM "$child" 2>/dev/null || true
}
trap forward_cancellation TERM INT
CLAUDE_CONFIG_DIR="$config" "$@" <&0 &
child=$!
[ "$interrupted" = 0 ] || forward_cancellation
while true; do
  interrupted=0
  status=0
  wait "$child" || status=$?
  [ "$interrupted" = 1 ] || exit "$status"
done

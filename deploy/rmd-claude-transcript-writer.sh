#!/usr/bin/env bash
set -eu

# Run a transcript writer with the shared half of the archive exclusion. The
# lock is provisioned once in the config directory and shared through its binds.
# Keep the supervisor alive so a child closing inherited descriptors cannot drop it.
# Never repoint CLAUDE_CONFIG_DIR: Claude Code 2.1.330 keeps .claude.json in
# $CLAUDE_CONFIG_DIR when it is set and in $HOME otherwise, so exporting the
# shared store would move the private HOME's .claude.json into it. The lock must
# instead name the same physical store the writer resolves for its transcripts.
if [ -n "${RMD_CLAUDE_TRANSCRIPT_EXECUTABLE:-}" ]; then
  config="${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}"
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
# The writer's own config dir. It may be the store itself (the whole .claude
# linked) or a private dir whose projects/ alone links to the store (W1-T15510).
writer_dir="${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}"
lock="$config/.rmd-transcript-writers.lock"
pin="$config/.rmd-transcript-writers.lock-id"
stable_file() {
  local attrs
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%u:%a' -- "$1" 2>/dev/null)" = 0:444 ] || return 1
  attrs="$(lsattr -d -- "$1" 2>/dev/null)" || return 1
  [[ "${attrs%% *}" == *i* ]]
}
# The invariant the archive exclusion needs: the writer's transcripts are the
# store's transcripts. Before the first transcript neither projects/ exists yet,
# and the CLI creates it in its config dir, so that dir must then be the store.
transcripts_in_store() {
  if [ -e "$writer_dir/projects" ] || [ -L "$writer_dir/projects" ]; then
    [ -d "$config/projects" ] && [ "$writer_dir/projects" -ef "$config/projects" ]
  else
    [ ! -e "$config/projects" ] && [ "$(stat -Lc '%d:%i' -- "$writer_dir" 2>/dev/null)" = "$config_id" ]
  fi
}
if ! stable_file "$pin" || ! exec 7<"$pin" || ! IFS=' ' read -r config_id lock_id extra <&7 ||
   ! [[ "$config_id" =~ ^[0-9]+:[0-9]+$ && "$lock_id" =~ ^[0-9]+:[0-9]+$ ]] ||
   [ -n "$extra" ] || IFS= read -r extra <&7 || [ -n "$extra" ] ||
   [ "$(stat -Lc '%d:%i' -- "$config" 2>/dev/null)" != "$config_id" ] ||
   ! transcripts_in_store ||
   ! stable_file "$lock" || ! exec 8<"$lock" ||
   [ "$(stat -Lc '%d:%i' -- /dev/fd/8 2>/dev/null)" != "$lock_id" ] || ! flock -s 8 ||
   ! stable_file "$pin" || [ ! "$pin" -ef /dev/fd/7 ] ||
   ! stable_file "$lock" || [ ! "$lock" -ef /dev/fd/8 ] ||
   [ "$(stat -Lc '%d:%i' -- "$config" 2>/dev/null)" != "$config_id" ] ||
   ! transcripts_in_store; then
  echo 'Claude transcript writer refused: cannot hold the shared store lock' >&2
  exit 75
fi
exec 7<&-
# waitpid retains the distinction between a signaled child and an explicit exit
# of 128 plus that signal. The supervisor inherits the shared lock and SDK group.
exec perl -e '
use Errno qw(EINTR);
use POSIX qw(:sys_wait_h SIGINT SIGTERM SIG_UNBLOCK);

my ($child, $pending);
sub forward {
    my ($signal) = @_;
    $pending = $signal;
    kill $signal, $child if $child;
}
$SIG{INT} = sub { forward(SIGINT) };
$SIG{TERM} = sub { forward(SIGTERM) };
$child = fork();
defined $child or exit 75;
if (!$child) {
    $SIG{INT} = $SIG{TERM} = "DEFAULT";
    exec { $ARGV[0] } @ARGV or exit 126;
}
kill $pending, $child if defined $pending;
while (1) {
    my $reaped = waitpid($child, 0);
    if ($reaped == $child) {
        my $status = $?;
        exit WEXITSTATUS($status) if WIFEXITED($status);
        if (WIFSIGNALED($status)) {
            my $signal = WTERMSIG($status);
            POSIX::sigaction($signal, POSIX::SigAction->new("DEFAULT"));
            POSIX::sigprocmask(SIG_UNBLOCK, POSIX::SigSet->new($signal));
            kill $signal, $$;
            exit 128 + $signal;
        }
        exit 75;
    }
    next if $reaped == -1 && $! == EINTR;
    exit 75;
}
' -- "$@"

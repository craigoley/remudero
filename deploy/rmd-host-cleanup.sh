#!/usr/bin/env bash
# rmd-host-cleanup — the Azure host's ROOT-DISK janitor (W1-T4770).
#
# WHY IT EXISTS. `deploy/host-update.sh --reclaim-only` prunes Docker on /mnt/rmd and freed 0 B on /
# for weeks while logging success; root reached 99% and ENOSPC'd a `docker exec`. This script sweeps
# what actually fills /: temp scratch roots, finished agent worktrees under ~/*/.claude/worktrees
# and explicitly configured roots, big idle scratch files, and agent transcripts (ARCHIVED to
# /mnt/rmd, never deleted).

# !! PROVENANCE — READ BEFORE `install-host-units.sh --install` !!
# This file was written from the task record's account of the host's script (W1-T4770 rationale),
# NOT copied byte-for-byte from the host: the host copy was not reachable when this was authored.
# The five safety rules below are implemented as stated there. Every default marked [UNVERIFIED]
# is an assumption that an operator must reconcile with `ssh remudero cat ~/rmd-host-cleanup.sh`
# (diff it against this file) before installing, or the installer will replace the operator's
# chosen values. The installer saves the file it replaces as <path>.pre-t4770 for that reason.

# THE SAFETY RULES (each is pinned by test/host-root-disk-janitor.test.ts)
#   1. idle      — nothing under a path written within IDLE_MINUTES is touched (is_idle); an
#                  incomplete filesystem walk is UNKNOWN and keeps the path
#   2. not open  — no process holds the path (is_open, refreshed before workspace removal)
#   3. worktrees — locked, recent, open, dirty, or unreadable trees are always kept. Linked trees
#                  are removed through Git; standalone scratch clones only at their exact approved
#                  child path. Unpublished or unverifiable work stays IN PLACE, even when an
#                  archive could be made. Fresh remote refs, not task trailers, prove publication.
#                  Unknown ignored data is kept; only node_modules and coverage are disposable.
#                  Dirty/ignored-only holds may lose regenerable caches after all safety checks;
#                  a held linked or agent worktree (dirty, unpublished, locked) loses its
#                  node_modules/coverage once idle too (2026-11-07). Unpublished, lending and
#                  unreadable scratch units and clones keep their caches.
#                  Git metadata itself is excluded from recency checks because Git refreshes it.
#                  tsx's transpile cache (`tsx-*` directly under a tmp root) is a protected UNIT —
#                  the directory itself is never removed — but its stale FILES are (prune_tsx_cache).
#   4. archive   — transcripts are moved, never deleted; refused when the archive root shares a
#                  filesystem with /; only the archive itself ages out, after ARCHIVE_DAYS; archived
#                  and preserved copies of unpublished work after RETAIN_DAYS (ruling 2026-10-23)
#   5. DRY_RUN=1 (or RMD_CLEANUP_DRY_RUN=1) writes nothing anywhere; a pass that leaves ANY watched filesystem past its mark exits
#      non-zero, naming each one (W1-T5548, pinned by
#      test/the-host-janitor-alarms-on-every-watched-filesystem.test.ts; `/` used to be the only alarm)

# The 2026-10-23 phases (deploy/mac/JANITOR.md) log `reclaim-total <phase> <root>`; the root pass runs retention only.

# Every decision is logged: `KEEP <path>: <reason>` / `REMOVE <path>` / `ARCHIVE <path>` /
# `PRUNE <path>: <bytes> bytes, ...` / `REFUSE <what>: <reason>`, then a summary `rmd-host-cleanup: / 57% -> 57% (-4 MB reclaimed this
# pass)` that scripts/fleet-heartbeat.sh-style readers parse. Then one line per watched DEVICE —
# `rmd-host-cleanup: fs <mount> (<device>) <pct>% used, <free> free, mark <pct>%[/<free>]`, or
# `rmd-host-cleanup: fs <path> unknown (df unreadable), mark ...` — and a `rmd-host-cleanup: FAIL
# <mount> is at ...` line for each device past its mark. Neither carries the summary's `->`.

# CRON. The schedule and log path live in ONE place: deploy/install-host-units.sh
# (CLEANUP_CRON_SCHEDULE / RMD_CLEANUP_LOG). Nothing here schedules itself.

# RETENTION is six hours at every disk pressure tier (W1-T8863), as on the Mac. Scratch-unit
# idleness and the tsx cache follow that window unless pinned longer. Pins under six hours are
# logged as CLAMP and raised to six hours; watched filesystem alarms still use their own marks.

# OVERRIDES. Thresholds: IDLE_MINUTES (pins the idle window; empty = six hours)
# HIGH_WATER ARCHIVE_DAYS DRY_RUN. Roots and probes, so a test
# drives a fixture tree instead of the real /tmp and /mnt/rmd, on Linux or macOS:
#   RMD_CLEANUP_HOME            the home whose ~/*/.claude/{worktrees,projects} are swept
#   RMD_CLEANUP_WORKTREE_ROOTS  colon-separated roots whose immediate Git worktrees are swept
#   RMD_CLEANUP_LIVE_CHECKOUTS  live checkouts kept while judging only untracked immediate clones
#   RMD_CLEANUP_PROTECTED_WORKTREE_ROOTS  exact checkout paths excluded from those scans
#                               (plus each ${RMD_SCRATCH_ROOT:-/mnt/scratch}/rmd/*/remudero|serve-repo, W1-T9617)
#   RMD_CLEANUP_WORKTREE_ARCHIVE_ROOT  durable location for unpublished clean HEAD bundles
#   RMD_CLEANUP_COVERAGE_PATHS   colon-separated exact regenerable coverage cache paths
#   RMD_CLEANUP_TMP_ROOTS       colon-separated scratch roots
#   RMD_CLEANUP_TMP_GLOBS       space-separated basename globs swept directly under those roots
#   RMD_CLEANUP_BIG_MB          size (MB) at which an idle file under a scratch root is swept
#   RMD_CLEANUP_TSX_MAX_AGE_HOURS  pins the age (h; under 6 is clamped to 6) past which a file
#                               inside a `tsx-*` cache directly under a tmp root is pruned
#                               (default: the idle window)
#   RMD_CLEANUP_ARCHIVE_ROOT    where transcripts go (default <state disk>/host/archive)
#   RMD_CLEANUP_STATE_DISK, RMD_SCRATCH_ROOT  the data disks (/mnt/rmd, /mnt/scratch); setting the first selects the host layout
#   RMD_CLEANUP_{RETAIN_DAYS,RETAIN_ROOTS,PRESERVE_ROOTS,PRESERVE_ROOT,MAX_UNTRACKED_MB,PUBLISHED_REMOTES,DUMP_ROOTS,
#     DUMP_RESUMABLE_ROOTS,DUMP_MIN_MB,DUMP_RETAIN_DAYS}  the 2026-10-23 phases; their defaults are set below
#                               (held hand worktrees save to <state disk>/host/preserved-worktrees unless
#                               PRESERVE_ROOT is set, W1-T14400)
#   RMD_CLEANUP_ROOT_FS         the filesystem being protected (default /)
#   RMD_CLEANUP_DF              command taking a path and printing `df -Pk`-shaped output for the
#                               filesystem holding it (default `df -Pk`)
#   RMD_CLEANUP_WATCH_FS        space-separated `<path>:<pct>[/<min free>]` marks, one per watched
#                               filesystem (<min free> is KB, or N with a K/M/G/T suffix). Default:
#                               `/mnt/rmd:85 /mnt/scratch:90/40G` when RMD_CLEANUP_ROOT_FS is `/`,
#                               otherwise none. RMD_CLEANUP_ROOT_FS:HIGH_WATER is added whenever the
#                               list omits the root. A path that does not exist is skipped; paths
#                               on one device (`df` column 1) are judged once, at the strictest of
#                               each part of their marks. An unreadable df reads `unknown`, which is
#                               neither full nor empty and does not fail the pass.
#   RMD_CLEANUP_FSID            command taking a path and printing its filesystem id
#   RMD_CLEANUP_LSOF            the lsof command (must accept -Fn and print n<path> lines)
#   RMD_CLEANUP_CONTAINER_MAP   host_prefix:container_prefix — a held container-side name also counts
#   RMD_CLEANUP_NO_FETCH       legacy no-op: publication never fetches objects
#   RMD_STATE_DIR               host state root containing daemon-install (default ~/rmd-state2).
#                               Configure GitHub credentials with resolver references for the cron account.
#   RMD_CLEANUP_CODEX_SESSION_DAYS  Codex rollout logs idle this many days (mtime and ctime) and not
#                               open are deleted from ~/.codex/sessions and archived_sessions (default
#                               7, 0 = off; the Mac's preserve-retire uses the same 7)
#   RMD_CLEANUP_CLAUDE_FLEET_STORE  the fleet's shared Claude store (default ~/.claude/fleet-auth/claude)
#   RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS  files under that store's projects/ idle this many days
#                               (mtime and ctime) and not open are deleted (default 7, 0 = off; W1-T16297).
#                               The same window removes leftover .claude.json.tmp.* files directly
#                               under either fleet store root (W1-T16391, W1-T19914).
#   RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT  W1-T15017: when set, the fleet's Claude transcripts are ARCHIVED
#                               there instead of deleted (unset = the deletion above). Refused, with nothing moved,
#                               when its disk is the state disk, the scratch disk, or a store's own disk. Each
#                               store gets <root>/<active|older>/{MANIFEST,store-id,resume-gap,resume-history,files/}.
#                               The idle window per store is twice the largest resume gap learned from
#                               modification times, never under 14 days. Only an ENROLLED store (the writer lock of
#                               W1-T15446) is touched, under that lock's exclusive claim through removal, and only
#                               while every cgroup named by RMD_CLEANUP_CLAUDE_WRITER_CGROUPS is empty.
#   RMD_CLEANUP_CLAUDE_FLEET_OLDER_STORE  the earlier store, judged independently of the active one
#                               (default ~/.claude-fleet); RMD_CLEANUP_CLAUDE_WRITER_CGROUPS  colon-separated
#                               cgroup directories whose cgroup.procs (and descendants') must all be empty
#   RMD_CLEANUP_AGENT_SCRATCH   colon-separated roots whose immediate non-Git entries are reaped once
#                               idle, unless they hold state, keys or coordination files (default
#                               ~/rmd-work; empty = off)
#   RMD_CLEANUP_WATCH_ROOTS     roots scanned for WATCH: lines (files >= WATCH_MB, never removed)
#   RMD_CLEANUP_ONLY_TMP=1      run the guarded temporary-root and scratch sweeps
#   RMD_CLEANUP_DERIVED_WORKTREES_ACT  0, empty or unset (default) only REPORTS what it would reclaim in the derived
#                               worktrees: linked trees on RMD_CLEANUP_ROOT_FS, listed by a checkout the pass knows,
#                               that no configured root or home-clone sweep judges. 1 acts on them (W1-T13396)
#   RMD_CLEANUP_SCRATCH_ROOTS   colon-separated roots whose immediate scratch units are swept;
#                               setting it is the explicit opt-in for a non-root pass
#   RMD_CLEANUP_SCRATCH_PARENTS colon-separated parents kept while judging each child separately
#   RMD_CLEANUP_ROOT_SCRATCH_ROOTS / RMD_CLEANUP_ROOT_SCRATCH_PARENTS  the defaults of the two
#                               above for a ROOT pass (/mnt/scratch, /mnt/scratch/o). A non-root
#                               pass defaults to NO scratch roots: judging a scratch unit idle
#                               needs root's lsof view of every user's open files.
#   RMD_CLEANUP_STATE_PARENTS   colon-separated STATE-DISK parents (W1-T5707): scratch parents whose
#                               top level also holds live state. Default /mnt/rmd on a root `/`
#                               pass, otherwise none. A child on STATE_DENY, a symlink, a mount
#                               point, or one holding a configured janitor path is kept and logged;
#                               any other child goes through the scratch-unit guards and archive.
#                               A parent sharing a filesystem with RMD_CLEANUP_ROOT_FS (the disk is
#                               not mounted) is not swept at all.
#   RMD_CLEANUP_UID             the identity the pass decides as (default `id -u`)
#   RMD_CLEANUP_SCRATCH_IDLE_MINUTES  pins scratch-unit payload inactivity (default: the idle
#                               window; under 360 is clamped to 360)
#   RMD_CLEANUP_NESTED_COVERAGE_ROOTS  colon-separated roots walked (depth <= 6, same device, no
#                               symlinks) for `rmd-c-<12 hex>` coverage scratch at ANY depth
#                               (W1-T5708). Default: the tmp roots, scratch roots and parents, plus
#                               /mnt/rmd on a `/` pass. Reaped when idle and no lock holds it.
#   RMD_CLEANUP_COVERAGE_LOCK_DIR  where `rmd-c-<hash>.lock` lives (default /tmp)
#   RMD_CLEANUP_DOCKER          command for the running-container mount snapshot
#   RMD_CLEANUP_LOG_ROTATE_PATHS / RMD_CLEANUP_LOG_MAX_MB / RMD_CLEANUP_LOG_KEEP  the janitor's own logs, each
#                               rotated to a dated .gz sibling over LOG_MAX_MB (default 64), newest LOG_KEEP (4) kept (W1-T14401)
#   RMD_CLEANUP_LOCK_FILE       shared whole-pass flock file (default: beside this script, which
#                               both the root and the user cron run, so one path serves both)
#   RMD_CLEANUP_FLOCK           flock command (tests may simulate an unavailable lock)
#   RMD_CLEANUP_LOCK_WAIT_SECONDS  how long a pass waits for that lock before it skips. Default:
#                               1800 for a full pass, 0 for RMD_CLEANUP_ONLY_TMP=1. The hourly root
#                               tmp sweep starts at :00 and runs 6-16 min; the 6-hourly full pass
#                               starts at :07 and, with no wait, lost the lock on every scheduled run
#                               from 2026-10-15 to 2026-10-25. A tmp-only pass still skips at once,
#                               so hourly sweeps never queue behind a long full pass.
set -uo pipefail
SEED_GUARD_DIR=$(cd "$(dirname -- "${BASH_SOURCE[0]:-}")" && pwd)
if [ -f "$SEED_GUARD_DIR/dependency-seed-guard.sh" ]; then
  # shellcheck source=deploy/dependency-seed-guard.sh
  source "$SEED_GUARD_DIR/dependency-seed-guard.sh"
else
  rmd_dependency_seed_risk() { echo 'dependency seed guard unavailable'; return 0; }
fi
if [ -f "$SEED_GUARD_DIR/workspace-retirement-guard.sh" ]; then
  # shellcheck source=deploy/workspace-retirement-guard.sh
  source "$SEED_GUARD_DIR/workspace-retirement-guard.sh"
else
  echo 'rmd-host-cleanup: REFUSE workspace retirement guard unavailable' >&2; exit 2
fi

FLOOR_MINUTES=360                        # 6 h: the protective floor for anything that could be live work
IDLE_MINUTES="${IDLE_MINUTES:-}"         # empty: six hours (retention_window)
HIGH_WATER="${HIGH_WATER:-85}"           # [UNVERIFIED] percent of / at which a pass fails
ARCHIVE_DAYS="${ARCHIVE_DAYS:-30}"       # [UNVERIFIED] transcript archive retention
DRY_RUN_RAW="${DRY_RUN:-0}"; DRY_RUN_ALIAS="${RMD_CLEANUP_DRY_RUN:-0}"
DRY_RUN=0
if [ "$DRY_RUN_RAW" = 1 ] || [ "$DRY_RUN_ALIAS" = 1 ]; then DRY_RUN=1; fi

CLEAN_HOME="${RMD_CLEANUP_HOME:-${HOME:-/}}"
STATE_DISK="${RMD_CLEANUP_STATE_DISK:-/mnt/rmd}"
SCRATCH_DISK="${RMD_SCRATCH_ROOT:-/mnt/scratch}"
WORKTREE_ROOTS="${RMD_CLEANUP_WORKTREE_ROOTS-/mnt/scratch/worktrees}"  # 2026-10-01 coordinator: $HOME trees are live checkouts (rmd-mint, rmd-op); never swept
LIVE_CHECKOUTS="${RMD_CLEANUP_LIVE_CHECKOUTS-$CLEAN_HOME/rmd-mint:$CLEAN_HOME/rmd-op}"
PROTECTED_WORKTREE_ROOTS="${RMD_CLEANUP_PROTECTED_WORKTREE_ROOTS-$CLEAN_HOME/rmd-serve-repo}"
# W1-T14929: home clones whose linked worktrees the janitor lists through `git worktree list` (default: the live
# checkouts). Only their LINKED worktrees are judged; each clone's own checkout is never retired.
HOME_CLONES="${RMD_CLEANUP_HOME_CLONES-$LIVE_CHECKOUTS}"
# W1-T14891: worktree roots on the state disk that a container bind mount shadows (the daemon mounts the scratch-disk
# copy over its worktrees folder), so no container reaches them. Empty off the host layout.
if [ -n "${RMD_CLEANUP_SHADOWED_WORKTREE_ROOTS+x}" ]; then SHADOWED_WORKTREE_ROOTS="$RMD_CLEANUP_SHADOWED_WORKTREE_ROOTS"
# Every instance folder on the state disk (state2, remudero-console-state, ...) may hold a worktrees folder that a
# container's deeper scratch bind hides; each is a candidate, and container_reaches_root judges each one.
elif [ "${RMD_CLEANUP_ROOT_FS:-/}" = / ] || [ -n "${RMD_CLEANUP_STATE_DISK+x}" ]; then SHADOWED_WORKTREE_ROOTS="$STATE_DISK/*/worktrees"
else SHADOWED_WORKTREE_ROOTS=""; fi
# W1-T9617: with the hot checkouts on scratch (deploy/scratch-mounts.sh), each daemon's own checkout
# and serve's code dir live at <scratch>/rmd/<key>/remudero and .../serve-repo. They are live
# checkouts, so each one present is protected exactly like rmd-serve-repo, whatever the list says.
for scratch_checkout in "${RMD_SCRATCH_ROOT:-/mnt/scratch}"/rmd/*/remudero "${RMD_SCRATCH_ROOT:-/mnt/scratch}"/rmd/*/serve-repo; do
  [ -d "$scratch_checkout" ] && [ ! -L "$scratch_checkout" ] || continue
  PROTECTED_WORKTREE_ROOTS="${PROTECTED_WORKTREE_ROOTS:+$PROTECTED_WORKTREE_ROOTS:}$scratch_checkout"
done
WORKTREE_ARCHIVE_ROOT="${RMD_CLEANUP_WORKTREE_ARCHIVE_ROOT:-$STATE_DISK/host-cleanup-worktree-archive}"
COVERAGE_PATHS="${RMD_CLEANUP_COVERAGE_PATHS-$CLEAN_HOME/.remudero-coverage}"
TMP_ROOTS="${RMD_CLEANUP_TMP_ROOTS-/tmp}"                                # [UNVERIFIED]
TMP_GLOBS="${RMD_CLEANUP_TMP_GLOBS-claude-* rmd-* remudero-* tmp.*}"     # [UNVERIFIED]
BIG_MB="${RMD_CLEANUP_BIG_MB:-200}"                                      # [UNVERIFIED]
TSX_MAX_AGE_HOURS="${RMD_CLEANUP_TSX_MAX_AGE_HOURS:-}"  # empty: the idle window
ARCHIVE_ROOT="${RMD_CLEANUP_ARCHIVE_ROOT:-$STATE_DISK/host/archive}"
ROOT_FS="${RMD_CLEANUP_ROOT_FS:-/}"
DF_CMD="${RMD_CLEANUP_DF:-df -Pk}"
if [ -n "${RMD_CLEANUP_WATCH_FS+x}" ]; then WATCH_FS="$RMD_CLEANUP_WATCH_FS"
elif [ "$ROOT_FS" = / ]; then WATCH_FS="/mnt/rmd:85 /mnt/scratch:90/40G"  # the Azure host's state + swap disks
else WATCH_FS=""; fi  # a relocated root (a fixture, another layout) does not inherit the host's mounts
FSID_CMD="${RMD_CLEANUP_FSID:-}"
# Elevate only system lsof; account views can hide root readers behind exit-zero Permission denied.
if [ -n "${RMD_CLEANUP_LSOF:-}" ]; then LSOF_CMD="$RMD_CLEANUP_LSOF"
elif [ "$(id -u)" = 0 ]; then LSOF_CMD=lsof
else LSOF_CMD="sudo -n -- /usr/bin/lsof"; fi
FIND_CMD="${RMD_CLEANUP_FIND:-find}"
CONTAINER_MAP="${RMD_CLEANUP_CONTAINER_MAP:-}"
WATCH_ROOTS="${RMD_CLEANUP_WATCH_ROOTS-$CLEAN_HOME/.codex $CLEAN_HOME/.claude}"
WATCH_MB="${RMD_CLEANUP_WATCH_MB:-500}"
ONLY_TMP="${RMD_CLEANUP_ONLY_TMP:-0}"
RUN_UID="${RMD_CLEANUP_UID:-$(id -u)}"
if [ "$RUN_UID" = 0 ]; then
  SCRATCH_ROOTS="${RMD_CLEANUP_SCRATCH_ROOTS-${RMD_CLEANUP_ROOT_SCRATCH_ROOTS-/mnt/scratch}}"
  SCRATCH_PARENTS="${RMD_CLEANUP_SCRATCH_PARENTS-${RMD_CLEANUP_ROOT_SCRATCH_PARENTS-/mnt/scratch/o}}"
else
  # A non-root lsof cannot see another user's (or a container's root) open files, so it cannot
  # prove a scratch unit is unheld. Only an explicit RMD_CLEANUP_SCRATCH_ROOTS opts a user pass in.
  SCRATCH_ROOTS="${RMD_CLEANUP_SCRATCH_ROOTS-}"
  SCRATCH_PARENTS="${RMD_CLEANUP_SCRATCH_PARENTS-}"
fi
# The state disk's top level is judged child by child; these names are never reaped (W1-T5707).
STATE_DENY="agent-claude agent-codex archive containerd docker host host-cleanup-archive \
host-cleanup-worktree-archive lost+found remudero-console-state remudero-site-state site-state state2 tmp"
if [ -n "${RMD_CLEANUP_STATE_PARENTS+x}" ]; then STATE_PARENTS="$RMD_CLEANUP_STATE_PARENTS"
elif [ "$RUN_UID" = 0 ] && [ "$ROOT_FS" = / ]; then STATE_PARENTS=/mnt/rmd
else STATE_PARENTS=""; fi  # a fixture root or a blind (non-root lsof) pass never inherits the host disk
if [ -n "${RMD_CLEANUP_NESTED_COVERAGE_ROOTS+x}" ]; then NESTED_COVERAGE_ROOTS="$RMD_CLEANUP_NESTED_COVERAGE_ROOTS"
else
  NESTED_COVERAGE_ROOTS="$TMP_ROOTS:$SCRATCH_ROOTS:$SCRATCH_PARENTS"
  [ "$ROOT_FS" = / ] && NESTED_COVERAGE_ROOTS="$NESTED_COVERAGE_ROOTS:/mnt/rmd"
fi
COVERAGE_LOCK_DIR="${RMD_CLEANUP_COVERAGE_LOCK_DIR:-/tmp}"
# W1-T14972: regenerable caches no other pass reaches. Each list may hold globs; empty off the host layout.
if [ "${RMD_CLEANUP_ROOT_FS:-/}" = / ] || [ -n "${RMD_CLEANUP_STATE_DISK+x}" ]; then
  REVIEW_TMP_ROOTS="${RMD_CLEANUP_REVIEW_TMP_ROOTS-$STATE_DISK/*/tmp:$SCRATCH_DISK/rmd/rmd-state2/tmp:$CLEAN_HOME/rmd-state2/tmp}"
  REGEN_COVERAGE_PATHS="${RMD_CLEANUP_REGEN_COVERAGE_PATHS-$STATE_DISK/host/coverage}"
  SEED_VARIANT_PARENT="${RMD_CLEANUP_SEED_VARIANT_PARENT-$CLEAN_HOME/.local/share/remudero}"
  SERVE_GENS_ROOTS="${RMD_CLEANUP_SERVE_GENS_ROOTS-$SCRATCH_DISK/rmd/rmd-state2/serve-gens*:$CLEAN_HOME/rmd-serve-gens*}"
  SLOT_COMPILE_CACHES="${RMD_CLEANUP_SLOT_COMPILE_CACHES-$SCRATCH_DISK/rmd/test-slots/node-compile-cache}"
else
  REVIEW_TMP_ROOTS="${RMD_CLEANUP_REVIEW_TMP_ROOTS-}"; REGEN_COVERAGE_PATHS="${RMD_CLEANUP_REGEN_COVERAGE_PATHS-}"
  SEED_VARIANT_PARENT="${RMD_CLEANUP_SEED_VARIANT_PARENT-}"; SERVE_GENS_ROOTS="${RMD_CLEANUP_SERVE_GENS_ROOTS-}"
  SLOT_COMPILE_CACHES="${RMD_CLEANUP_SLOT_COMPILE_CACHES-}"
fi
SCRATCH_IDLE_MINUTES="${RMD_CLEANUP_SCRATCH_IDLE_MINUTES:-}"  # empty: the idle window
DOCKER_CMD="${RMD_CLEANUP_DOCKER:-docker}"

# ── 2026-10-23 phases. Host defaults apply only on the host layout: a fixture never inherits the disks.
RETAIN_DAYS="${RMD_CLEANUP_RETAIN_DAYS:-7}"
# W1-T14400: a linked hand worktree held for unsaved work (uncommitted changes, ignored data, unpublished commits)
# is preserved, then retired, once it has been idle this many days.
HELD_WORKTREE_DAYS="${RMD_CLEANUP_HELD_WORKTREE_DAYS:-$RETAIN_DAYS}"
# W1-T14971: a scratch hold that protects history (a bare repository, a clone borrowing missing objects, a folder
# holding a dependency seed store) expires once the folder is idle this many days; it is then preserved, then retired.
HOLD_EXPIRE_DAYS="${RMD_CLEANUP_HOLD_EXPIRE_DAYS:-$RETAIN_DAYS}"
PRESERVE_ROOT="${RMD_CLEANUP_PRESERVE_ROOT:-$SCRATCH_DISK/host-cleanup-preserved}"
# Held-worktree copies go to the state disk: a deallocate wipes the scratch disk, and the hand tree they came from
# may live on a persistent one. An explicit RMD_CLEANUP_PRESERVE_ROOT moves both kinds of copy.
HELD_PRESERVE_ROOT="${RMD_CLEANUP_PRESERVE_ROOT:-$STATE_DISK/host/preserved-worktrees}"
MAX_UNTRACKED_MB="${RMD_CLEANUP_MAX_UNTRACKED_MB:-50}"
DUMP_MIN_MB="${RMD_CLEANUP_DUMP_MIN_MB:-5}"
DUMP_RETAIN_DAYS="${RMD_CLEANUP_DUMP_RETAIN_DAYS:-14}"
PUBLISHED_REMOTES="${RMD_CLEANUP_PUBLISHED_REMOTES-https://github.com/craigoley/ git@github.com:craigoley/ ssh://git@github.com/craigoley/}"
HOST_LAYOUT=0
if [ "$ROOT_FS" = / ] || [ -n "${RMD_CLEANUP_STATE_DISK+x}" ]; then HOST_LAYOUT=1; fi
if [ -n "${RMD_CLEANUP_RETAIN_ROOTS+x}" ]; then RETAIN_ROOTS="$RMD_CLEANUP_RETAIN_ROOTS"
elif [ "$HOST_LAYOUT" = 1 ]; then RETAIN_ROOTS="$WORKTREE_ARCHIVE_ROOT:$STATE_DISK/archive:$STATE_DISK/host-cleanup-archive"
else RETAIN_ROOTS=""; fi
if [ -n "${RMD_CLEANUP_PRESERVE_ROOTS+x}" ]; then PRESERVE_ROOTS="$RMD_CLEANUP_PRESERVE_ROOTS"
elif [ "$HOST_LAYOUT" = 1 ]; then
  PRESERVE_ROOTS="$WORKTREE_ROOTS:$SCRATCH_DISK:$SCRATCH_DISK/o:$SCRATCH_DISK/tmp:$SCRATCH_DISK/rmd-work-tmp:$STATE_DISK/tmp:$CLEAN_HOME/rmd-state2/tmp:$TMP_ROOTS"
else PRESERVE_ROOTS=""; fi
DUMP_ROOTS="${RMD_CLEANUP_DUMP_ROOTS-$PRESERVE_ROOTS}"
# Operator ruling 2026-10-23 (an active session's namespace with recorded holds): see ruling_retire.
if [ -n "${RMD_CLEANUP_RULING_NAMESPACES+x}" ]; then RULING_NAMESPACES="$RMD_CLEANUP_RULING_NAMESPACES"
elif [ "$HOST_LAYOUT" = 1 ]; then RULING_NAMESPACES="$SCRATCH_DISK/rmd-qa-namespace.ulkfFP"
else RULING_NAMESPACES=""; fi
if [ -n "${RMD_CLEANUP_DUMP_RESUMABLE_ROOTS+x}" ]; then DUMP_RESUMABLE_ROOTS="$RMD_CLEANUP_DUMP_RESUMABLE_ROOTS"
elif [ "$HOST_LAYOUT" = 1 ]; then DUMP_RESUMABLE_ROOTS="$STATE_DISK/agent-codex/sessions"  # Codex may resume these
else DUMP_RESUMABLE_ROOTS=""; fi
CODEX_SESSION_DAYS="${RMD_CLEANUP_CODEX_SESSION_DAYS:-7}"
CLAUDE_FLEET_STORE="${RMD_CLEANUP_CLAUDE_FLEET_STORE:-$CLEAN_HOME/.claude/fleet-auth/claude}"
CLAUDE_FLEET_TRANSCRIPT_DAYS="${RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS:-7}"
# W1-T15017: where the fleet's idle transcripts are archived to (empty = the W1-T16297 deletion), the older store
# beside the active one, and the cgroups that hold every guarded transcript writer.
CLAUDE_FLEET_ARCHIVE_ROOT="${RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT:-}"
CLAUDE_FLEET_OLDER_STORE="${RMD_CLEANUP_CLAUDE_FLEET_OLDER_STORE-$CLEAN_HOME/.claude-fleet}"
CLAUDE_WRITER_CGROUPS="${RMD_CLEANUP_CLAUDE_WRITER_CGROUPS:-}"
FLEET_ARCHIVE_FLOOR_MINUTES=$(( 14 * 1440 ))
AGENT_SCRATCH="${RMD_CLEANUP_AGENT_SCRATCH-$CLEAN_HOME/rmd-work}"
# Not /tmp: a root-created 0644 lock there could not be opened for write by the user cron, and
# with fs.protected_regular=2 root cannot O_CREAT-open a user's file in a sticky directory either.
if ! SCRIPT_DIR="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]:-}")" && pwd -P)"; then
  echo "rmd-host-cleanup: FATAL cannot resolve the script directory for the lock" >&2; exit 2
fi
LOCK_FILE="${RMD_CLEANUP_LOCK_FILE:-$SCRIPT_DIR/rmd-host-cleanup.lock}"
FLOCK_CMD="${RMD_CLEANUP_FLOCK:-flock}"

case "$HIGH_WATER$ARCHIVE_DAYS$BIG_MB$MAX_UNTRACKED_MB$DUMP_MIN_MB$CODEX_SESSION_DAYS$CLAUDE_FLEET_TRANSCRIPT_DAYS" in
  ""|*[!0-9]*) echo "rmd-host-cleanup: FATAL thresholds must be non-negative integers" >&2; exit 2 ;;
esac
case "$DRY_RUN_RAW:$DRY_RUN_ALIAS" in
  [01]:[01]) ;;
  *) echo "rmd-host-cleanup: FATAL DRY_RUN and RMD_CLEANUP_DRY_RUN must each be 0 or 1" >&2; exit 2 ;;
esac
for retain in "$RETAIN_DAYS" "$DUMP_RETAIN_DAYS" "$HELD_WORKTREE_DAYS"; do
  case "$retain" in
    ""|*[!0-9]*|0|0*) echo "rmd-host-cleanup: FATAL retention days must be positive integers" >&2; exit 2 ;;
  esac
done
# A pinned window must be a number (a typo is refused, not guessed at); how SMALL it is is not
# refused here, it is clamped to the floor below.
case "$IDLE_MINUTES$SCRATCH_IDLE_MINUTES" in
  *[!0-9]*) echo "rmd-host-cleanup: FATAL thresholds must be non-negative integers" >&2; exit 2 ;;
esac
case "$TSX_MAX_AGE_HOURS" in
  "") ;;
  *[!0-9]*|0|0*) echo "rmd-host-cleanup: FATAL RMD_CLEANUP_TSX_MAX_AGE_HOURS must be a positive integer" >&2; exit 2 ;;
esac
case "$ONLY_TMP" in
  0|1) ;;
  *) echo "rmd-host-cleanup: FATAL RMD_CLEANUP_ONLY_TMP must be 0 or 1" >&2; exit 2 ;;
esac
DERIVED_ACT="${RMD_CLEANUP_DERIVED_WORKTREES_ACT:-0}"
case "$DERIVED_ACT" in
  0|1) ;;
  *) echo "rmd-host-cleanup: FATAL RMD_CLEANUP_DERIVED_WORKTREES_ACT must be 0 or 1" >&2; exit 2 ;;
esac
# DERIVED_TREE: sweep_worktree is judging a derived tree. DERIVED_REPORT: that judgement is report-only.
DERIVED_TREE=0; DERIVED_REPORT=0
LOCK_WAIT_SECONDS="${RMD_CLEANUP_LOCK_WAIT_SECONDS:-}"
if [ -z "$LOCK_WAIT_SECONDS" ]; then
  if [ "$ONLY_TMP" = 1 ]; then LOCK_WAIT_SECONDS=0; else LOCK_WAIT_SECONDS=1800; fi
fi
case "$LOCK_WAIT_SECONDS" in
  *[!0-9]*|????????*) echo "rmd-host-cleanup: FATAL RMD_CLEANUP_LOCK_WAIT_SECONDS must be a non-negative integer of at most 7 digits" >&2; exit 2 ;;
esac
LOCK_WAIT_SECONDS=$(( 10#$LOCK_WAIT_SECONDS ))

# The watch list, parsed once and refused whole before the lock: a typo must not silently unwatch a
# disk. W_* are parallel arrays (bash 3.2 on macOS has no associative arrays).
W_PATH=(); W_PCT=(); W_FREE_KB=(); W_FREE_TXT=(); root_watched=0
for entry in $WATCH_FS; do
  w_path="${entry%:*}"; w_mark="${entry##*:}"; w_pct="${w_mark%%/*}"; w_free=""
  case "$w_mark" in */*) w_free="${w_mark#*/}" ;; esac
  case "$entry" in *:*) ;; *) w_path="" ;; esac
  case "$w_pct" in ""|*[!0-9]*|????*) w_path="" ;; esac
  case "$w_free" in "") ;; *[!0-9KMGT]*|[KMGT]*|*[KMGT]?*) w_path="" ;; esac
  w_kb="${w_free%[KMGT]}"
  case "$w_kb" in ????????????????*) w_path="" ;; esac
  if [ -z "$w_path" ] || [ "${w_pct:-0}" -gt 100 ] 2>/dev/null; then
    echo "rmd-host-cleanup: FATAL RMD_CLEANUP_WATCH_FS entry '$entry' is not <path>:<pct>[/<min free>]" >&2; exit 2
  fi
  w_kb=$(( 10#${w_kb:-0} )); w_pct=$(( 10#$w_pct ))
  case "$w_free" in
    *M) w_kb=$(( w_kb * 1024 )) ;; *G) w_kb=$(( w_kb * 1048576 )) ;; *T) w_kb=$(( w_kb * 1073741824 )) ;;
  esac
  [ "$w_path" = "$ROOT_FS" ] && root_watched=1
  W_PATH+=("$w_path"); W_PCT+=("$w_pct"); W_FREE_KB+=("$w_kb"); W_FREE_TXT+=("$w_free")
done
if [ "$root_watched" = 0 ]; then
  # ${a[@]+...}: bash before 4.4 calls an empty array unbound under `set -u`
  W_PATH=("$ROOT_FS" ${W_PATH[@]+"${W_PATH[@]}"}); W_PCT=("$HIGH_WATER" ${W_PCT[@]+"${W_PCT[@]}"})
  W_FREE_KB=(0 ${W_FREE_KB[@]+"${W_FREE_KB[@]}"}); W_FREE_TXT=("" ${W_FREE_TXT[@]+"${W_FREE_TXT[@]}"})
fi

# The durable audit log (W1-T8861): every REMOVE / ARCHIVE / PRUNE decision is appended here whatever
# stdout is redirected to, so a pass run outside the cron's redirect still leaves a trace. One line:
# ISO time, uid, DRY_RUN, pid, then the decision as logged (action, path, reason).
AUDIT_LOG="${RMD_CLEANUP_AUDIT_LOG:-$CLEAN_HOME/.local/state/remudero/janitor-audit.log}"
DECISION_LOG="${RMD_CLEANUP_DECISION_LOG:-$CLEAN_HOME/.local/state/remudero/janitor-decisions.tsv}"
GROWTH_FILE="${RMD_CLEANUP_GROWTH_FILE:-$CLEAN_HOME/.local/state/remudero/janitor-disk-usage-$RUN_UID.tsv}"
GROWTH_HORIZON_HOURS=72
GROWTH_WINDOW_HOURS=48   # W1-T15869: the span of samples the growth fit reads
# A dry run writes nothing anywhere: no receipt, no audit line, no lock file (operator 2026-10-23).
if [ "$DRY_RUN" = 1 ]; then DECISION_LOG=/dev/null
else mkdir -p "$(dirname "$DECISION_LOG")" && : >> "$DECISION_LOG" || exit 2; fi
audit_writable() {
  mkdir -p -- "$(dirname -- "$AUDIT_LOG")" 2>/dev/null && : >> "$AUDIT_LOG" 2>/dev/null
}
audit_append() {
  [ "$DRY_RUN" != 1 ] || return 0
  printf '%s uid=%s dry_run=%s pid=%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$RUN_UID" "$DRY_RUN" "$$" "$*" \
    >> "$AUDIT_LOG" 2>/dev/null
}
SUMMARY_KEYS=(); SUMMARY_FREED=(); SUMMARY_KEPT=(); SUMMARY_REFUSED=(); SUMMARY_UNKNOWN=(); SUMMARY_FREED_UNKNOWN=()
SUMMARY_COUNT=0
# One record per element, path last because it may hold tabs or newlines. Readers walk each array
# once: Bash indexed arrays are linked lists, so a lookup by index can walk past earlier records.
SUMMARY_PATHS=()    # class index, path
RECLAIM_RECORDS=()  # class index, kind, bytes, path
summary_index() {
  local class="$1"
  case "$class" in
    dumps-*) class=dumps ;;
    coverage-cache|seed-variant|serve-folder) class=regenerable-cache ;;
  esac
  for (( SUMMARY_INDEX=0; SUMMARY_INDEX<SUMMARY_COUNT; SUMMARY_INDEX++ )); do
    [ "${SUMMARY_KEYS[$SUMMARY_INDEX]}" != "$class" ] || return 0
  done
  SUMMARY_KEYS[SUMMARY_INDEX]="$class"
  SUMMARY_FREED[SUMMARY_INDEX]=0
  SUMMARY_KEPT[SUMMARY_INDEX]=0
  SUMMARY_REFUSED[SUMMARY_INDEX]=0
  SUMMARY_UNKNOWN[SUMMARY_INDEX]=0
  SUMMARY_FREED_UNKNOWN[SUMMARY_INDEX]=0
  SUMMARY_COUNT=$(( SUMMARY_COUNT + 1 ))
}
summary_keep_path() {
  summary_index "$1"
  SUMMARY_PATHS+=("$SUMMARY_INDEX"$'\t'"$2")
}
summary_decision() {
  case "$1" in
    "KEEP "*)
      [ "${summary_skip_keep:-0}" = 0 ] || return 0
      if [ -n "${summary_path:-}" ] && [[
        "$1" == "KEEP $summary_path:"* || "$1" == "KEEP $summary_path/"* ||
        "$1" == "KEEP rm "*" $summary_path: audit log unwritable ("*
      ]]; then
        summary_keep_path "${summary_class:-pass}" "$summary_path"
      else
        summary_index "${summary_class:-pass}"
        SUMMARY_UNKNOWN[SUMMARY_INDEX]=$(( SUMMARY_UNKNOWN[SUMMARY_INDEX] + 1 ))
      fi
      ;;
    "REFUSE "*)
      summary_index "${summary_class:-pass}"
      SUMMARY_REFUSED[SUMMARY_INDEX]=$(( SUMMARY_REFUSED[SUMMARY_INDEX] + 1 ))
      ;;
  esac
}
log() {
  # A report-only decision never reads as one that was carried out.
  if [ "$DERIVED_REPORT" = 1 ]; then
    case "$*" in "REMOVE "*|"PRUNE "*) set -- "DRYRUN would: $*" ;; esac
  fi
  rmd_decision_record "$DECISION_LOG" "$*" || { echo 'REFUSE decision log unwritable' >&2; exit 2; }
  printf '%s\n' "$*"
  summary_decision "$*"
  case "$*" in
    "REMOVE "*|"ARCHIVE "*|"ARCHIVE-WORKTREE "*|"PRUNE "*|"PRESERVE "*) audit_append "$*" || true ;;
  esac
}

# retention_window <points below the mark> — six hours regardless of disk pressure (W1-T8863).
retention_window() {
  echo "$FLOOR_MINUTES"
}
fmt_minutes() { if [ $(( $1 % 60 )) = 0 ]; then printf '%s h' "$(( $1 / 60 ))"; else printf '%s min' "$1"; fi; }

TALLY_RECORDS=()    # dry-run flag, report-only flag, bytes, kind, escaped key and path
du_bytes() { du -sk -- "$1" 2>/dev/null | awk 'NR == 1 && $1 ~ /^[0-9]+$/ { printf "%.0f", $1 * 1024 }'; }
summary_reclaim() {
  local class="$1" bytes="$2" path="$3" kind="$4"
  summary_index "$class"
  if [ -z "$path" ]; then
    SUMMARY_FREED[SUMMARY_INDEX]=$(( SUMMARY_FREED[SUMMARY_INDEX] + bytes ))
    return
  fi
  RECLAIM_RECORDS+=("$SUMMARY_INDEX"$'\t'"$kind"$'\t'"$bytes"$'\t'"$path")
}
tally() {
  local key="$1" bytes="${2:-0}" path="${3:-${summary_path:-}}" kind="${4:-whole}" record field
  case "$bytes" in ""|*[!0-9]*) bytes=0 ;; esac
  [ "$DERIVED_REPORT" = 1 ] || summary_reclaim "${key%% *}" "$bytes" "$path" "$kind"
  record="$DRY_RUN $DERIVED_REPORT $bytes $kind"
  for field in "$key" "$path"; do
    field="${field//%/%25}"; field="${field//$'\t'/%09}"; field="${field//$'\n'/%0A}"
    record="$record"$'\t'"$field"
  done
  TALLY_RECORDS+=("$record")
}
# Keep phase and report-only accounting separate. A dry run can encounter a removed unit again,
# including its children: index whole removals first, then count each surviving unit once.
# Walking path components avoids rescanning earlier records, and supports Bash 3.2 without files.
tally_groups() {
  printf '%s\n' "${TALLY_RECORDS[@]}" | LC_ALL=C awk -F '\t' '{
    split($1, meta, " ")
    dry[NR] = meta[1]; report[NR] = meta[2]; bytes[NR] = meta[3]; kind[NR] = meta[4]
    key[NR] = $2; path[NR] = $3
    gsub(/\/+/, "/", path[NR])  # A configured root ending in / produces // when globbed.
    if (path[NR] != "/") sub(/\/$/, "", path[NR])
    phase = $2; sub(/ .*/, "", phase)
    domain[NR] = report[NR] SUBSEP phase SUBSEP
    if (dry[NR] == 1 && path[NR] != "" && kind[NR] == "whole") whole[domain[NR] path[NR]] = 1
  }
  END {
    for (i = 1; i <= NR; i++) {
      if (dry[i] == 1 && path[i] != "") {
        duplicate = 0; cursor = path[i]
        while (1) {
          if ((domain[i] cursor) in whole && (cursor != path[i] || kind[i] != "whole")) { duplicate = 1; break }
          if (cursor == "/" || !sub(/\/[^/]*$/, "", cursor)) break
          if (cursor == "") cursor = "/"
        }
        unit = domain[i] kind[i] SUBSEP path[i]
        if (duplicate || unit in seen) continue
        seen[unit] = 1
      }
      group = report[i] " " key[i]
      if (!(group in count)) order[++n] = group
      count[group]++; total[group] += bytes[i]
    }
    for (i = 1; i <= n; i++) printf "%.0f %d %s\n", total[order[i]], count[order[i]], order[i]
  }'
}
print_tallies() {
  local verb="reclaimed" bytes count would key said
  [ "$DRY_RUN" = 1 ] && verb="would reclaim"
  [ "${#TALLY_RECORDS[@]}" -gt 0 ] || { log "rmd-host-cleanup: reclaim-total: nothing to reclaim in any root this pass"; return; }
  while IFS= read -r key; do   # split by hand: read would trim a key's trailing space
    bytes="${key%% *}"; key="${key#* }"; count="${key%% *}"; key="${key#* }"
    would="${key%% *}"; key="${key#* }"; said="$verb"
    [ "$would" = 0 ] || said="would reclaim"
    key="${key//%0A/$'\n'}"; key="${key//%09/$'\t'}"; key="${key//%25/%}"
    log "rmd-host-cleanup: reclaim-total $key: $said $(( bytes / 1048576 )) MB ($bytes bytes) in $count entries"
  done < <(tally_groups)
}

# Terminate the path key with / so each subtree is contiguous, even beside e.g. dir-old.
# Escape the field separator and its escape character. The last field retains the original path.
# Each row carries what print_class_summary needs, so the sorted walk looks up no earlier record.
summary_sort_row() {
  local path="${1%/}"
  path="${path//%/%25}"
  path="${path//$'\t'/%09}"
  printf '%s/\t%s\t%012d\t%s\t%s\t%s\0' "$path" "$2" "$3" "$4" "$5" "$1"
}
summary_rows() {
  local record class order bytes seq=0
  for record in ${RECLAIM_RECORDS[@]+"${RECLAIM_RECORDS[@]}"}; do
    class="${record%%$'\t'*}"; record="${record#*$'\t'}"
    order=partial
    [ "${record%%$'\t'*}" != whole ] || order=entire
    record="${record#*$'\t'}"; bytes="${record%%$'\t'*}"
    summary_sort_row "${record#*$'\t'}" "$order" "$seq" "$class" "$bytes"
    seq=$(( seq + 1 ))
  done
  for record in ${SUMMARY_PATHS[@]+"${SUMMARY_PATHS[@]}"}; do
    summary_sort_row "${record#*$'\t'}" retained "$seq" "${record%%$'\t'*}" ""
    seq=$(( seq + 1 ))
  done
}
# Dry runs can see a path again after projecting its removal. Visit parents before descendants
# and whole removals before partial ones. One sort replaces scans of all earlier decisions.
print_class_summary() {
  local i row key kind path bytes kept freed mode=live deadline=$(( SECONDS + 5 ))
  local whole="" partial="" partial_bytes=0 class deduction
  local -a kept_roots=() kept_remaining=()
  [ "$DRY_RUN" != 1 ] || mode=dry-run
  while IFS= read -r -d '' row; do
    key="${row%%$'\t'*}"; row="${row#*$'\t'}"
    kind="${row%%$'\t'*}"; row="${row#*$'\t'}"
    row="${row#*$'\t'}"   # the sequence number only orders ties
    i="${row%%$'\t'*}"; row="${row#*$'\t'}"
    bytes="${row%%$'\t'*}"; path="${row#*$'\t'}"
    if [ "$kind" = retained ]; then
      [ -z "$whole" ] || [[ "$key" != "$whole"* ]] || continue
      if [ -n "${kept_roots[$i]:-}" ] && [[ "$key" == "${kept_roots[$i]}"* ]]; then continue; fi
      kept_roots[i]="$key"; kept_remaining[i]=0
      bytes=""
      if [ "$SECONDS" -lt "$deadline" ]; then
        bytes="$(timeout -k 1s 1s du -skx -- "$path" 2>/dev/null | awk 'NR == 1 && $1 ~ /^[0-9]+$/ { printf "%.0f", $1 * 1024 }')" || bytes=""
      fi
      if [ -z "$bytes" ]; then
        SUMMARY_UNKNOWN[i]=$(( SUMMARY_UNKNOWN[i] + 1 ))
      else
        [ "$DRY_RUN" != 1 ] || [ "$key" != "$partial" ] || bytes=$(( bytes - partial_bytes ))
        kept_remaining[i]=$(( bytes > 0 ? bytes : 0 ))
        SUMMARY_KEPT[i]=$(( SUMMARY_KEPT[i] + kept_remaining[i] ))
      fi
      continue
    fi

    if [ "$DRY_RUN" = 1 ]; then
      [ -z "$whole" ] || [[ "$key" != "$whole"* ]] || continue
      [ "$kind" != partial ] || [ "$key" != "$partial" ] || continue
    fi
    if [ "$kind" = entire ] && { [ -z "$whole" ] || [[ "$key" != "$whole"* ]]; }; then whole="$key"; fi
    if [ "$bytes" = unknown ]; then
      SUMMARY_FREED_UNKNOWN[i]=$(( SUMMARY_FREED_UNKNOWN[i] + 1 ))
      bytes=0
    fi
    SUMMARY_FREED[i]=$(( SUMMARY_FREED[i] + bytes ))
    if [ "$DRY_RUN" = 1 ]; then
      if [ "$kind" = partial ]; then partial="$key"; partial_bytes="$bytes"; fi
      for class in "${!kept_roots[@]}"; do
        if [[ "$key" == "${kept_roots[$class]}"* ]]; then
          deduction=$(( bytes < kept_remaining[class] ? bytes : kept_remaining[class] ))
          SUMMARY_KEPT[class]=$(( SUMMARY_KEPT[class] - deduction ))
          kept_remaining[class]=$(( kept_remaining[class] - deduction ))
        fi
      done
    fi
  done < <(summary_rows | LC_ALL=C sort -z)
  for (( i=0; i<SUMMARY_COUNT; i++ )); do
    kept="${SUMMARY_KEPT[$i]}"; freed="${SUMMARY_FREED[$i]}"
    [ "${SUMMARY_UNKNOWN[$i]}" = 0 ] || kept=unknown
    [ "${SUMMARY_FREED_UNKNOWN[$i]}" = 0 ] || freed=unknown
    log "SUMMARY class=${SUMMARY_KEYS[$i]} bytes_freed=$freed bytes_kept=$kept refused=${SUMMARY_REFUSED[$i]} kept_bytes_observed=${SUMMARY_KEPT[$i]} kept_size_unknown=${SUMMARY_UNKNOWN[$i]} freed_bytes_observed=${SUMMARY_FREED[$i]} freed_size_unknown=${SUMMARY_FREED_UNKNOWN[$i]} mode=$mode"
  done
}

# W1-T14401: the janitor's own logs are rotated under the pass lock. A log over LOG_MAX_MB is gzipped to a dated
# sibling, the sibling is verified, and only then is the live log rewritten in place (the cron's `>>` descriptor
# keeps appending to it). The newest LOG_KEEP siblings are kept. A rotation that fails at any step leaves the live
# log as it was, so this pass's lines still reach it. Only a log this pass's uid owns is rotated: the root tmp sweep
# shares the cron log and must not leave root-owned siblings. A dry run rotates nothing.
# INVARIANT the-current-run-is-logged: only the bytes a log held before this pass wrote to it are rotated.
# INVARIANT every-queued-pass-keeps-its-wait-line (W1-T15600): before it logs "WAIT pass", a pass records each log's
# size in <lock>.waiter.<pid> and holds a flock on that record while it lives. A rotation cuts no further than the
# smallest offset of any live waiter, then moves every live waiter's offsets back by what it cut, so a queued pass
# never applies a size read before a rotation. <lock>.registry serialises recording with rotating. A dead pass's
# record is unlocked, so it is ignored and removed.
LOG_MAX_MB="${RMD_CLEANUP_LOG_MAX_MB:-64}"
LOG_KEEP="${RMD_CLEANUP_LOG_KEEP:-4}"
LOG_ROTATE_PATHS="${RMD_CLEANUP_LOG_ROTATE_PATHS-$SCRIPT_DIR/host-cleanup.log:$AUDIT_LOG:$DECISION_LOG}"
case "$LOG_MAX_MB$LOG_KEEP" in
  ""|*[!0-9]*) echo "rmd-host-cleanup: FATAL RMD_CLEANUP_LOG_MAX_MB and RMD_CLEANUP_LOG_KEEP must be non-negative integers" >&2; exit 2 ;;
esac
log_bytes() { stat -c %s -- "$1" 2>/dev/null || stat -f %z -- "$1" 2>/dev/null; }
IFS=: read -r -a LOG_ROTATE_LIST <<< "$LOG_ROTATE_PATHS"
LOG_ROTATE_START=()
log_sizes_now() {
  local path size
  LOG_ROTATE_START=()
  for path in ${LOG_ROTATE_LIST[@]+"${LOG_ROTATE_LIST[@]}"}; do
    size=0
    [ -f "$path" ] && size=$(log_bytes "$path")
    LOG_ROTATE_START+=("${size:-0}")
  done
}
REGISTRY_FILE="$LOCK_FILE.registry"
WAITER_FILE="$LOCK_FILE.waiter.$$"
registry_lock() {   # fd 7
  ( set -C; umask 022; : > "$REGISTRY_FILE" ) 2>/dev/null
  [ ! -L "$REGISTRY_FILE" ] && { exec 7<"$REGISTRY_FILE"; } 2>/dev/null && $FLOCK_CMD -w 60 -E 73 7
}
registry_unlock() { { exec 7<&-; } 2>/dev/null; }
waiter_register() {   # under registry_lock; fd 8 stays locked while this pass waits
  local i=0 path
  log_sizes_now
  rm -f -- "$WAITER_FILE"
  ( set -C; umask 022
    for path in ${LOG_ROTATE_LIST[@]+"${LOG_ROTATE_LIST[@]}"}; do
      printf '%s %s\n' "${LOG_ROTATE_START[$i]}" "$path"; i=$(( i + 1 ))
    done > "$WAITER_FILE" ) 2>/dev/null && { exec 8<"$WAITER_FILE"; } 2>/dev/null && $FLOCK_CMD -n -E 73 8
}
waiter_offset() {   # waiter_offset <record> <log>: the offset the record holds for that log
  local offset path
  while read -r offset path; do
    [ "$path" != "$2" ] || { printf '%s' "$offset"; return 0; }
  done < "$1"
  return 1
}
waiter_resume() {   # this pass's offsets as earlier rotations left them; with no record, nothing is rotated
  local path offset
  LOG_ROTATE_START=()
  for path in ${LOG_ROTATE_LIST[@]+"${LOG_ROTATE_LIST[@]}"}; do
    offset=0
    [ -f "$WAITER_FILE" ] && offset=$(waiter_offset "$WAITER_FILE" "$path")
    LOG_ROTATE_START+=("${offset:-0}")
  done
  rm -f -- "$WAITER_FILE"; { exec 8<&-; } 2>/dev/null
}
LIVE_WAITERS=()
waiters_clamp() {   # under registry_lock: lowers this pass's offsets to the smallest of any live waiter
  local record i path offset held
  LIVE_WAITERS=()
  for record in "$LOCK_FILE".waiter.*; do
    [ -f "$record" ] && [ ! -L "$record" ] && { exec 8<"$record"; } 2>/dev/null || continue
    $FLOCK_CMD -n -E 73 8; held=$?
    exec 8<&-
    if [ "$held" = 0 ]; then rm -f -- "$record"; continue; fi
    LIVE_WAITERS+=("$record")
    i=0
    for path in ${LOG_ROTATE_LIST[@]+"${LOG_ROTATE_LIST[@]}"}; do
      if offset=$(waiter_offset "$record" "$path"); then
        # A record this pass cannot rewrite could not follow a cut, so that log is not cut at all.
        [ -w "$record" ] || offset=0
        [ "$offset" -ge "${LOG_ROTATE_START[$i]}" ] || LOG_ROTATE_START[$i]="$offset"
      fi
      i=$(( i + 1 ))
    done
  done
}
waiter_shift() {   # waiter_shift <record>: moves its offsets back by what this pass cut
  local offset path i candidate next=""
  [ -w "$1" ] || return 0
  while read -r offset path; do
    i=0
    for candidate in ${LOG_ROTATE_LIST[@]+"${LOG_ROTATE_LIST[@]}"}; do
      [ "$candidate" != "$path" ] || offset=$(( offset - ${LOG_ROTATE_CUT[$i]:-0} ))
      i=$(( i + 1 ))
    done
    next+="$offset $path"$'\n'
  done < "$1"
  printf '%s' "$next" > "$1"   # in place: the waiter's flock is on this inode
}

# The lock is created once (O_EXCL, so never through a symlink) and then opened READ-ONLY: flock
# needs no write access, so whichever identity created it, any mode the other can read works, and
# an open without O_CREAT is outside fs.protected_regular entirely.
[ "$DRY_RUN" = 1 ] || ( set -C; umask 022; : > "$LOCK_FILE" ) 2>/dev/null
waited=0
if [ "$DRY_RUN" = 1 ] && [ ! -e "$LOCK_FILE" ] && [ ! -L "$LOCK_FILE" ]; then
  log "rmd-host-cleanup: dry run without the pass lock ($LOCK_FILE is absent and a dry run creates nothing)"
else
  if [ -L "$LOCK_FILE" ] || ! exec 9<"$LOCK_FILE"; then
    log "REFUSE: cannot acquire janitor lock $LOCK_FILE"; exit 2
  fi
  $FLOCK_CMD -n -E 73 9
  lock_status=$?
  if [ "$lock_status" = 73 ] && [ "$LOCK_WAIT_SECONDS" -gt 0 ]; then
    waited=1
    # A dry run creates nothing, so it records nothing.
    if [ "$DRY_RUN" != 1 ]; then
      registry_lock && waiter_register || printf '%s\n' "WARN pass: cannot record this waiting pass beside $LOCK_FILE; it will rotate no log"
    fi
    log "WAIT pass: another janitor pass holds the lock; waiting up to ${LOCK_WAIT_SECONDS} s"
    registry_unlock
    $FLOCK_CMD -w "$LOCK_WAIT_SECONDS" -E 73 9 8<&-
    lock_status=$?
    if [ "$lock_status" = 73 ]; then
      [ "$DRY_RUN" = 1 ] || rm -f -- "$WAITER_FILE"
      log "KEEP pass: another janitor pass still holds the lock after ${LOCK_WAIT_SECONDS} s"; exit 0
    fi
  fi
  case "$lock_status" in
    0) ;;
    73) log "KEEP pass: another janitor pass holds the lock"; exit 0 ;;
    *) log "REFUSE: cannot acquire janitor lock $LOCK_FILE"; exit 2 ;;
  esac
fi

if [ "$waited" = 1 ] && [ "$DRY_RUN" != 1 ]; then waiter_resume; else log_sizes_now; fi

# Rotates the first <bytes> bytes of a log; whatever was written after that point is put back as the new live log.
rotate_log() {
  local f="$1" bytes="$2" owner stamp sib old n=0
  ROTATED_BYTES=0
  [ -f "$f" ] && [ ! -L "$f" ] || return 0
  case "$bytes" in ""|*[!0-9]*) return 0 ;; esac
  [ "$bytes" -gt $(( 10#$LOG_MAX_MB * 1048576 )) ] || return 0
  owner=$(stat -c %u -- "$f" 2>/dev/null || stat -f %u -- "$f" 2>/dev/null) || return 0
  if [ "$owner" != "$RUN_UID" ]; then
    printf '%s\n' "KEEP $f: log rotation skipped (owner uid $owner, pass uid $RUN_UID)"
    summary_keep_path log-rotation "$f"
    return 0
  fi
  if [ "$DRY_RUN" = 1 ]; then printf '%s\n' "DRYRUN would: rotate $f ($bytes bytes)"; return 0; fi
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  sib="$f.$stamp.gz"
  if head -c "$bytes" -- "$f" | gzip -c > "$sib.part" 2>/dev/null && gzip -t -- "$sib.part" 2>/dev/null \
    && tail -c "+$(( bytes + 1 ))" -- "$f" > "$f.tail.part" 2>/dev/null && mv -f -- "$sib.part" "$sib"; then
    cat -- "$f.tail.part" > "$f"
    rm -f -- "$f.tail.part"
    ROTATED_BYTES="$bytes"
    printf '%s\n' "ROTATE $f: $bytes bytes to $sib"
  else
    rm -f -- "$sib.part" "$f.tail.part" 2>/dev/null
    printf '%s\n' "WARN $f: log rotation failed; the live log is unchanged"
    return 0
  fi
  for old in $(ls -1 -- "$f".*.gz 2>/dev/null | sort -r); do
    n=$((n + 1))
    [ "$n" -le "$(( 10#$LOG_KEEP ))" ] || rm -f -- "$old"
  done
}
LOG_ROTATE_CUT=()
rotate_logs() {
  local i=0 path
  for path in ${LOG_ROTATE_LIST[@]+"${LOG_ROTATE_LIST[@]}"}; do
    ROTATED_BYTES=0
    [ -n "$path" ] && [ "$path" != /dev/null ] && rotate_log "$path" "${LOG_ROTATE_START[$i]}"
    LOG_ROTATE_CUT[$i]="$ROTATED_BYTES"
    i=$(( i + 1 ))
  done
}
if [ "$DRY_RUN" = 1 ]; then
  rotate_logs
elif registry_lock; then
  waiters_clamp
  rotate_logs
  for record in ${LIVE_WAITERS[@]+"${LIVE_WAITERS[@]}"}; do waiter_shift "$record"; done
  registry_unlock
else
  registry_unlock
  printf '%s\n' "WARN pass: cannot lock $REGISTRY_FILE; no log is rotated"
fi

# Every mutation goes through here, so DRY_RUN=1 has exactly one place to hold.
act() {
  if [ "$DRY_RUN" = 1 ]; then log "DRYRUN would: $*"; return 0; fi
  # A destructive step with no audit trail is refused, not done silently (W1-T8861).
  case "$1" in
    rm) audit_writable || { summary_path="${!#}" log "KEEP $*: audit log unwritable ($AUDIT_LOG)"; return 1; } ;;
  esac
  "$@"
}

# root_pct / root_avail_kb from one df snapshot.
df_field() { $DF_CMD "$ROOT_FS" 2>/dev/null | awk -v f="$1" 'NR==2 { gsub("%","",$5); print (f=="pct" ? $5 : $4) }'; }

# ── rule 1 ──
is_idle() {
  local recent
  [ -e "$1" ] || return 1
  if ! recent="$($FIND_CMD "$1" \( -mmin "-$IDLE_MINUTES" -o -cmin "-$IDLE_MINUTES" \) -print -quit 2>/dev/null)"; then
    return 2 # incomplete activity walk is UNKNOWN; callers must keep
  fi
  [ -z "$recent" ]
}

# Git refreshes .git/index during status/fetch; that administrative write is not user activity.
# The tree must still have no recent payload writes anywhere outside its .git metadata.
is_worktree_idle() {
  local recent
  [ -e "$1" ] || return 1
  if ! recent="$($FIND_CMD "$1" -name .git -prune -o \( -mmin "-$IDLE_MINUTES" -o -cmin "-$IDLE_MINUTES" \) -print -quit 2>/dev/null)"; then
    return 2
  fi
  [ -z "$recent" ]
}

# Cache pruning changes the root's ctime even when its mtime is restored (W1-T15018).
# Retirement counts payload activity; only the root and its administrative/generated children are omitted.
is_retirement_payload_idle() {
  local wt="$1" recent
  [ -d "$wt" ] || return 1
  if ! recent="$($FIND_CMD "$wt" -mindepth 1 \( -path "$wt/.git" -o -path "$wt/node_modules" -o -path "$wt/coverage" \) -prune \
      -o \( -mmin "-$IDLE_MINUTES" -o -cmin "-$IDLE_MINUTES" \) -print -quit 2>/dev/null)"; then
    return 2
  fi
  [ -z "$recent" ]
}

# ── rule 2 ── ONE snapshot; a held path, or anything under it, is open.
OPEN_SNAPSHOT=""
PROCESS_SNAPSHOT=""
OPEN_OK=1
OPEN_FAILURE="lsof failed"
snapshot_open() {
  local out
  OPEN_OK=1; OPEN_FAILURE="lsof failed"
  PROCESS_SNAPSHOT=$(ps -axww -o command= 2>/dev/null) || {
    OPEN_OK=0; OPEN_FAILURE="process snapshot failed"; return
  }
  if ! out="$($LSOF_CMD -Fn 2>/dev/null)"; then
    OPEN_OK=0
    return
  fi
  case "$out" in
    *"Permission denied"*)
      OPEN_OK=0; OPEN_FAILURE="lsof returned incomplete visibility (Permission denied)"; return ;;
  esac
  # Each held name once, framed by newlines for is_open: lsof lists a shared library once per process using it.
  OPEN_SNAPSHOT=$'\n'"$(printf '%s\n' "$out" | sed -n 's/^n//p' | LC_ALL=C sort -u)"$'\n'
}
is_open() {
  local p="$1" alt="" hp cp
  [ "$OPEN_OK" = 1 ] || return 0
  case "$PROCESS_SNAPSHOT" in *"$p"*) return 0 ;; esac
  if [ -n "$CONTAINER_MAP" ]; then
    hp="${CONTAINER_MAP%%:*}"; cp="${CONTAINER_MAP#*:}"
    case "$p" in "$hp"*) alt="$cp${p#"$hp"}" ;; esac
  fi
  # W1-T15892: one in-shell match over the deduplicated snapshot, not a pipe of the whole snapshot into awk per call
  # (about 80 ms a call on the host, 2026-12-03 trace): a held name is <p> itself or starts with <p>/.
  case "$OPEN_SNAPSHOT" in *$'\n'"$p"$'\n'*|*$'\n'"$p"/*) return 0 ;; esac
  [ -n "$alt" ] || return 1
  case "$OPEN_SNAPSHOT" in *$'\n'"$alt"$'\n'*|*$'\n'"$alt"/*) return 0 ;; esac
  return 1
}
# W1-T15799: split a path list on ':' and newlines in the shell, not with a printf|tr pipe per call.
split_paths() {   # split_paths <list>...: sets SPLIT_PATHS
  local IFS=$':\n' noglob=0
  case "$-" in *f*) noglob=1 ;; esac
  set -f; SPLIT_PATHS=($*); [ "$noglob" = 1 ] || set +f
}
is_protected_worktree() {
  local target="$1" protected
  split_paths "$PROTECTED_WORKTREE_ROOTS" "$LIVE_CHECKOUTS"
  for protected in ${SPLIT_PATHS[@]+"${SPLIT_PATHS[@]}"}; do
    while [ "${protected%/}" != "$protected" ]; do protected="${protected%/}"; done
    [ -n "$protected" ] && [ "$target" = "$protected" ] && return 0
  done
  return 1
}

# W1-T12454: a path under a worktree root belongs to the worktree rules, so the scratch walks leave it.
worktree_root_of() {   # prints the worktree root that is $1 or holds it
  local p="${1%/}" r
  split_paths "$WORKTREE_ROOTS"
  for r in ${SPLIT_PATHS[@]+"${SPLIT_PATHS[@]}"}; do
    r="${r%/}"; [ -n "$r" ] || continue
    case "$p" in "$r"|"$r"/*) printf '%s\n' "$r"; return 0 ;; esac
  done
  return 1
}
worktree_root_inside() {   # prints a worktree root strictly inside $1
  local p="${1%/}" r
  split_paths "$WORKTREE_ROOTS"
  for r in ${SPLIT_PATHS[@]+"${SPLIT_PATHS[@]}"}; do
    r="${r%/}"; [ -n "$r" ] || continue
    case "$r" in "$p"/*) printf '%s\n' "$r"; return 0 ;; esac
  done
  return 1
}

# One decision per path: keep-with-reason, or remove.
sweep_path() {
  local summary_class=sweep summary_path="$1"
  local p="$1" idle_status seed_reason entries bytes
  keep_container_path "$p" && return
  # Generic temp globs must not bypass Git safety for a checkout or a unit
  # containing one. Incomplete walks are not permission to remove a tree.
  if [ -d "$p" ] && [ ! -L "$p" ]; then
    bare_repository_scan "$p"; idle_status=$?
    case "$idle_status" in
      1) log "KEEP $p: bare repository; Git history retained"; return ;;
      2) log "KEEP $p: repository scan failed (unknown)"; return ;;
    esac
    entries=$(find "$p" \( -name node_modules -o -name .git \) -prune -a -name .git -print 2>/dev/null) || {
      log "KEEP $p: repository scan failed (unknown)"; return;
    }
    if [ -n "$entries" ]; then sweep_scratch_unit "$p"; return; fi
  fi
  is_idle "$p"; idle_status=$?
  case "$idle_status" in
    0) ;;
    1) log "KEEP $p: written within ${IDLE_MINUTES} min"; return ;;
    *) log "KEEP $p: activity probe failed (unknown)"; return ;;
  esac
  if seed_reason=$(rmd_dependency_seed_risk "$p"); then log "KEEP $p: $seed_reason"; return; fi
  if is_open "$p"; then log "KEEP $p: held open by a process"; return; fi
  bytes="$(du_bytes "$p")"
  log "REMOVE $p"
  act rm -rf -- "$p" && tally "sweep ${p%/*}" "$bytes"
}

bare_repository_scan() {
  local root="$1" heads entry parent
  heads=$(find "$root" \( -name .git -o -name node_modules \) -prune -o -type f -name HEAD -print 2>/dev/null) || return 2
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    parent=${entry%/HEAD}
    if [ -d "$parent/objects" ] && [ -d "$parent/refs" ]; then return 1; fi
  done <<< "$heads"
}

# ── rule 3 ──
# Every Git call against a swept repository. The root pass reads repos the operator owns, and Git
# refuses those ("detected dubious ownership") unless safe.directory names them; it is scoped to
# THIS repo's physical top (what Git compares against), never '*'. These calls only read the repo
# (status runs with GIT_OPTIONAL_LOCKS=0) or remove it, so root creates no files inside it.
rgit() {
  if [ -n "${SHADOWED_GITDIR:-}" ] && [ "${1:-}" = "${SHADOWED_GITWORKTREE:-}" ]; then
    GIT_DIR="$SHADOWED_GITDIR" GIT_WORK_TREE="$SHADOWED_GITWORKTREE" rmd_retirement_git "$@"
    return $?
  fi
  rmd_retirement_git "$@"
}
worktree_clean() {
  local status
  status="$(GIT_OPTIONAL_LOCKS=0 rgit "$1" status --porcelain 2>/dev/null)" || return 2
  [ -z "$status" ]
}
git_head_idle() {
  local repo="$1" head_file
  head_file=$(rgit "$repo" rev-parse --path-format=absolute --git-path HEAD 2>/dev/null) || return 2
  is_idle "$head_file"
}
# A Claude Code agent worktree (~/*/.claude/worktrees/*) also leaves the ignored run scratch its
# test runs write into the checkout (`tmp/`, `state/`); it dies with the agent's worktree.
worktree_ignored_safe() {
  local status unknown tree found agent=0
  case "$1" in */.claude/worktrees/*) agent=1 ;; esac
  status="$(GIT_OPTIONAL_LOCKS=0 rgit "$1" status --porcelain --ignored=matching 2>/dev/null)" || return 2
  unknown="$(printf '%s\n' "$status" | awk -v agent="$agent" '
    substr($0, 1, 2) == "!!" {
      path=substr($0, 4); sub(/\/$/, "", path)
      if (path == "node_modules" || path == "coverage") next
      if (agent == 1 && (path == "tmp" || path == "state")) next
      print path
    }
  ')" || return 2
  [ -z "$unknown" ] || return 1
  for tree in "$1/node_modules" "$1/coverage"; do
    [ -d "$tree" ] && [ ! -L "$tree" ] || continue
    found=$(find "$tree" -name .git -print -quit 2>/dev/null) || return 2
    [ -z "$found" ] || return 1
  done
}
worktree_saved() {
  rmd_workspace_published "$1" head "${2:-0}"
}
# Retirement is reserved for immediate children of configured hand roots. The separate
# ~/.claude/worktrees scan is cleanup-only and must never opt an agent worktree into preservation.
HOME_LINKED_TREE=""
configured_hand_worktree() {
  local wt="$1" root rest
  # A linked worktree of a home clone, while sweep_home_clone_worktrees judges it.
  [ -n "$HOME_LINKED_TREE" ] && [ "$wt" = "$HOME_LINKED_TREE" ] && return 0
  while IFS= read -r root; do
    [ -n "$root" ] || continue
    root="${root%/}"
    case "$wt" in
      "$root"/*)
        rest="${wt#"$root"/}"
        case "$rest" in */*) continue ;; esac
        [ -n "$rest" ] && return 0
        ;;
    esac
  done < <(printf '%s\n' "$WORKTREE_ROOTS" | tr ':' '\n')
  return 1
}
# The preserve format intentionally omits only root build caches. Never retire a worktree when a
# nested repository or bundle is present: the tarball excludes Git metadata and cache pruning can
# otherwise remove the only copy of repository history or a bundle.
retirement_payload_safe() {
  local wt="$1" found dir dirs
  if ! found="$(find "$wt" -mindepth 2 \( -name .git -o -type f -name '*.bundle' \) -print -quit 2>/dev/null)"; then
    return 1
  fi
  [ -z "$found" ] || return 1
  if ! dirs="$(find "$wt" -mindepth 1 -type d -print 2>/dev/null)"; then return 1; fi
  while IFS= read -r dir; do
    if [ -f "$dir/HEAD" ] && [ -d "$dir/objects" ] && [ -d "$dir/refs" ]; then return 1; fi
  done <<< "$dirs"
  return 0
}
# Every ref of a clone outside refs/remotes, as "<object> <refname>" lines (heads, tags, stash, ...).
local_refs() {
  local out
  out="$(rgit "$1" for-each-ref --format='%(objectname) %(refname)')" || return 1
  printf '%s\n' "$out" | awk 'NF && $2 !~ /^refs\/remotes\//'
}
# A clone's non-remote refs that no remote-tracking branch contains: one refname per line. Returns
# non-zero when the refs cannot be read at all (unknown reads as unsaved).
clone_unsaved_refs() {
  local wt="$1" refs obj name
  refs="$(local_refs "$wt")" || return 1
  while read -r obj name; do
    [ -n "$obj" ] || continue
    rmd_commit_published "$wt" "$obj" || printf '%s\n' "$name"
  done <<< "$refs"
}
# The first live linked worktree whose git dir is this clone's: its `gitdir` file names the
# worktree's .git file, and the directory holding it still exists.
clone_live_worktree() {
  local gitdir="$1" entry target
  for entry in "$gitdir"/worktrees/*/; do
    [ -d "$entry" ] || continue
    if [ ! -r "${entry}gitdir" ]; then printf '%s\n' "${entry%/} (gitdir unreadable)"; return 0; fi
    target="$(head -n 1 -- "${entry}gitdir" 2>/dev/null)"
    [ -n "$target" ] || { printf '%s\n' "${entry%/} (gitdir empty)"; return 0; }
    # Missing linked worktrees can still own unpublished detached HEAD/reflog
    # history. Do not discard their metadata by removing the lender clone.
    printf '%s\n' "$(dirname -- "$target")"; return 0
  done
  return 1
}
# A worktree kept for a work reason (uncommitted changes, unpublished HEAD, unknown ignored data, a
# lock) still loses its generated node_modules/ and coverage/ once it is idle, unheld and unmounted:
# generated output never holds the checkout's work (the Mac janitor's rule since 2026-11-02). On
# 2026-11-07, 17 such Claude worktrees on / held about 9 GB of private installs. Each tree goes only
# by exact name, never through a symlink, while Git confirms it is ignored and tracks nothing in it,
# and never one holding a nested .git or a *.bundle.
prune_held_worktree() {
  local summary_class=prune summary_path="$1"
  local wt="$1" reason="$2"
  log "KEEP $wt: $reason"
  is_worktree_idle "$wt" || return 0
  if is_open "$wt" || [ "$DOCKER_OK" != 1 ] || is_docker_mount "$wt"; then return 0; fi
  if [ "$DERIVED_TREE" = 1 ] && ! derived_tree_safe "$wt"; then log "KEEP $wt: $DERIVED_REASON"; return 0; fi
  prune_worktree_dependencies "$wt" "worktree kept for $reason"
  return 0
}
# prune_worktree_dependencies <worktree> <why>: the caller has proved the tree idle, unheld and unmounted. Status 1
# means a present node_modules or coverage was kept; DEPS_BYTES sums the ones taken.
DEPS_BYTES=0
prune_worktree_dependencies() {
  local summary_class=prune summary_path="$1"
  local wt="$1" why="$2" name tree found tracked bytes root_time kept=0
  DEPS_BYTES=0
  for name in node_modules coverage; do
    tree="$wt/$name"
    [ -d "$tree" ] && [ ! -L "$tree" ] || continue
    if ! rgit "$wt" check-ignore -q -- "$name" 2>/dev/null || \
       ! tracked="$(rgit "$wt" ls-files -- "$name" 2>/dev/null)" || [ -n "$tracked" ]; then
      log "KEEP $tree: Git does not confirm it is ignored and untracked"; kept=1; continue
    fi
    if ! found="$(find "$tree" \( -name .git -o -name '*.bundle' \) -print -quit 2>/dev/null)" || [ -n "$found" ]; then
      log "KEEP $tree: holds a bundle or repository, or its scan failed"; kept=1; continue
    fi
    if rmd_dependency_seed_risk "$tree" >/dev/null; then log "KEEP $tree: dependency seed"; kept=1; continue; fi
    if [ "$DRY_RUN" != 1 ]; then snapshot_open; snapshot_docker; fi
    if ! is_idle "$tree" || is_open "$tree" || [ "$DOCKER_OK" != 1 ] || is_docker_mount "$tree"; then
      log "KEEP $tree: recent, active or unverified cache"; kept=1; continue
    fi
    bytes="$(du_bytes "$tree")"
    log "PRUNE $tree: ${bytes:-unknown} bytes, $why"
    if [ "$DRY_RUN" = 1 ]; then
      act rm -rf -- "$tree"
      PRUNED_COUNT=$((PRUNED_COUNT + 1)); PRUNED_BYTES=$((PRUNED_BYTES + ${bytes:-0}))
      tally "prune ${wt%/*}" "$bytes" "$tree"
      DEPS_BYTES=$((DEPS_BYTES + ${bytes:-0}))
      continue
    fi
    root_time="$(mktemp "${wt%/*}/.rmd-cleanup-mtime.XXXXXX" 2>/dev/null)" || {
      log "KEEP $tree: cannot snapshot the worktree idle timestamp"; kept=1; continue;
    }
    if ! touch -r "$wt" "$root_time" 2>/dev/null; then
      rm -f -- "$root_time"; log "KEEP $tree: cannot snapshot the worktree idle timestamp"; kept=1; continue
    fi
    if act rm -rf -- "$tree"; then
      # Removing a direct child changes the worktree root mtime. Keep its previous idle
      # timestamp so pruning an ignored cache cannot restart the retirement retention clock.
      touch -r "$root_time" "$wt" 2>/dev/null || log "NOTE $wt: could not restore its idle timestamp after pruning $name"
      PRUNED_COUNT=$((PRUNED_COUNT + 1)); PRUNED_BYTES=$((PRUNED_BYTES + ${bytes:-0}))
      tally "prune ${wt%/*}" "$bytes" "$tree"
      DEPS_BYTES=$((DEPS_BYTES + ${bytes:-0}))
    else kept=1; fi
    rm -f -- "$root_time"
  done
  return "$kept"
}
# W1-T14400: a keep declaration holds a worktree from retirement when it is on the worktree, on any folder above it
# (its hand root included) or anywhere inside it, as on the Mac. `.rmd-janitor-keep` holds in any form;
# `.rmd-scratch-keep` holds while keep_marker says it is in force. Status 0 holds and sets KEEP_DECLARED; a scan that
# fails holds too.
KEEP_DECLARED=""
keep_declared() {
  local wt="$1" dir="$1" found marker
  while [ -n "$dir" ]; do
    marker="$dir/.rmd-janitor-keep"
    if [ -e "$marker" ] || [ -L "$marker" ]; then KEEP_DECLARED="$marker"; return 0; fi
    if keep_marker "$dir"; then KEEP_DECLARED="$dir/.rmd-scratch-keep"; return 0; fi
    case "$dir" in */*) dir="${dir%/*}" ;; *) break ;; esac
  done
  if ! found="$(find "$wt" -mindepth 2 \( -name .rmd-janitor-keep -o -name .rmd-scratch-keep \) -print 2>/dev/null)"; then
    KEEP_DECLARED="unknown (marker scan failed)"; return 0
  fi
  while IFS= read -r marker; do
    [ -n "$marker" ] || continue
    case "$marker" in
      */.rmd-janitor-keep) KEEP_DECLARED="$marker"; return 0 ;;
      *) if keep_marker "${marker%/*}"; then KEEP_DECLARED="$marker"; return 0; fi ;;
    esac
  done <<< "$found"
  return 1
}
# W1-T14400: retire_held_worktree <linked worktree> <hold reason>. The Mac's preserve-retire on the Azure host: a
# linked worktree idle HELD_WORKTREE_DAYS, closed and unmounted, gets its working-tree and staged patches, a commit
# bundle, its untracked files and a MANIFEST written to the state disk's HELD_PRESERVE_ROOT (preserve_repo, the same
# format as the preserve-then-retire pass), each read back, then leaves through git worktree remove. Its branch stays.
# INVARIANT nothing-unsaved-is-removed: a failed save or read-back, a locked, open, recent or keep-marked worktree
# is kept.
retire_held_worktree() {
  local summary_class=held-worktree summary_path="$1"
  local wt="$1" reason="$2" gitdir bytes copy
  local IDLE_MINUTES=$(( HELD_WORKTREE_DAYS * 1440 ))
  # Shadows the scratch preserve root and its watched mark for the save, room check and read-back below.
  local PRESERVE_ROOT="$HELD_PRESERVE_ROOT" PRESERVE_MARK_PCT="" PRESERVE_MARK_KB=0
  if ! configured_hand_worktree "$wt"; then log "KEEP $wt: $reason; outside configured hand worktree roots"; return 0; fi
  if keep_declared "$wt"; then log "KEEP $wt: $reason; keep marker $KEEP_DECLARED"; return 0; fi
  if ! retirement_payload_safe "$wt"; then log "KEEP $wt: $reason; nested repository or bundle found, or payload scan failed"; return 0; fi
  is_retirement_payload_idle "$wt" || return 0
  git_head_idle "$wt" || return 0
  if is_open "$wt" || [ "$DOCKER_OK" != 1 ] || is_docker_mount "$wt"; then return 0; fi
  gitdir="$(rgit "$wt" rev-parse --absolute-git-dir 2>/dev/null)" || return 0
  [ ! -f "$gitdir/locked" ] || return 0
  if [ -L "$PRESERVE_ROOT" ]; then log "KEEP $wt: $reason; preserve root $PRESERVE_ROOT is a symbolic link"; return 0; fi
  bytes="$(du_bytes "$wt")"
  if [ "$DRY_RUN" = 1 ]; then
    log "DRYRUN would: preserve then retire $wt ($reason; idle ${HELD_WORKTREE_DAYS} days; ${bytes:-unknown} bytes)"
    tally "held-worktree ${wt%/*}" "$bytes"; return 0
  fi
  if ! mkdir -p -- "$PRESERVE_ROOT" 2>/dev/null || ! chmod 700 "$PRESERVE_ROOT" 2>/dev/null; then
    log "KEEP $wt: $reason; cannot create $PRESERVE_ROOT"; return 0
  fi
  preserve_root_mark
  if ! preserve_root_has_room; then log "KEEP $wt: $reason; preserve root $PRESERVE_ROOT is past its watched mark"; return 0; fi
  if ! preserve_repo "$wt" "$wt"; then log "KEEP $wt: $reason; save failed: $PRESERVE_REASON"; return 0; fi
  copy="$PRESERVED_DIR"
  if [ ! -s "$copy/MANIFEST.txt" ] || [ ! -s "$copy/refs.txt" ] ||
     { [ -e "$copy/unpublished.bundle" ] && ! rgit "$wt" bundle verify "$copy/unpublished.bundle" >/dev/null 2>&1 </dev/null; } ||
     { [ -e "$copy/uncommitted.patch" ] && ! rgit "$wt" apply --check --reverse --binary "$copy/uncommitted.patch" >/dev/null 2>&1; } ||
     { [ -e "$copy/staged.patch" ] && ! rgit "$wt" apply --cached --check --reverse --binary "$copy/staged.patch" >/dev/null 2>&1; } ||
     { [ -e "$copy/untracked.tar.gz" ] && ! tar -tzf "$copy/untracked.tar.gz" >/dev/null 2>&1; }; then
    log "KEEP $wt: $reason; the saved copy did not read back (copy kept: $copy)"; return 0
  fi
  snapshot_open; snapshot_docker
  if ! is_retirement_payload_idle "$wt" || is_open "$wt" || [ "$DOCKER_OK" != 1 ] || is_docker_mount "$wt" || [ -f "$gitdir/locked" ] ||
     [ "$(rgit "$wt" rev-parse --verify HEAD 2>/dev/null)" != "$PRESERVED_HEAD" ]; then
    log "KEEP $wt: changed or active before retire (copy kept: $copy)"; return 0
  fi
  # A marker above the worktree changes nothing inside it, so the idle recheck cannot see it.
  if keep_declared "$wt"; then log "KEEP $wt: keep marker $KEEP_DECLARED before retire (copy kept: $copy)"; return 0; fi
  if ! audit_writable; then log "KEEP $wt: audit log unwritable ($AUDIT_LOG; copy kept: $copy)"; return 0; fi
  log "REMOVE $wt: $reason; idle ${HELD_WORKTREE_DAYS} days, preserved then retired (${bytes:-unknown} bytes; copy: $copy)"
  if rgit "$wt" worktree remove --force -- "$wt" 2>/dev/null; then tally "held-worktree ${wt%/*}" "$bytes"
  else log "KEEP $wt: git worktree remove failed; no recursive filesystem fallback (copy kept: $copy)"; fi
}
sweep_worktree() {
  local summary_class=sweep summary_path="$1"
  local wt="$1" gitdir idle_status kind head hosted unsaved orphaned=0 finished=0 seed_reason bytes
  if seed_reason=$(rmd_dependency_seed_risk "$wt"); then log "KEEP $wt: $seed_reason"; return; fi
  [ -d "$wt" ] && [ ! -L "$wt" ] || { log "KEEP $wt: not a regular directory"; return; }
  if [ -d "$wt/.git" ] && [ ! -L "$wt/.git" ]; then kind="standalone clone"
  elif [ -f "$wt/.git" ] && [ ! -L "$wt/.git" ]; then kind="linked worktree"
  else log "KEEP $wt: Git metadata is missing or has an unexpected type"; return
  fi
  if ! gitdir="$(rgit "$wt" rev-parse --absolute-git-dir 2>/dev/null)" || [ ! -d "$gitdir" ]; then
    if [ "$kind" = "linked worktree" ]; then orphaned=1
    else log "KEEP $wt: Git metadata is unreadable or missing"; return; fi
  fi
  if [ "$orphaned" = 0 ] && [ -f "$gitdir/locked" ]; then prune_held_worktree "$wt" "Git worktree is locked"; return; fi
  # A clean linked worktree whose HEAD GitHub holds and whose pull requests are all merged or closed
  # has no work in progress for the six hours to protect (W1-T12256). Every other test still holds.
  # A derived tree always waits the window out (W1-T13396).
  if [ -z "$HOME_LINKED_TREE" ] && [ "$DERIVED_TREE" = 0 ] && [ "$orphaned" = 0 ] && [ "$kind" = "linked worktree" ] && worktree_clean "$wt" && worktree_ignored_safe "$wt" &&
     worktree_saved "$wt" && head="$(rgit "$wt" rev-parse --verify HEAD 2>/dev/null)" &&
     rmd_commit_pulls_finished "$wt" "$head"; then
    finished=1
  fi
  if [ "$finished" = 0 ]; then
    if [ "$orphaned" = 0 ] && ! git_head_idle "$wt"; then log "KEEP $wt: recent or unverified Git HEAD activity"; return; fi
    is_worktree_idle "$wt"; idle_status=$?
    case "$idle_status" in
      0) ;;
      1) log "KEEP $wt: written within ${IDLE_MINUTES} min"; return ;;
      *) log "KEEP $wt: activity probe failed (unknown)"; return ;;
    esac
  fi
  if is_open "$wt"; then log "KEEP $wt: held open by a process"; return; fi
  if [ "$DOCKER_OK" != 1 ]; then log "KEEP $wt: Docker mount snapshot failed (unknown)"; return; fi
  if is_docker_mount "$wt"; then log "KEEP $wt: Docker mount ($DOCKER_PATH_REASON)"; return; fi
  if [ "$orphaned" = 1 ]; then
    log "KEEP $wt: Git metadata is unreadable or missing; cannot prove published work"
    return
  fi
  worktree_clean "$wt"; idle_status=$?
  case "$idle_status" in
    0) ;;
    1) [ "$kind" = "linked worktree" ] && retire_held_worktree "$wt" "uncommitted changes"
       [ -d "$wt" ] && prune_held_worktree "$wt" "uncommitted changes"; return ;;
    *) log "KEEP $wt: Git status failed (unknown)"; return ;;
  esac
  worktree_ignored_safe "$wt"; idle_status=$?
  case "$idle_status" in
    0) ;;
    1) [ "$kind" = "linked worktree" ] && retire_held_worktree "$wt" "ignored data includes paths beyond node_modules/coverage"
       [ -d "$wt" ] && prune_held_worktree "$wt" "ignored data includes paths beyond node_modules/coverage"; return ;;
    *) log "KEEP $wt: ignored-data scan failed (unknown)"; return ;;
  esac
  head="$(rgit "$wt" rev-parse HEAD 2>/dev/null)" || { log "KEEP $wt: HEAD is unreadable"; return; }
  if ! worktree_saved "$wt"; then
    if [ "$kind" = "linked worktree" ]; then
      retire_held_worktree "$wt" "$RMD_PUB_REASON HEAD=$head"
      [ -d "$wt" ] && prune_held_worktree "$wt" "$RMD_PUB_REASON HEAD=$head"
    else log "KEEP $wt: $RMD_PUB_REASON HEAD=$head"; fi
    return
  fi
  if [ "$kind" = "standalone clone" ]; then
    if ! rmd_remote_outside_retirement "$wt" "$wt"; then log "KEEP $wt: remote publication lender is inside removal unit or unverified"; return; fi
    # A clone is the git dir of every linked worktree built on it, and holds every local ref: judging
    # it by HEAD alone deleted a clone hosting 33 worktrees (W1-T8861).
    if hosted="$(clone_live_worktree "$gitdir")"; then
      log "KEEP $wt: hosts linked worktree $hosted"; return
    fi
    if ! unsaved="$(clone_unsaved_refs "$wt")"; then
      log "KEEP $wt: refs are unreadable (unknown)"; return
    fi
    if [ -n "$unsaved" ]; then
      log "KEEP $wt: not-proven-published refs (${unsaved//$'\n'/ })"; return
    fi
    if ! lender_check "$wt"; then log "KEEP $wt: $SCRATCH_REASON"; return; fi
  fi
  if [ "$DRY_RUN" != 1 ]; then
    snapshot_open; snapshot_docker
    if { [ "$finished" = 0 ] && ! is_worktree_idle "$wt"; } || is_open "$wt" || [ "$DOCKER_OK" != 1 ] ||
       is_docker_mount "$wt" || ! worktree_clean "$wt" || ! worktree_ignored_safe "$wt" ||
       { [ "$finished" = 0 ] && ! git_head_idle "$wt"; } ||
       [ "$(rgit "$wt" rev-parse HEAD 2>/dev/null)" != "$head" ] || ! worktree_saved "$wt" 1 ||
       { [ "$finished" = 1 ] && ! rmd_commit_pulls_finished "$wt" "$head"; }; then
      log "KEEP $wt: changed, active or not-proven-published before remove"; return
    fi
    if [ -f "$gitdir/locked" ]; then log "KEEP $wt: Git worktree is locked"; return; fi
    if [ "$kind" = "standalone clone" ]; then
      if clone_live_worktree "$gitdir" >/dev/null || ! rmd_workspace_published "$wt" all || ! lender_check "$wt"; then
        log "KEEP $wt: refs, linked worktree or lender changed before remove"; return
      fi
    fi
  fi
  if [ "$DRY_RUN" != 1 ] && ! audit_writable; then log "KEEP $wt: audit log unwritable ($AUDIT_LOG)"; return; fi
  DEPS_BYTES=0
  if [ "$DERIVED_TREE" = 1 ]; then
    if ! derived_tree_safe "$wt"; then log "KEEP $wt: $DERIVED_REASON"; return; fi
    if ! prune_worktree_dependencies "$wt" "dependencies first, before the worktree is removed"; then
      log "KEEP $wt: a dependency folder was kept, so the worktree stays"; return
    fi
  fi
  bytes="$(du_bytes "$wt")"
  # A dry run still holds the dependencies counted above.
  if [ "$DRY_RUN" = 1 ] && [ -n "$bytes" ]; then bytes=$(( bytes > DEPS_BYTES ? bytes - DEPS_BYTES : 0 )); fi
  if [ "$finished" = 1 ]; then log "REMOVE $wt (linked worktree, pull request finished)"; else log "REMOVE $wt ($kind)"; fi
  if [ "$DRY_RUN" = 1 ]; then
    if [ "$kind" = "standalone clone" ]; then log "DRYRUN would: rm -rf -- $wt"
    else log "DRYRUN would: git worktree remove $wt"; fi
    tally "sweep ${wt%/*}" "$bytes"
    return
  fi
  if [ "$kind" = "standalone clone" ]; then
    if ! rm -rf -- "$wt"; then log "KEEP $wt: standalone clone removal failed"; else tally "sweep ${wt%/*}" "$bytes"; fi
  elif ! rgit "$wt" worktree remove -- "$wt" 2>/dev/null; then
    log "KEEP $wt: git worktree remove failed; no recursive filesystem fallback"
  else
    tally "sweep ${wt%/*}" "$bytes"
  fi
}

# ── W1-T14929: linked worktrees of home clones ──
# The installed host job uses the service's daemon-install; a checkout can also run this script directly.
CLEANUP_ENGINE="${RMD_STATE_DIR:-$CLEAN_HOME/rmd-state2}/daemon-install"
if [ -z "${RMD_STATE_DIR:-}" ] && [ -x "$SEED_GUARD_DIR/../bin/rmd" ]; then
  CLEANUP_ENGINE="$SEED_GUARD_DIR/.."
fi
# W1-T20788: a pass for another account (root's temporary-file pass) has no engine in its own home; the
# installed copy's folder may hold one. The account's own engine and RMD_STATE_DIR still come first.
CLEANUP_STATE_ARG=""
if [ -z "${RMD_STATE_DIR:-}" ] && [ ! -x "$CLEANUP_ENGINE/bin/rmd" ] && [ -x "$SEED_GUARD_DIR/rmd-state2/daemon-install/bin/rmd" ]; then
  CLEANUP_ENGINE="$SEED_GUARD_DIR/rmd-state2/daemon-install"
  CLEANUP_STATE_ARG="--state-dir=$SEED_GUARD_DIR/rmd-state2/state"
fi

cleanup_github_diagnostics() {
  local line missing=0 unavailable=0
  local -a seen=()
  local prior
  while IFS= read -r line; do
    case "$line" in
      'rmd gh with-credential: no GitHub credential;'*)
        [ "$missing" = 0 ] || continue
        missing=1 ;;
      'rmd-host-cleanup: credential command unavailable'*)
        [ "$unavailable" = 0 ] || continue
        unavailable=1 ;;
      'GitHub lookup timed out'|'GitHub lookup failed ('*)
        for prior in ${seen[@]+"${seen[@]}"}; do [ "$prior" != "$line" ] || continue 2; done
        seen+=("$line") ;;
    esac
    printf '%s\n' "$line" >&2
  done
}

cleanup_gh_commit_pulls() {
  local slug="$1" commit="$2" jq="$3" errors="$4" gh
  if [ ! -x "$CLEANUP_ENGINE/bin/rmd" ]; then
    echo "rmd-host-cleanup: credential command unavailable in engine checkout $CLEANUP_ENGINE; GitHub publication cannot be checked" >&5
    return 1
  fi
  gh=$(command -v gh 2>/dev/null) || { [ -x /opt/homebrew/bin/gh ] && gh=/opt/homebrew/bin/gh; } || { [ -x /usr/local/bin/gh ] && gh=/usr/local/bin/gh; } || gh=gh
  local -a bound
  if command -v timeout >/dev/null 2>&1; then bound=(timeout 20)
  else bound=(perl -e 'alarm 20; exec @ARGV'); fi
  local -a stateflag=()
  [ -z "$CLEANUP_STATE_ARG" ] || stateflag=("$CLEANUP_STATE_ARG")
  local rc
  # The child keeps gh's error text to itself: it prints one fixed line for a failure that is not an answer.
  GH_PROMPT_DISABLED=1 "${bound[@]}" "$CLEANUP_ENGINE/bin/rmd" gh with-credential "$slug" --read --allow-missing ${stateflag[@]+"${stateflag[@]}"} -- \
    bash -c 'mode=$1; shift; ef=$(mktemp) || exit 1; "$@" 2>"$ef"; rc=$?
      if [ "$rc" != 0 ]; then
        st=$(grep -Eo "HTTP [0-9]{3}" "$ef" | head -n 1); st=${st#HTTP }
        case "$st" in 404|422) ;; "") echo "GitHub lookup failed (no status)" >&2 ;; *) echo "GitHub lookup failed (HTTP $st)" >&2 ;; esac
      fi
      [ "$mode" != capture ] || cat "$ef"
      rm -f "$ef"; exit "$rc"' \
    _ "$errors" "$gh" api "repos/$slug/commits/$commit/pulls" --jq "$jq" 2>&5
  rc=$?
  [ "$rc" != 124 ] || echo "GitHub lookup timed out" >&5
  return "$rc"
}

# The guard's publication and finished-PR checks call this function by name.
# Override the GitHub lookup for this job, including checks entered through the sourced guard.
rmd_gh_commit_pulls() {
  local repo="$1" commit="$2" jq="$3" url slug
  url=$(rmd_retirement_git "$repo" config --get remote.origin.url 2>/dev/null) || return 1
  case "$url" in
    https://github.com/*|git@github.com:*|ssh://git@github.com/*) slug=${url#*github.com}; slug=${slug#[:/]}; slug=${slug%.git} ;;
    *) return 1 ;;
  esac
  case "$slug" in */*/*|/*|*/|''|*[!A-Za-z0-9._/-]*) return 1 ;; esac
  case "$commit" in *[!0-9a-f]*|'') return 1 ;; esac
  cleanup_gh_commit_pulls "$slug" "$commit" "$jq" quiet
}

# home_tree_open_pr <worktree>: true when a pull request on GitHub is open for its HEAD or for any published branch
# tip its HEAD contains, or when that cannot be established. The branch name, a detached HEAD or a missing
# same-named origin ref does not matter. If HEAD is outside the default branch, query HEAD itself and origin refs
# that hold it or that it holds outside the default branch. A non-GitHub origin has no pull requests.
HOME_PR_MAX_LOOKUPS="${RMD_CLEANUP_HOME_PR_MAX_LOOKUPS:-20}"
home_tree_open_pr() {
  local wt="$1" url base head tips tip n count=0 head_in_base=1 head_result head_error slug branch upstream upstream_tip
  url="$(rgit "$wt" config --get remote.origin.url 2>/dev/null)" || return 1
  case "$url" in https://github.com/*|git@github.com:*|ssh://git@github.com/*) ;; *) return 1 ;; esac
  base="$(rgit "$wt" rev-parse -q --verify refs/remotes/origin/HEAD 2>/dev/null)" ||
    base="$(rgit "$wt" rev-parse -q --verify refs/remotes/origin/main 2>/dev/null)" || return 0
  head="$(rgit "$wt" rev-parse -q --verify HEAD 2>/dev/null)" || return 0
  if rgit "$wt" merge-base --is-ancestor "$head" "$base" 2>/dev/null; then
    head_in_base=0
  fi
  tips="$( {
    if [ "$head_in_base" = 1 ]; then
      printf '%s\n' "$head"
      rgit "$wt" for-each-ref --format='%(objectname)' --contains HEAD refs/remotes/origin
      rgit "$wt" for-each-ref --format='%(objectname)' --merged HEAD --no-merged "$base" refs/remotes/origin
    fi
    # A local branch can be amended or rebased after its published PR tip. That remote tip
    # is then neither an ancestor of HEAD nor a ref containing HEAD, but its PR still keeps
    # this worktree. Check the configured upstream and the conventional same-named origin ref.
    branch="$(rgit "$wt" symbolic-ref --quiet --short HEAD 2>/dev/null)" || branch=""
    if [ -n "$branch" ]; then
      upstream="$(rgit "$wt" rev-parse --symbolic-full-name '@{upstream}' 2>/dev/null)" || upstream=""
      if [ -n "$upstream" ] && upstream_tip="$(rgit "$wt" rev-parse -q --verify "$upstream" 2>/dev/null)"; then
        printf '%s\n' "$upstream_tip"
      fi
      if upstream_tip="$(rgit "$wt" rev-parse -q --verify "refs/remotes/origin/$branch" 2>/dev/null)"; then
        printf '%s\n' "$upstream_tip"
      fi
    fi
  } 2>/dev/null)" || return 0
  while IFS= read -r tip; do
    [ -n "$tip" ] || continue
    [ "$tip" = "$base" ] && continue
    count=$(( count + 1 ))
    [ "$count" -le "$HOME_PR_MAX_LOOKUPS" ] || return 0      # too many to establish: keep
    if [ "$tip" = "$head" ]; then
      # A local unpublished HEAD is a normal worktree state. GitHub's commits/pulls endpoint
      # answers 422 when it has never seen that SHA; that means no PR for this tip, while any
      # related published tips below still need their own checks. Other API failures stay closed.
      slug=${url#*github.com}; slug=${slug#[:/]}; slug=${slug%.git}
      case "$slug" in */*/*|/*|*/|' '|''|*[!A-Za-z0-9._/-]*) return 0 ;; esac
      head_error="$(cleanup_gh_commit_pulls "$slug" "$head" '[.[] | select(.state == "open")] | length' capture)" && head_result="$head_error"
      if [ -z "${head_result:-}" ]; then
        case "$head_error" in
          *'HTTP 422:'*|*'HTTP 422 '*|*'status: 422'*|*'No commit found for SHA:'*'(HTTP 422)'*) continue ;;
          *) return 0 ;;
        esac
      fi
      n="$head_result"
      head_result=""
    else
      n="$(rmd_gh_commit_pulls "$wt" "$tip" '[.[] | select(.state == "open")] | length')" || return 0
    fi
    case "$n" in ''|*[!0-9]*) return 0 ;; esac
    [ "$n" -gt 0 ] && return 0
  done < <(printf '%s\n' "$tips" | sort -u)
  return 1
}
# retire_orphan_home_tree <clone> <tree>: a linked worktree whose admin directory under the clone is gone. Git no
# longer resolves it, so it is saved as a tarball (node_modules left out) with a MANIFEST, then removed.
retire_orphan_home_tree() {
  local summary_class=home-orphan summary_path="$2"
  local clone="$1" wt="$2" uid bytes name final work found
  local IDLE_MINUTES=$(( HELD_WORKTREE_DAYS * 1440 ))
  local PRESERVE_ROOT="$HELD_PRESERVE_ROOT" PRESERVE_MARK_PCT="" PRESERVE_MARK_KB=0
  if keep_declared "$wt"; then log "KEEP $wt: linked worktree without admin directory; keep marker $KEEP_DECLARED"; return; fi
  uid="$(owner_uid "$wt")"
  if [ "$uid" != "$RUN_UID" ]; then log "KEEP $wt: linked worktree without admin directory; foreign owner (uid ${uid:-unknown})"; return; fi
  if ! scan_find "$wt" ! -user "$RUN_UID" -print -quit; then log "KEEP $wt: ownership scan failed (unknown)"; return; fi
  [ -z "$SCAN_OUT" ] || { log "KEEP $wt: linked worktree without admin directory; foreign owner (holds ${SCAN_OUT%%$'\n'*})"; return; }
  if ! found="$(find "$wt" -mindepth 1 -name node_modules -prune -o \( -name .git -o -name '*.bundle' \) ! -path "$wt/.git" -print -quit 2>/dev/null)"; then
    log "KEEP $wt: payload scan failed (unknown)"; return
  fi
  [ -z "$found" ] || { log "KEEP $wt: linked worktree without admin directory; holds a repository or bundle ($found)"; return; }
  is_worktree_idle "$wt"; case "$?" in
    0) ;;
    1) log "KEEP $wt: linked worktree without admin directory; written within $HELD_WORKTREE_DAYS days"; return ;;
    *) log "KEEP $wt: activity probe failed (unknown)"; return ;;
  esac
  if is_open "$wt" || [ "$DOCKER_OK" != 1 ] || is_docker_mount "$wt"; then log "KEEP $wt: open, mounted or unverified"; return; fi
  if [ -L "$PRESERVE_ROOT" ]; then log "KEEP $wt: preserve root $PRESERVE_ROOT is a symbolic link"; return; fi
  bytes="$(du_bytes "$wt")"
  name="${wt#/}"; name="${name//\//__}@$PRESERVE_STAMP"; final="$PRESERVE_ROOT/$name.orphan"
  if [ "$DRY_RUN" = 1 ]; then
    log "DRYRUN would: save then remove $wt (linked worktree of $clone without admin directory; ${bytes:-unknown} bytes)"
    tally "home-orphan ${wt%/*}" "$bytes"; return
  fi
  if ! mkdir -p -- "$PRESERVE_ROOT" 2>/dev/null || ! chmod 700 "$PRESERVE_ROOT" 2>/dev/null; then log "KEEP $wt: cannot create $PRESERVE_ROOT"; return; fi
  preserve_root_mark
  if ! preserve_root_has_room; then log "KEEP $wt: preserve root $PRESERVE_ROOT is past its watched mark"; return; fi
  if [ -e "$final" ] || [ -L "$final" ]; then log "KEEP $wt: preserve copy $final already exists"; return; fi
  work="$PRESERVE_ROOT/.incoming-$name.orphan"
  mkdir -m 700 -- "$work" 2>/dev/null || { log "KEEP $wt: cannot create $work"; return; }
  if ! ( cd -- "${wt%/*}" && tar -czf "$work/tree.tar.gz" --exclude=node_modules -- "${wt##*/}" ) </dev/null >/dev/null 2>&1 ||
     ! tar -tzf "$work/tree.tar.gz" >/dev/null 2>&1; then
    rm -rf -- "$work"; log "KEEP $wt: tarball failed"; return
  fi
  {
    printf 'Preserved by the Azure host janitor (deploy/rmd-host-cleanup.sh, W1-T14929).\n'
    printf 'path:   %s\nclone:  %s\nreason: linked worktree whose admin directory is gone\nbytes:  %s\npreserved_at: %s\n' \
      "$wt" "$clone" "${bytes:-unknown}" "$PRESERVE_STAMP"
    printf 'expires: %s days after preservation (operator ruling 2026-10-23)\n\nRestore:\n  tar -xzf %s/tree.tar.gz -C %s\n' \
      "$RETAIN_DAYS" "$final" "${wt%/*}"
  } > "$work/MANIFEST.txt" && mv -- "$work" "$final" || { rm -rf -- "$work"; log "KEEP $wt: manifest or move failed"; return; }
  log "PRESERVE $wt: copied to $final"
  snapshot_open; snapshot_docker
  if ! is_worktree_idle "$wt" || is_open "$wt" || [ "$DOCKER_OK" != 1 ] || is_docker_mount "$wt" || keep_declared "$wt"; then
    log "KEEP $wt: changed or active before remove (copy kept: $final)"; return
  fi
  if ! audit_writable; then log "KEEP $wt: audit log unwritable ($AUDIT_LOG; copy kept: $final)"; return; fi
  log "REMOVE $wt: linked worktree of $clone without admin directory; saved then removed (${bytes:-unknown} bytes; copy: $final)"
  act rm -rf -- "$wt" && tally "home-orphan ${wt%/*}" "$bytes"
}
# W1-T14891: container_reaches_root <root>: 0 when a running container can reach the root, 1 when none can, 2 when
# Docker cannot be read. A container reaches it through a mount whose source is the root, holds it, or sits inside it,
# unless the root's place in that container is covered by a deeper mount (the daemon mounts the scratch copy over its
# worktrees folder, inside the mount of the state directory). Directory sources are resolved physically; source
# identity is also compared against the root's ancestors so a bind alias still reaches the same tree. File sources
# are normalized through their parent directory instead of being passed to `cd`.
container_reaches_root() {
  local root="$1" rp ids id lines line i j src dst ps cpath shadowed cursor identity root_identity root_prefix suffix
  local -a srcs=() dsts=()
  rp="$(cd -P -- "$root" 2>/dev/null && pwd -P)" || return 2
  ids="$($DOCKER_CMD ps -q 2>/dev/null)" || return 2
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    lines="$($DOCKER_CMD inspect --format '{{range .Mounts}}{{printf "%s\t%s\n" .Source .Destination}}{{end}}' "$id" 2>/dev/null)" || return 2
    srcs=(); dsts=()
    while IFS='	' read -r src dst; do
      [ -n "$src" ] && [ -n "$dst" ] || continue
      srcs+=("$src"); dsts+=("${dst%/}")
    done <<< "$lines"
    for i in "${!srcs[@]}"; do
      # Docker may bind-mount a file (for example an account file). Resolve its parent
      # physically and retain its basename; `cd` on the file itself fails.
      if [ -d "${srcs[$i]}" ]; then
        ps="$(cd -P -- "${srcs[$i]}" 2>/dev/null && pwd -P)" || return 2
      elif [ -e "${srcs[$i]}" ]; then
        ps="$(cd -P -- "${srcs[$i]%/*}" 2>/dev/null && pwd -P)/${srcs[$i]##*/}" || return 2
      else
        return 2
      fi
      # A bind mount can expose the same directory through another host path. Compare the
      # mount source with every existing ancestor of the root by device/inode as well as name.
      cpath=""; cursor="$rp"
      identity="$(container_path_identity "$ps")" || return 2
      while [ -n "$identity" ]; do
        root_prefix="$cursor"
        root_identity="$(container_path_identity "$root_prefix")" || return 2
        if [ "$ps" = "$root_prefix" ] || [ "$identity" = "$root_identity" ]; then
          if [ "$rp" = "$root_prefix" ]; then suffix=""
          elif [ "$root_prefix" = / ]; then suffix="/${rp#/}"
          else suffix="${rp#"$root_prefix"}"; fi
          cpath="${dsts[$i]}$suffix"
          break
        fi
        [ "$cursor" = / ] && break
        cursor="${cursor%/*}"; [ -n "$cursor" ] || cursor=/
      done
      if [ -n "$cpath" ]; then
      shadowed=0
      for j in "${!dsts[@]}"; do
        [ "$j" = "$i" ] && continue
        [ "${#dsts[$j]}" -gt "${#dsts[$i]}" ] || continue
        case "$cpath" in "${dsts[$j]}"|"${dsts[$j]}"/*) shadowed=1; break ;; esac
      done
      [ "$shadowed" = 1 ] || return 0
      fi
      # A source inside the root reaches it only when the source path itself is below it.
      case "$ps" in "$rp"/*) return 0 ;; esac
    done
  done <<< "$ids"
  return 1
}

# Translate a container-form linked worktree's .git pointer through the running container's
# mount table. Both the pointer and its admin directory's back-pointer must map to this exact
# host worktree before metadata is changed. The caller restores both files if retirement keeps it.
translate_shadowed_worktree_gitdir() {
  local wt="$1" gitfile="$1/.git" raw container_gitdir host_gitdir backfile backraw host_back
  local ids id mounts source destination candidate best_len=0 suffix
  [ -f "$gitfile" ] && [ ! -L "$gitfile" ] || return 1
  raw="$(sed -n '1s/^gitdir: //p' -- "$gitfile" 2>/dev/null)"
  case "$raw" in /*) ;; *) return 1 ;; esac
  container_gitdir="$raw"
  ids="$("$DOCKER_CMD" ps -q 2>/dev/null)" || return 1
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    mounts="$("$DOCKER_CMD" inspect --format '{{range .Mounts}}{{printf "%s\t%s\n" .Source .Destination}}{{end}}' "$id" 2>/dev/null)" || return 1
    while IFS=$'\t' read -r source destination; do
      [ -n "$source" ] && [ -n "$destination" ] || continue
      destination="${destination%/}"
      case "$container_gitdir" in "$destination"|"$destination"/*) ;; *) continue ;; esac
      [ "${#destination}" -gt "$best_len" ] || continue
      suffix="${container_gitdir#"$destination"}"
      candidate="${source%/}$suffix"
      [ -e "$candidate" ] || continue
      host_gitdir="$(cd -P -- "$candidate" 2>/dev/null && pwd -P)" || continue
      best_len="${#destination}"
    done <<< "$mounts"
  done <<< "$ids"
  [ -n "$host_gitdir" ] && [ -d "$host_gitdir" ] || return 1
  backfile="$host_gitdir/gitdir"
  [ -f "$backfile" ] && [ ! -L "$backfile" ] || return 1
  backraw="$(sed -n '1p' -- "$backfile" 2>/dev/null)"
  case "$backraw" in /*) ;; *) return 1 ;; esac
  # Translate the back-pointer by the same destination-prefix rule and require it to name wt/.git.
  best_len=0; host_back=""
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    mounts="$("$DOCKER_CMD" inspect --format '{{range .Mounts}}{{printf "%s\t%s\n" .Source .Destination}}{{end}}' "$id" 2>/dev/null)" || return 1
    while IFS=$'\t' read -r source destination; do
      [ -n "$source" ] && [ -n "$destination" ] || continue
      destination="${destination%/}"
      case "$backraw" in "$destination"|"$destination"/*) ;; *) continue ;; esac
      [ "${#destination}" -gt "$best_len" ] || continue
      suffix="${backraw#"$destination"}"
      candidate="${source%/}$suffix"
      [ -e "$candidate" ] || continue
      host_back="$(cd -P -- "${candidate%/*}" 2>/dev/null && pwd -P)/${candidate##*/}" || continue
      best_len="${#destination}"
    done <<< "$mounts"
  done <<< "$ids"
  # The mount source may be a bind-mount alias (~/rmd-state2 for /mnt/rmd/state2), whose spelling differs from the
  # worktree's: the back-pointer names this tree when it is the same file by device and inode.
  [ -n "$host_back" ] || return 1
  local back_id wt_id
  back_id="$(container_path_identity "$host_back")" || return 1
  wt_id="$(container_path_identity "$gitfile")" || return 1
  [ "$back_id" = "$wt_id" ] || return 1
  host_back="$wt/.git"
  printf '%s\n%s\n%s\n%s\n' "$raw" "$backraw" "$host_gitdir" "$host_back"
  # A dry run must not rewrite either side of Git's linked-worktree pointer. The
  # caller can read through GIT_DIR instead while simulating the retirement.
  if [ "$DRY_RUN" != 1 ]; then
    printf 'gitdir: %s\n' "$host_gitdir" > "$gitfile" || return 1
    printf '%s\n' "$host_back" > "$backfile" || { printf 'gitdir: %s\n' "$raw" > "$gitfile"; return 1; }
  fi
  return 0
}
# W1-T14891: a worktree under a state-disk root that no running container reaches is preserved (MANIFEST, verified
# bundle, patch, untracked tar), then retired through retire_held_worktree, idle past the held-worktree window. A root
# a container reaches, or one Docker cannot prove unreached, is left alone. A tree whose Git metadata the host cannot
# read (a container path) is kept and reported.
SHADOWED_UNREACHED=""
SHADOWED_GITDIR=""
SHADOWED_GITWORKTREE=""
sweep_shadowed_worktree_roots() {
  local summary_class=sweep summary_path=""
  local root wt status translated original_gitfile original_backfile mapped_gitdir
  while IFS= read -r root; do
    root="${root%/}"
    [ -n "$root" ] && [ -d "$root" ] && [ ! -L "$root" ] || continue
    summary_path="$root"
    container_reaches_root "$root"; status=$?
    case "$status" in
      0) log "KEEP $root: a running container reaches this worktree root"; continue ;;
      1) ;;
      *) log "KEEP $root: Docker mounts unreadable (unknown)"; continue ;;
    esac
    log "rmd-host-cleanup: shadowed worktree root $root (no running container reaches it)"
    for wt in "$root"/* "$root"/.[!.]* "$root"/..?*; do
      [ -d "$wt" ] && [ ! -L "$wt" ] || continue
      { [ -e "$wt/.git" ] || [ -L "$wt/.git" ]; } || continue
      summary_path="$wt"
      if is_protected_worktree "$wt"; then log "KEEP $wt: protected by janitor configuration"; continue; fi
      translated=""
      if ! rgit "$wt" rev-parse --absolute-git-dir >/dev/null 2>&1; then
        original_gitfile="$(cat -- "$wt/.git" 2>/dev/null)"
        translated="$(translate_shadowed_worktree_gitdir "$wt")" || {
          log "KEEP $wt: Git metadata is not readable from the host ($(sed -n '1s/^gitdir: //p' -- "$wt/.git" 2>/dev/null))"; continue
        }
        mapped_gitdir="$(sed -n '1s/^gitdir: //p' -- "$wt/.git" 2>/dev/null)"
        original_backfile="$(printf '%s\n' "$translated" | sed -n '2p')"
        mapped_gitdir="$(printf '%s\n' "$translated" | sed -n '3p')"
        if [ "$DRY_RUN" = 1 ]; then
          SHADOWED_GITDIR="$mapped_gitdir"; SHADOWED_GITWORKTREE="$wt"
        fi
        if ! rgit "$wt" rev-parse --absolute-git-dir >/dev/null 2>&1; then
          if [ "$DRY_RUN" != 1 ]; then
            printf '%s\n' "$original_gitfile" > "$wt/.git"
            printf '%s\n' "$original_backfile" > "$mapped_gitdir/gitdir"
          fi
          log "KEEP $wt: translated Git metadata could not be read"; continue
        fi
      fi
      SHADOWED_UNREACHED="$root"; HOME_LINKED_TREE="$wt"
      retire_held_worktree "$wt" "under shadowed worktree root $root"
      if [ -n "$translated" ] && [ -d "$wt" ]; then
        if [ "$DRY_RUN" != 1 ]; then
          printf '%s\n' "$original_gitfile" > "$wt/.git"
          printf '%s\n' "$original_backfile" > "$mapped_gitdir/gitdir"
        fi
      fi
      SHADOWED_GITDIR=""; SHADOWED_GITWORKTREE=""
      HOME_LINKED_TREE=""; SHADOWED_UNREACHED=""
    done
  done < <(shadowed_root_candidates)
}
# The configured roots, each glob (the default "$STATE_DISK/*/worktrees") expanded to the folders that exist.
shadowed_root_candidates() {
  local entry path
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    case "$entry" in
      *[*?[]*) for path in $entry; do [ -d "$path" ] && printf '%s\n' "$path"; done ;;
      *) printf '%s\n' "$entry" ;;
    esac
  done < <(printf '%s\n' "$SHADOWED_WORKTREE_ROOTS" | tr ':' '\n') | awk 'NF && !seen[$0]++'
}
sweep_home_clone_worktrees() {
  local summary_class=home-orphan summary_path=""
  local IDLE_MINUTES=$(( HELD_WORKTREE_DAYS * 1440 ))
  local clone list line wt first gitdir d
  while IFS= read -r clone; do
    clone="${clone%/}"
    [ -n "$clone" ] && [ -d "$clone/.git" ] && [ ! -L "$clone" ] && [ ! -L "$clone/.git" ] || continue
    if ! list="$(rgit "$clone" worktree list --porcelain 2>/dev/null)"; then summary_path="$clone" log "KEEP $clone: worktree list unreadable"; continue; fi
    first=1
    while IFS= read -r line; do
      case "$line" in "worktree "*) ;; *) continue ;; esac
      wt="${line#worktree }"
      if [ "$first" = 1 ]; then first=0; continue; fi   # the clone's own checkout
      [ -d "$wt" ] && [ ! -L "$wt" ] || continue
      summary_path="$wt"
      configured_hand_worktree "$wt" && continue        # a sweep root already judged it
      if is_protected_worktree "$wt"; then log "KEEP $wt: protected by janitor configuration"; continue; fi
      if home_tree_open_pr "$wt"; then log "KEEP $wt: linked worktree of $clone has an open pull request, or its state is unreadable"; continue; fi
      HOME_LINKED_TREE="$wt"; sweep_worktree "$wt"; HOME_LINKED_TREE=""
    done <<< "$list"
    # Linked worktrees whose admin directory is gone are no longer listed; they sit in the clone's worktree folders.
    for d in "$clone"/.claude/worktrees/* "$clone"/.worktrees/*; do
      [ -d "$d" ] && [ ! -L "$d" ] && [ -f "$d/.git" ] && [ ! -L "$d/.git" ] || continue
      summary_path="$d"
      gitdir="$(sed -n '1s/^gitdir: //p' -- "$d/.git" 2>/dev/null)"
      case "$gitdir" in "$clone/.git/worktrees/"*) ;; *) continue ;; esac
      [ -e "$gitdir" ] && continue
      is_protected_worktree "$d" && continue
      retire_orphan_home_tree "$clone" "$d"
    done
  done < <(printf '%s\n' "$HOME_CLONES" | tr ':' '\n' | awk 'NF && !seen[$0]++')
}
# ── W1-T13396: derived worktrees ──
# Hand trees on the root disk that nothing above visits. Every checkout the pass knows is asked for its worktree
# list: the live and protected checkouts, and the repository of each tree seen under the roots and the .claude glob.
# INVARIANT covered-roots-are-handled-as-today: a tree under any janitor root, one the home-clone sweep judges and a
# live or protected checkout are never derived.
DERIVED_NOTED=""
derived_note() {   # remember the repository of a worktree this pass visits
  local common
  [ -e "$1/.git" ] || return 0
  common="$(rgit "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 0
  DERIVED_NOTED="$DERIVED_NOTED${common%/.git}"$'\n'
}
# path_ids <colon list>: "|dev:ino|..." of the folders that exist, globs expanded, links followed.
path_ids() {
  local entry path id ids="|"
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    case "$entry" in *[*?[]*) ;; *) [ -d "$entry" ] && id="$(container_path_identity "$entry")" && ids="$ids$id|"; continue ;; esac
    for path in $entry; do [ -d "$path" ] && id="$(container_path_identity "$path")" && ids="$ids$id|"; done
  done < <(printf '%s\n' "$1" | tr ':' '\n')
  printf '%s\n' "$ids"
}
derived_under() {   # derived_under <path> <ids>: the path or a folder above it is one of the ids
  local cursor="$1" id
  while [ -n "$cursor" ]; do
    if id="$(container_path_identity "$cursor")"; then case "$2" in *"|$id|"*) return 0 ;; esac; fi
    [ "$cursor" = / ] && break
    cursor="${cursor%/*}"; [ -n "$cursor" ] || cursor=/
  done
  return 1
}
derived_listing_valid() {   # a whole `git worktree list --porcelain` answer, or nothing
  printf '%s\n' "$1" | awk '
    function close_record() { if (open && !head) bad = 1; open = 0 }
    $0 == "" { close_record(); next }
    !open { if (index($0, "worktree /") != 1) bad = 1; open = 1; head = 0; seen = 1; next }
    /^HEAD [0-9a-f]+$/ || $0 == "bare" { head = 1; next }
    /^branch refs\// || $0 == "detached" || /^locked( |$)/ || /^prunable( |$)/ { next }
    { bad = 1 }
    END { close_record(); exit (bad || !seen) }'
}
DERIVED_TREES=(); DERIVED_LISTED=""; DERIVED_SOURCES=0
derive_worktrees() {
  local summary_class=derived summary_path=""
  local checkout common id list line wt first covered held home="|" seen="|" taken root_fs tree_id tree_common
  DERIVED_TREES=(); DERIVED_LISTED=""; DERIVED_SOURCES=0
  covered="$(path_ids "$WORKTREE_ROOTS:$SCRATCH_ROOTS:$SCRATCH_PARENTS:$STATE_PARENTS:$PRESERVE_ROOTS:$AGENT_SCRATCH:$TMP_ROOTS:$SHADOWED_WORKTREE_ROOTS:$SERVE_GENS_ROOTS:$REVIEW_TMP_ROOTS:$CLEAN_HOME/*/.claude/worktrees")"
  held="$(path_ids "$LIVE_CHECKOUTS:$PROTECTED_WORKTREE_ROOTS")"
  # The home clones sweep_home_clone_worktrees judges (same test as there).
  while IFS= read -r checkout; do
    checkout="${checkout%/}"
    [ -n "$checkout" ] && [ -d "$checkout/.git" ] && [ ! -L "$checkout" ] && [ ! -L "$checkout/.git" ] || continue
    id="$(container_path_identity "$checkout/.git")" && home="$home$id|"
  done < <(printf '%s\n' "$HOME_CLONES" | tr ':' '\n')
  root_fs="$(fs_id "$ROOT_FS")"
  while IFS= read -r checkout; do
    checkout="${checkout%/}"
    # A configured path that is no repository has no list to give.
    [ -n "$checkout" ] && { [ -e "$checkout/.git" ] || [ -f "$checkout/HEAD" ]; } || continue
    summary_path="$checkout"
    if ! common="$(rgit "$checkout" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ||
       ! id="$(container_path_identity "$common")"; then
      log "KEEP $checkout: worktree list unreadable; no derived worktrees taken from it"; continue
    fi
    case "$seen" in *"|$id|"*) continue ;; esac
    if ! list="$(rgit "$checkout" worktree list --porcelain 2>/dev/null)"; then
      log "KEEP $checkout: worktree list unreadable; no derived worktrees taken from it"; continue
    fi
    if ! derived_listing_valid "$list"; then
      log "KEEP $checkout: worktree list malformed; no derived worktrees taken from it"; continue
    fi
    seen="$seen$id|"; first=1; taken=0
    while IFS= read -r line; do
      case "$line" in "worktree "*) ;; *) continue ;; esac
      wt="${line#worktree }"
      DERIVED_LISTED="$DERIVED_LISTED$wt"$'\n'
      if [ "$first" = 1 ]; then first=0; continue; fi   # the repository's own checkout
      case "$home" in *"|$id|"*) continue ;; esac
      [ -d "$wt" ] || continue   # gone from this host
      summary_path="$wt"
      if [ -L "$wt" ]; then log "KEEP $wt: not a regular directory; not a derived worktree"; continue; fi
      if tree_id="$(container_path_identity "$wt")"; then case "$held" in *"|$tree_id|"*) continue ;; esac; fi
      derived_under "$wt" "$covered" && continue
      if [ -z "$root_fs" ] || [ "$(fs_id "$wt")" != "$root_fs" ]; then
        log "KEEP $wt: not on the filesystem of $ROOT_FS (or unknown); not a derived worktree"; continue
      fi
      if [ ! -f "$wt/.git" ] || [ -L "$wt/.git" ] ||
         ! tree_common="$(rgit "$wt" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ||
         [ "$(container_path_identity "$tree_common")" != "$id" ]; then
        log "KEEP $wt: Git metadata does not match its registration; not a derived worktree"; continue
      fi
      DERIVED_TREES+=("$wt"); taken=1
    done <<< "$list"
    DERIVED_SOURCES=$(( DERIVED_SOURCES + taken ))
  done < <({ printf '%s\n' "$LIVE_CHECKOUTS" "$PROTECTED_WORKTREE_ROOTS" | tr ':' '\n'; printf '%s' "$DERIVED_NOTED"; } | awk 'NF && !seen[$0]++')
}
# Every link in every tree the pass knows, node_modules included, read once and only when a derived tree needs it.
DERIVED_LINKS=""; DERIVED_LINKS_DENIED=""; DERIVED_LINKS_OK=1; DERIVED_LINKS_TAKEN=0
derived_links_snapshot() {
  local root
  [ "$DERIVED_LINKS_TAKEN" = 0 ] || return 0
  DERIVED_LINKS_TAKEN=1
  while IFS= read -r root; do
    [ -d "$root" ] && [ ! -L "$root" ] || continue
    if ! scan_links "$root" -xdev -name .git -prune -o -type l; then DERIVED_LINKS_OK=0; return 0; fi
    DERIVED_LINKS="$DERIVED_LINKS$SCAN_OUT"; DERIVED_LINKS_DENIED="$DERIVED_LINKS_DENIED$SCAN_DENIED"
  done < <({ printf '%s' "$DERIVED_LISTED"
             printf '%s\n' "$WORKTREE_ROOTS" "$LIVE_CHECKOUTS" "$PROTECTED_WORKTREE_ROOTS" | tr ':' '\n'
             for root in "$CLEAN_HOME"/*/.claude/worktrees; do printf '%s\n' "$root"; done
             # W1-T16476: the fleet links a derived node_modules from scratch folders under tmpdir (fix preflight, merge probe).
             expand_roots "$TMP_ROOTS"; } |
           sed 's#/*$##' | awk 'NF' | LC_ALL=C sort -u)
}
# INVARIANT doubt-keeps-the-dependencies: what a derived tree must pass before anything in it is taken.
DERIVED_REASON=""
derived_tree_safe() {
  local wt="$1" name tree root_fs
  root_fs="$(fs_id "$ROOT_FS")"
  for name in node_modules coverage; do
    tree="$wt/$name"
    if [ -L "$tree" ]; then DERIVED_REASON="$name is a link"; return 1; fi
    [ -d "$tree" ] || continue
    if rmd_dependency_seed_risk "$tree" >/dev/null; then DERIVED_REASON="$name is a dependency seed"; return 1; fi
    if [ "$(fs_id "$tree")" != "$root_fs" ]; then DERIVED_REASON="$name is on another filesystem"; return 1; fi
  done
  if ! retirement_payload_safe "$wt"; then DERIVED_REASON="nested repository or bundle found, or payload scan failed"; return 1; fi
  derived_links_snapshot
  # rmd_dependency_seed_risk knows seed markers only, not a plain folder another tree borrows by link.
  local HELD_SEED_LINKS="$DERIVED_LINKS" HELD_SEED_LINKS_DENIED="$DERIVED_LINKS_DENIED" HELD_SEED_LINKS_OK="$DERIVED_LINKS_OK"
  if ! held_unit_unreferenced "$wt" derived; then DERIVED_REASON="$SCRATCH_REASON"; return 1; fi
}
# One derived tree, judged by sweep_worktree. With the switch off, in its dry-run form with nothing counted as freed.
judge_derived_worktree() {
  if [ "$DERIVED_ACT" != 1 ]; then local DRY_RUN=1 DERIVED_REPORT=1 PRUNED_COUNT=0 PRUNED_BYTES=0; fi
  DERIVED_TREE=1; sweep_worktree "$1"; DERIVED_TREE=0
}
sweep_derived_worktrees() {
  local wt roots
  derive_worktrees
  roots="$(for wt in ${DERIVED_TREES[@]+"${DERIVED_TREES[@]}"}; do printf '%s\n' "${wt%/*}"; done |
    awk '!seen[$0]++ { out = out (out == "" ? "" : ", ") $0 } END { print out }')"
  log "derived-worktrees: ${#DERIVED_TREES[@]} tree(s) under ${roots:-none} from $DERIVED_SOURCES checkout(s)"
  for wt in ${DERIVED_TREES[@]+"${DERIVED_TREES[@]}"}; do judge_derived_worktree "$wt"; done
}
# ── W1-T14972: regenerable caches ──
# Each class is removed only when its owner's own proof says it is unused, and only once idle past the window:
#   review folders   governed-app-review-* under an instance tmp folder, judged as a scratch unit (repositories in
#                    it must be clean and published, and nothing may hold or borrow it);
#   coverage caches  each REGEN_COVERAGE_PATHS entry, while no live coverage lock names it;
#   seed variants    a dependencies-* store beside the account's current one, when no recorded checkout's seed
#                    marker names it (nor is a record unverifiable) and no link points into it;
#   serve folders    an entry of a serve generations folder other than its two slots, a and b. A Git worktree
#                    entry is judged as a scratch unit (clean and published), read through the running container's
#                    mounts when its gitdir pointer names a container path;
#   slot caches      the compile cache test runs share beside the slot records (src/lib/test-slot.ts): each file not
#                    written for RETAIN_DAYS, then each Node version's folder once it is empty. The cache stays.
# INVARIANT the-live-member-is-kept: the current seed store, serve's slots a and b (its current and previous
# generations) and a cache under a held lock are never removed.
expand_roots() {   # expand_roots <colon list>: each entry, globs expanded to the folders that exist
  local entry path
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    case "$entry" in
      *[*?[]*) for path in $entry; do [ -d "$path" ] && [ ! -L "$path" ] && printf '%s\n' "$path"; done ;;
      *) [ -d "$entry" ] && [ ! -L "$entry" ] && printf '%s\n' "$entry" ;;
    esac
  done < <(printf '%s\n' "$1" | tr ':' '\n') | awk 'NF && !seen[$0]++'
}
# seed_variant_unreferenced <store>: judged as the owner's consumerReferencesSeed (src/lib/dependency-seeds.ts) does.
# A consumer record references the store only while its checkout's node_modules seed marker names a generation of
# this store; a recorded checkout that still exists but now points at another store does not. Fails with
# SCRATCH_REASON when a marker names this store, or a record, its mount namespace or a marker cannot be verified.
seed_variant_unreferenced() {
  local store="${1%/}" rec checkout ns here recs marker named real_store real_named
  here="$(readlink /proc/self/ns/mnt 2>/dev/null)" || here="host"
  real_store="$(cd -P -- "$store" 2>/dev/null && pwd -P)" || real_store="$store"
  recs="$(find "$store" -mindepth 3 -maxdepth 3 -path '*/consumers/*.json' -type f 2>/dev/null)" ||
    { SCRATCH_REASON="consumer registry scan failed (unknown)"; return 1; }
  while IFS= read -r rec; do
    [ -n "$rec" ] || continue
    checkout="$(sed -n 's/.*"checkout":"\([^"]*\)".*/\1/p' -- "$rec" 2>/dev/null)"
    ns="$(sed -n 's/.*"mountNamespace":"\([^"]*\)".*/\1/p' -- "$rec" 2>/dev/null)"
    case "$checkout" in /*) ;; *) SCRATCH_REASON="consumer record $rec unreadable"; return 1 ;; esac
    # A record from before namespaces were recorded is read from the host only for a macOS host path (legacyHostNamespace).
    [ -n "$ns" ] || case "$here:$checkout" in host:/Users/*|host:/private/*|host:/var/folders/*|host:/tmp/*) ns=host ;; esac
    if [ "$ns" != "$here" ]; then SCRATCH_REASON="consumer $checkout in mount namespace ${ns:-unrecorded}"; return 1; fi
    marker="$checkout/node_modules/.rmd-dependency-seed.json"
    if [ -e "$marker" ] || [ -L "$marker" ]; then
      named="$(tr -d '\n' < "$marker" 2>/dev/null | sed -n 's/.*"seed"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
      [ -n "$named" ] || { SCRATCH_REASON="consumer checkout $checkout has an unreadable seed marker"; return 1; }
      real_named="$(cd -P -- "$named" 2>/dev/null && pwd -P)" || real_named="$named"
      case "$named" in "$store"|"$store"/*) SCRATCH_REASON="consumer checkout $checkout links to this store ($named)"; return 1 ;; esac
      case "$real_named" in "$real_store"|"$real_store"/*) SCRATCH_REASON="consumer checkout $checkout links to this store ($named)"; return 1 ;; esac
    elif { [ -e "$checkout" ] && [ ! -d "$checkout" ]; } || { [ -e "$checkout/node_modules" ] && [ ! -d "$checkout/node_modules" ]; }; then
      # The owner reads only a missing marker as "no reference"; any other read failure is unverified.
      SCRATCH_REASON="consumer checkout $checkout has no readable node_modules (unverified)"; return 1
    fi
  done <<< "$recs"
  return 0
}
regen_remove() {   # regen_remove <path> <class> <why>: the shared idle, open and mount checks, then removal
  local summary_class="$2" summary_path="$1"
  local p="$1" class="$2" why="$3" bytes mount
  is_idle "$p"; case "$?" in
    0) ;;
    1) log "KEEP $p: $class written within $(fmt_minutes "$IDLE_MINUTES")"; return ;;
    *) log "KEEP $p: $class activity probe failed (unknown)"; return ;;
  esac
  if is_open "$p"; then log "KEEP $p: $class held open by a process"; return; fi
  if [ "$DOCKER_OK" != 1 ]; then log "KEEP $p: $class mounted by a container or mounts unread"; return; fi
  # These entries live below bind-mounted owner roots (instance tmp and serve-gens). A
  # mount of that enclosing root does not make every idle child a mount of its own.
  # Keep the entry itself and any mount nested below it; let its owner-specific idle and
  # pointer checks judge ordinary descendants.
  while IFS= read -r mount; do
    [ -n "$mount" ] || continue
    case "$mount" in "$p"|"$p"/*) log "KEEP $p: $class mounted by a container"; return ;; esac
  done <<< "$DOCKER_MOUNTS"
  if [ "${DOCKER_IDENTITIES:-|}" != "|" ]; then
    case "$p" in /*) ;; *) log "KEEP $p: $class Docker mount path is not absolute (fail closed)"; return ;; esac
    local candidate_identity
    if ! candidate_identity="$(container_path_identity "$p")"; then
      log "KEEP $p: $class Docker mount identity unreadable ($candidate_identity)"; return
    fi
    case "$DOCKER_IDENTITIES" in
      *"|$candidate_identity|"*) log "KEEP $p: $class running container mount through filesystem identity"; return ;;
    esac
  fi
  bytes="$(du_bytes "$p")"
  log "REMOVE $p: $why (${bytes:-unknown} bytes)"
  if [ "$class" = seed-variant ]; then
    # Seed generations are deliberately read-only. The service user owns its store,
    # so restore owner write bits only after the variant has passed every unused check.
    if ! act chmod -R u+w -- "$p" 2>/dev/null; then
      log "KEEP $p: seed variant permissions could not be made writable"; return
    fi
  fi
  act rm -rf -- "$p" && tally "$class ${p%/*}" "$bytes"
}
# Test runs write one file per module version here, and a new Node version starts a new folder. The disk may be mounted
# without read times, so age is the last write. Node reads an entry and closes it, and compiles again when one is gone,
# so a running test needs no open-file check.
prune_slot_compile_cache() {   # prune_slot_compile_cache <cache folder>
  local summary_class=slot-compile-cache summary_path="$1"
  local dir="$1" minutes=$(( RETAIN_DAYS * 1440 )) stats count bytes
  if ! stats="$(find "$dir" -xdev -mindepth 2 -maxdepth 2 -path "$dir/v[0-9]*" -type f -mmin "+$minutes" -exec du -k {} + 2>/dev/null \
       | awk '{ n++; kb += $1 } END { printf "%d %.0f", n, kb * 1024 }')"; then
    log "KEEP $dir: slot compile cache scan failed (unknown)"; return
  fi
  count="${stats%% *}"; bytes="${stats##* }"
  if [ "$count" -gt 0 ]; then
    log "PRUNE $dir: ${bytes} bytes, ${count} compile cache files not written for $RETAIN_DAYS days"
    act find "$dir" -xdev -mindepth 2 -maxdepth 2 -path "$dir/v[0-9]*" -type f -mmin "+$minutes" -delete &&
      tally "slot-compile-cache $dir" "$bytes" "$dir" partial
  fi
  # Emptying a folder makes it look new, so a version's folder goes on a later pass, once it has stayed empty as long.
  if [ -n "$(find "$dir" -xdev -mindepth 1 -maxdepth 1 -name 'v[0-9]*' -type d -empty -mmin "+$minutes" -print -quit 2>/dev/null)" ]; then
    act find "$dir" -xdev -mindepth 1 -maxdepth 1 -name 'v[0-9]*' -type d -empty -mmin "+$minutes" -delete
  fi
}
is_regenerable_entry_mount() {
  local p="$1" mount identity
  [ "$DOCKER_OK" = 1 ] || return 0
  while IFS= read -r mount; do
    [ -n "$mount" ] || continue
    case "$mount" in "$p"|"$p"/*) DOCKER_PATH_REASON="running container mount"; return 0 ;; esac
  done <<< "$DOCKER_MOUNTS"
  [ "${DOCKER_IDENTITIES:-|}" != "|" ] || return 1
  if ! identity="$(container_path_identity "$p")"; then
    DOCKER_PATH_REASON="Docker mount identity unreadable: $identity (fail closed)"; return 0
  fi
  case "$DOCKER_IDENTITIES" in *"|$identity|"*) DOCKER_PATH_REASON="running container mount through filesystem identity"; return 0 ;; esac
  return 1
}
sweep_regenerable_caches() {
  local summary_class=regenerable-cache summary_path=""
  local root unit p current name
  while IFS= read -r root; do
    for unit in "$root"/governed-app-review-*; do
      [ -d "$unit" ] && [ ! -L "$unit" ] || continue
      sweep_scratch_unit "$unit" regenerable-entry
    done
  done < <(expand_roots "$REVIEW_TMP_ROOTS")
  while IFS= read -r p; do
    [ -e "$p" ] && [ ! -L "$p" ] || continue
    if ! coverage_lock_free "$p"; then summary_path="$p" log "KEEP $p: coverage cache; $LOCK_REASON"; continue; fi
    regen_remove "$p" coverage-cache "coverage cache idle past the window, no lock held"
  done < <(printf '%s\n' "$REGEN_COVERAGE_PATHS" | tr ':' '\n' | awk 'NF && !seen[$0]++')
  if [ -n "$SEED_VARIANT_PARENT" ] && [ -d "$SEED_VARIANT_PARENT" ]; then
    # The current store: the account's configured root (dependency-seeds.json), the override, or the default name.
    # A config file that cannot be read leaves every variant in place.
    local cfg="$CLEAN_HOME/.config/remudero/dependency-seeds.json" configured="" cfg_ok=1 seed_override="${RMD_DEPENDENCY_SEED_ROOT-}"
    if [ -e "$cfg" ]; then
      configured="$(tr -d '\n' < "$cfg" 2>/dev/null | sed -n 's/.*"root"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')" || cfg_ok=0
      [ -r "$cfg" ] || cfg_ok=0
    fi
    current=" ${SEED_VARIANT_PARENT%/}/dependencies ${configured%/} ${seed_override%/} "
    for p in "$SEED_VARIANT_PARENT"/dependencies-*; do
      summary_path="$p"
      [ -d "$p" ] && [ ! -L "$p" ] || continue
      case "$current" in *" $p "*) log "KEEP $p: the current dependency seed store"; continue ;; esac
      [ "$cfg_ok" = 1 ] || { log "KEEP $p: seed variant; $cfg is unreadable"; continue; }
      [ -f "$p/.rmd-dependency-seed-root.json" ] || { log "KEEP $p: not a dependency seed store"; continue; }
      if ! seed_variant_unreferenced "$p"; then log "KEEP $p: seed variant; $SCRATCH_REASON"; continue; fi
      [ "$HELD_LINKS_TAKEN" = 1 ] || { held_seed_links; HELD_LINKS_TAKEN=1; }
      if ! held_unit_unreferenced "$p" seed; then log "KEEP $p: seed variant; $SCRATCH_REASON"; continue; fi
      regen_remove "$p" seed-variant "seed variant that is not the current store and that nothing uses"
    done
  fi
  while IFS= read -r root; do
    for p in "$root"/* "$root"/.[!.]* "$root"/..?*; do
      [ -d "$p" ] && [ ! -L "$p" ] || continue
      name="${p##*/}"
      case "$name" in a|b) continue ;; esac   # serve's two slots: its current and previous generations
      if [ -e "$p/.git" ] || [ -L "$p/.git" ]; then sweep_serve_git_entry "$p"; continue; fi
      regen_remove "$p" serve-folder "serve generations folder entry neither slot names"
    done
  done < <(expand_roots "$SERVE_GENS_ROOTS")
  while IFS= read -r p; do prune_slot_compile_cache "$p"; done < <(expand_roots "$SLOT_COMPILE_CACHES")
}
# sweep_serve_git_entry <entry>: a serve generations entry that is a Git worktree. The serve container's mount of the
# generations root does not hold its children (regenerable-entry); every publication check still applies. A
# generation made inside the container (serve-slots.ts) records container paths in both Git pointers: they are read
# through the running container's mount table, never rewritten, and the entry is kept when they cannot be mapped.
REGEN_CONTAINER_GITDIR=""
sweep_serve_git_entry() {
  local summary_class=sweep summary_path="$1"
  local p="$1" raw translated admin entries
  if rgit "$p" rev-parse --absolute-git-dir >/dev/null 2>&1; then sweep_scratch_unit "$p" regenerable-entry; return; fi
  raw="$(sed -n '1s/^gitdir: //p' -- "$p/.git" 2>/dev/null)"
  if [ "$DOCKER_OK" != 1 ] || ! translated="$(DRY_RUN=1 translate_shadowed_worktree_gitdir "$p")"; then
    log "KEEP $p: serve generation; its Git metadata is not readable from the host (${raw:-no gitdir pointer})"; return
  fi
  admin="$(printf '%s\n' "$translated" | sed -n '3p')"
  case "$admin" in */worktrees/?*) ;; *) log "KEEP $p: serve generation; mapped Git metadata $admin is not a worktree record"; return ;; esac
  # The mapping covers this one worktree, so the unit may hold no other repository.
  if ! entries="$(find "$p" -name node_modules -prune -o -name .git -prune -print 2>/dev/null)" || [ "$entries" != "$p/.git" ]; then
    log "KEEP $p: serve generation; holds another repository, or its scan failed"; return
  fi
  if ! bare_repository_scan "$p"; then log "KEEP $p: serve generation; holds a bare repository, or its scan failed"; return; fi
  REGEN_CONTAINER_GITDIR="$admin"
  export GIT_DIR="$admin" GIT_WORK_TREE="$p"
  sweep_scratch_unit "$p" regenerable-entry
  unset GIT_DIR GIT_WORK_TREE
  REGEN_CONTAINER_GITDIR=""
  # git worktree remove deletes the tree and its record; host Git cannot find a container-form worktree by its host
  # path, so the record the mapping proved names this tree goes once the tree itself is gone.
  if [ ! -e "$p" ] && [ ! -L "$p" ] && [ -f "$admin/gitdir" ]; then
    log "REMOVE $admin: worktree record of removed serve generation $p"
    act rm -rf -- "$admin"
  fi
}
sweep_live_checkout() {
  local summary_class=sweep
  local checkout="${1%/}" wt child status top
  [ -d "$checkout/.git" ] || [ -f "$checkout/.git" ] || return
  [ ! -L "$checkout" ] && [ ! -L "$checkout/.git" ] || return
  top="$(rgit "$checkout" rev-parse --show-toplevel 2>/dev/null)" || return
  [ "$top" = "$(cd -P -- "$checkout" && pwd -P)" ] || return
  for wt in "$checkout"/* "$checkout"/.[!.]* "$checkout"/..?*; do
    [ -d "$wt/.git" ] && [ ! -L "$wt" ] && [ ! -L "$wt/.git" ] || continue
    child="${wt##*/}"
    rgit "$checkout" ls-files --error-unmatch -- "$child/" >/dev/null 2>&1; status=$?
    [ "$status" = 1 ] || continue
    rgit "$checkout" ls-files --error-unmatch -- "$child" >/dev/null 2>&1; status=$?
    # Only Git's explicit no-match is a candidate; errors and tracked paths stay untouched.
    [ "$status" = 1 ] || continue
    if is_protected_worktree "$wt"; then summary_path="$wt" log "KEEP $wt: protected by janitor configuration"
    else sweep_worktree "$wt"; fi
  done
}

# ── rule 4 ──
fs_id() {
  if [ -n "$FSID_CMD" ]; then $FSID_CMD "$1"
  else stat -c %d "$1" 2>/dev/null || stat -f %d "$1" 2>/dev/null; fi
}

# Render the placement guard's dev_t as major:minor without changing its comparisons.
fleet_device_id() {
  local dev
  dev="$(fs_id "$1" 2>/dev/null)" || dev=""
  case "$dev" in
    '') printf unknown ;;
    *[!0-9]*) printf '%s' "$dev" ;;
    *)
      if [[ "$OSTYPE" = darwin* ]]; then
        printf '%s:%s' "$(( (dev >> 24) & 255 ))" "$(( dev & 16777215 ))"
      else
        printf '%s:%s' "$(( ((dev >> 8) & 4095) | ((dev >> 32) & ~4095) ))" "$(( (dev & 255) | ((dev >> 12) & ~255) ))"
      fi ;;
  esac
}
log_fleet_transcripts() {
  local mode=off archive_dev=none probe
  if [ -n "$CLAUDE_FLEET_ARCHIVE_ROOT" ]; then
    mode=archive
    probe="$CLAUDE_FLEET_ARCHIVE_ROOT"
    while [ ! -e "$probe" ] && [ "$probe" != / ] && [ "$probe" != . ]; do probe="$(dirname "$probe")"; done
    archive_dev="$(fleet_device_id "$probe")"
  elif [ "$CLAUDE_FLEET_TRANSCRIPT_DAYS" -gt 0 ]; then mode=delete; fi
  log "rmd-host-cleanup: fleet-transcripts mode=$mode transcript_days=$CLAUDE_FLEET_TRANSCRIPT_DAYS store_dev=$(fleet_device_id "$CLAUDE_FLEET_STORE") archive_dev=$archive_dev state_dev=$(fleet_device_id "$STATE_DISK") scratch_dev=$(fleet_device_id "$SCRATCH_DISK")"
}

DOCKER_OK=1
DOCKER_MOUNTS=""
DOCKER_IDS=""
DOCKER_FAIL_NOTE="(fail closed)"
DOCKER_READ_FAILURE=""
# Prints <device>:<inode>. A failed read prints its error text instead, on one line, and returns 1.
container_path_identity() {
  local err
  if [ -e "$1" ]; then
    stat -Lc '%d:%i' -- "$1" 2>/dev/null || stat -Lf '%d:%i' -- "$1" 2>/dev/null && return 0
  fi
  if [ -L "$1" ] && [ ! -e "$1" ]; then
    printf '%s\n' "stat: $1: No such file or directory"
    return 1
  fi
  err="$(stat -L -- "$1" 2>&1 >/dev/null)"; err="${err//$'\n'/ }"
  printf '%s\n' "${err:-cannot read $1}"
  return 1
}
docker_container_name() {
  local name
  name="$($DOCKER_CMD inspect --format '{{.Name}}' "$1" 2>/dev/null | head -n 1)"
  name="${name#/}"; printf '%s\n' "${name:-$1}"
}
# One list of the running containers and the identity of every mount source. Status 2 means a
# mount source could not be read; DOCKER_READ_FAILURE then names the container, source and error.
snapshot_docker_once() {
  local ids id mounts mount identity all="" identities="|"
  if ! ids="$($DOCKER_CMD ps -q 2>/dev/null)"; then return 1; fi
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    if ! mounts="$($DOCKER_CMD inspect --format '{{range .Mounts}}{{println .Source}}{{end}}' "$id" 2>/dev/null)"; then
      return 1
    fi
    all="$(printf '%s\n%s' "$all" "$mounts")"
    while IFS= read -r mount; do
      [ -n "$mount" ] || continue
      if ! identity="$(container_path_identity "$mount")"; then
        DOCKER_READ_FAILURE="container=$(docker_container_name "$id") source=$mount read=$identity"; return 2
      fi
      case "$identities" in *"|$identity|"*) ;; *) identities="$identities$identity|" ;; esac
    done <<< "$mounts"
  done <<< "$ids"
  DOCKER_IDS="$ids"; DOCKER_IDENTITIES="$identities"
  DOCKER_MOUNTS="$(printf '%s\n%s' "$DOCKER_MOUNTS" "$all")"
}
# W1-T12269. A container can end between the list and the read of its mount source, so a failed
# read takes the list again, once, and uses that second list. If it fails too, the pass holds
# every candidate and says why once (HOLD ALL); each held candidate refers to that line.
snapshot_docker() {
  local status
  [ "$DOCKER_OK" = 1 ] || return 0
  DOCKER_IDENTITIES="|"; DOCKER_PATH_REASON="Docker mount snapshot failed"
  snapshot_docker_once; status=$?
  if [ "$status" = 2 ]; then
    log "RE-READ Docker mounts: Docker mount identity unreadable: $DOCKER_READ_FAILURE"
    DOCKER_IDENTITIES="|"; snapshot_docker_once; status=$?
  fi
  case "$status" in
    0) ;;
    2) DOCKER_OK=0; DOCKER_PATH_REASON="Docker mount identity unreadable"; DOCKER_FAIL_NOTE="(see HOLD ALL)"
       log "HOLD ALL: Docker mount identity unreadable: $DOCKER_READ_FAILURE" ;;
    *) DOCKER_OK=0 ;;
  esac
}

# The installer ships this file on its own. Speak host-recycle-lock.sh's mkdir/holder protocol
# here too; never reclaim another holder. A root pass uses the installed script owner's home.
prune_fleet_docker() (
  local recycle_home="$CLEAN_HOME" lock units files file launcher text names="" ids id row name state image
  local containers="" images="" rows repo created stamp reason used="|" previous="" rank=0 owned=0
  if [ "$DOCKER_OK" != 1 ]; then log "KEEP fleet Docker: Docker probe failed (fail closed)"; return; fi
  if [ "$RUN_UID" = 0 ] && [ "$CLEAN_HOME" = "${HOME:-/}" ]; then
    recycle_home="$(dirname "$SEED_GUARD_DIR")"
    # The installed copy lives directly in the service user's home, unlike deploy/ in a checkout.
    if [ "${SEED_GUARD_DIR##*/}" != deploy ]; then recycle_home="$SEED_GUARD_DIR"; fi
  fi
  lock="${RMD_RECYCLE_HOST_LOCK:-$recycle_home/.local/state/remudero/recycle-container.lock}"
  if [ "$DRY_RUN" = 1 ]; then
    if [ -e "$lock" ] || [ -L "$lock" ]; then log "KEEP fleet Docker: recycle lock present ($lock)"; return; fi
  else
    if ! mkdir -p -- "$(dirname "$lock")" || ! mkdir -- "$lock" 2>/dev/null; then
      log "KEEP fleet Docker: recycle lock unavailable ($lock)"; return
    fi
    owned=1
    trap 'if [ "$owned" = 1 ]; then rm -f -- "$lock/holder"; rmdir -- "$lock"; fi' EXIT
    if ! printf '%s host-janitor\n' "$$" > "$lock/holder"; then
      log "KEEP fleet Docker: recycle holder unwritable ($lock)"; return
    fi
  fi

  # Units name either a container directly or the installer's generated launcher. Read only
  # container-name tokens from those files; never evaluate a unit or a launcher as shell code.
  for units in "${RMD_UNIT_DIR:-${ROOT_FS%/}/etc/systemd/system}" "${ROOT_FS%/}/run/systemd/system" \
      "${ROOT_FS%/}/usr/lib/systemd/system" "${ROOT_FS%/}/lib/systemd/system" "$CLEAN_HOME/.config/systemd/user"; do
    [ -d "$units" ] || continue
    files="$(find "$units" -maxdepth 3 \( -name '*.service' -o -name '*.conf' \) -print 2>/dev/null)" || {
      log "KEEP fleet Docker: unit inventory unreadable ($units)"; return;
    }
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      text="$(cat -- "$file" 2>/dev/null)" || { log "KEEP fleet Docker: unit unreadable ($file)"; return; }
      names+=$'\n'"$(printf '%s\n' "$text" | grep -oE 'remudero-[a-zA-Z0-9_.-]+' || true)"
      while IFS= read -r launcher; do
        [ -n "$launcher" ] || continue
        # Most units launch a binary; only scripts can supply an indirect container name.
        if [ -f "$launcher" ] && [ -r "$launcher" ]; then
          [ "$(head -c 2 -- "$launcher")" = '#!' ] || continue
        else
          case "${file##*/}" in rmd-*|remudero-*) log "KEEP fleet Docker: unit launcher unreadable ($launcher)"; return ;; *) continue ;; esac
        fi
        text="$(cat -- "$launcher" 2>/dev/null)" || { log "KEEP fleet Docker: unit launcher unreadable ($launcher)"; return; }
        names+=$'\n'"$(printf '%s\n' "$text" | grep -oE 'remudero-[a-zA-Z0-9_.-]+' || true)"
      done < <(sed -nE 's/^Exec(Start|Stop|Reload)(Pre|Post)?=[-+!:@]*([^[:space:]]+).*$/\3/p' "$file")
    done <<< "$files"
  done

  # Inspect all containers, including non-fleet users of fleet images. Finish every probe before
  # removing anything: a partial snapshot cannot prove that any container or image is unused.
  ids="$($DOCKER_CMD ps -aq --no-trunc 2>/dev/null)" || { log "KEEP fleet Docker: container list probe failed"; return; }
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    row="$($DOCKER_CMD inspect --format '{{.Name}}|{{.State.Status}}|{{.Image}}' "$id" 2>/dev/null)" || {
      log "KEEP fleet Docker: container probe failed ($id)"; return;
    }
    IFS='|' read -r name state image <<< "$row"
    name="${name#/}"
    if [[ ! "$name" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]] || [[ ! "$image" =~ ^sha256:[0-9a-f]{64}$ ]]; then
      log "KEEP fleet Docker: container evidence incomplete ($id)"; return
    fi
    case "$state" in created|exited|dead|running|paused|restarting|removing) ;; *) log "KEEP fleet Docker: unknown container state ($name)"; return ;; esac
    containers+="$id|$name|$state|$image"$'\n'
  done <<< "$ids"
  rows="$($DOCKER_CMD image ls --no-trunc --format '{{.Repository}}|{{.ID}}|{{.CreatedAt}}' 2>/dev/null)" || {
    log "KEEP fleet Docker: image list probe failed"; return;
  }
  while IFS='|' read -r repo image created; do
    [ -n "$repo" ] || continue
    case "${repo##*/}" in remudero|remudero-*) ;; *) continue ;; esac
    # Docker's CreatedAt includes both a numeric offset and an abbreviation ("+0000 UTC").
    # date rejects the duplicate zone; keep the numeric offset, including on the BSD fallback.
    if [[ ! "$image" =~ ^sha256:[0-9a-f]{64}$ ]] || [ -z "$created" ] ||
       ! stamp="$(date -d "${created% *}" +%s 2>/dev/null || date -j -f '%Y-%m-%d %H:%M:%S %z' "${created% *}" +%s 2>/dev/null)"; then
      log "KEEP fleet Docker: image evidence incomplete ($repo $image)"; return
    fi
    images+="$repo|$stamp|$image"$'\n'
  done <<< "$rows"

  while IFS='|' read -r id name state image; do
    [ -n "$id" ] || continue
    reason=""
    case "$name" in
      remudero-*)
        case "$state" in created|exited|dead) ;; *) reason="state=$state" ;; esac
        case "$name" in *-last-booted|*-image-hold) reason="kept rollback or recycle image hold" ;; esac
        if printf '%s\n' "$names" | grep -qxF -- "$name"; then reason="named by unit or launcher"; fi ;;
      *) reason="outside fleet name prefixes" ;;
    esac
    if [ -n "$reason" ]; then
      log "KEEP container $name: $reason image=$image"
    elif [ "$DRY_RUN" = 1 ]; then
      log "DRYRUN would: docker rm $id: name=$name state=$state image=$image; no unit, rollback or recycle hold"
      # Plan image removals after the same successful container removals a real pass would make.
      continue
    elif $DOCKER_CMD rm "$id" >/dev/null 2>&1; then
      log "REMOVE container $name: state=$state image=$image; no unit, rollback or recycle hold"
      continue
    else
      log "KEEP container $name: docker rm refused; state=$state image=$image"
    fi
    used+="$image|"
  done <<< "$containers"

  # Deduplicate tags; keep the newest image and the newest superseded image in each repository.
  # One image can belong to several repositories: any repository's keep protects the shared id.
  local ordered keep="|" candidate="" newer="" held="" rollback_stamp=""
  ordered="$(printf '%s' "$images" | sort -u | sort -t '|' -k1,1 -k2,2nr -k3,3)"
  while IFS='|' read -r repo stamp image; do
    [ -n "$repo" ] || continue
    if [ "$repo" != "$previous" ]; then previous="$repo"; rank=0; newer="$image"; rollback_stamp=""; fi
    reason=""
    case "$used" in *"|$image|"*) reason="used by a running or kept container" ;; esac
    if [ "$rank" -eq 0 ]; then reason="newest image in repository"
    elif [ "$rank" -eq 1 ]; then rollback_stamp="$stamp"; reason="newest superseded image kept for rollback"
    elif [ "$stamp" = "$rollback_stamp" ]; then reason="same creation date as kept rollback"; fi
    rank=$(( rank + 1 ))
    if [ -n "$reason" ]; then
      keep+="$image|"; held+="$repo|$image|$stamp|$reason"$'\n'
    else candidate+="$repo|$image|$stamp|$newer"$'\n'; fi
  done <<< "$ordered"
  while IFS='|' read -r repo image stamp reason; do
    [ -n "$repo" ] && log "KEEP image $repo $image: $reason created=$stamp"
  done <<< "$held"
  local removed="|"
  while IFS='|' read -r repo image stamp newer; do
    [ -n "$repo" ] || continue
    case "$keep" in *"|$image|"*) log "KEEP image $repo $image: retained by another repository created=$stamp"; continue ;; esac
    case "$removed" in *"|$image|"*) continue ;; esac
    if [ "$DRY_RUN" = 1 ]; then
      log "DRYRUN would: docker rmi $image: repository=$repo created=$stamp newer=$newer; no remaining container uses it"
    elif $DOCKER_CMD rmi "$image" >/dev/null 2>&1; then
      log "REMOVE image $repo $image: created=$stamp newer=$newer; no remaining container uses it"
    else log "KEEP image $repo $image: docker rmi refused; created=$stamp newer=$newer"; fi
    removed+="$image|"
  done <<< "$candidate"
)
keep_container_path() {
  local p="$1" summary_path="$1"
  if [ "$DOCKER_OK" != 1 ]; then log "KEEP $p: $DOCKER_PATH_REASON $DOCKER_FAIL_NOTE"; return 0; fi
  if is_docker_mount "$p"; then log "KEEP $p: $DOCKER_PATH_REASON"; return 0; fi
  return 1
}
is_docker_mount() {
  local p="$1" mount cursor identity
  [ "$DOCKER_OK" = 1 ] || return 0
  # W1-T14891: inside a worktree root just proved unreached (every container mount covering it is shadowed by a
  # deeper one), an ancestor mount does not reach the path. The proof is taken again from Docker each time.
  if [ -n "$SHADOWED_UNREACHED" ]; then
    case "$p" in "$SHADOWED_UNREACHED"|"$SHADOWED_UNREACHED"/*)
      container_reaches_root "$SHADOWED_UNREACHED"; [ "$?" = 1 ] && return 1 ;;
    esac
  fi
  DOCKER_PATH_REASON="running container mount"
  while IFS= read -r mount; do
    [ -n "$mount" ] || continue
    case "$mount" in "$p"|"$p"/*) return 0 ;; esac
    case "$p" in "$mount"|"${mount%/}"/*) return 0 ;; esac
  done <<< "$DOCKER_MOUNTS"
  [ "${DOCKER_IDENTITIES:-|}" != "|" ] || return 1
  case "$p" in /*) ;; *) DOCKER_PATH_REASON="Docker mount path is not absolute (fail closed)"; return 0 ;; esac
  cursor="$p"
  while :; do
    if [ -e "$cursor" ] || [ -L "$cursor" ]; then
      # An unread identity never counts as "not a mount": this candidate is held, by name.
      if ! identity="$(container_path_identity "$cursor")"; then
        if [ -L "$cursor" ] && [ ! -e "$cursor" ]; then DOCKER_PATH_REASON="dangling symlink $cursor (read=$identity)"
        else DOCKER_PATH_REASON="Docker mount identity unreadable: path=$cursor read=$identity (fail closed)"; fi
        return 0
      fi
      case "$DOCKER_IDENTITIES" in
        *"|$identity|"*) DOCKER_PATH_REASON="running container mount through filesystem identity"; return 0 ;;
      esac
    fi
    [ "$cursor" = / ] && break
    cursor="${cursor%/*}"; [ -n "$cursor" ] || cursor=/
  done
  return 1
}
# A parent directly under a scratch root is met twice (as a unit, then as a parent): log it once.
PARENTS_LOGGED=":"
keep_parent() {
  case "$PARENTS_LOGGED" in *":$1:"*) return ;; esac
  PARENTS_LOGGED="$PARENTS_LOGGED$1:"
  # The parent stays in place while its children supply their own keep or remove totals.
  summary_skip_keep=1 log "KEEP $1: workspace parent root"
}
# A keep marker whose first line is `keep-until: YYYY-MM-DD` (or JSON "until") lapses after that UTC date.
MARKERS_SEEN="|"; TODAY_UTC="$(date -u +%Y-%m-%d)"
keep_marker() {   # keep_marker <folder> [quiet]: true while its marker is in force
  local m="$1/.rmd-scratch-keep" text until seen=0 mtime
  [ -e "$m" ] || [ -L "$m" ] || return 1
  if [ -L "$m" ] || [ ! -f "$m" ]; then return 0; fi
  text="$(head -c 4096 -- "$m" 2>/dev/null)"
  until="$(printf '%s\n' "$text" | sed -n -E '1s/^keep-until:[[:space:]]*([0-9]{4}-[0-9]{2}-[0-9]{2}).*/\1/p')"
  [ -n "$until" ] || until="$(printf '%s' "$text" | tr '\n' ' ' | sed -n -E 's/.*"until"[[:space:]]*:[[:space:]]*"([0-9]{4}-[0-9]{2}-[0-9]{2})".*/\1/p')"
  [ "${2:-}" = quiet ] && seen=1
  case "$MARKERS_SEEN" in *"|$m|"*) seen=1 ;; *) [ "$seen" = 1 ] || MARKERS_SEEN="$MARKERS_SEEN$m|" ;; esac
  if [ -n "$until" ]; then
    if [[ "$until" < "$TODAY_UTC" ]]; then
      [ "$seen" = 1 ] || log "KEEP-EXPIRED $m: keep-until $until has passed; the folder is judged normally"
      return 1
    fi
    return 0
  fi
  if [ "$seen" = 0 ]; then
    mtime="$(file_sig "$m")"; mtime="${mtime##* }"
    log "MARKER $m: honoured with no machine-readable expiry, $(( ( $(date +%s) - ${mtime:-0} ) / 86400 )) days old"
  fi
  return 0
}
ruling_namespace() {   # true when $1 is, or is inside, a namespace under an operator ruling
  local n
  split_paths "$RULING_NAMESPACES"
  for n in ${SPLIT_PATHS[@]+"${SPLIT_PATHS[@]}"}; do
    n="${n%/}"; [ -n "$n" ] || continue
    case "$1" in "$n"|"$n"/*) return 0 ;; esac
  done
  return 1
}
scratch_guard() {
  local p="$1" protected parent
  case "${p##*/}" in
    swapfile|lost+found|rmd|worktrees|tmp|npm-cache|node-compile-cache|node-v*-linux-x64*|tsx-*|.remudero-coverage|state|docker|containerd)
      log "KEEP $p: protected scratch name"; return 1 ;;
  esac
  if [ -L "$p" ]; then log "KEEP $p: symbolic link"; return 1; fi
  if keep_marker "$p"; then
    log "KEEP $p: scratch keep marker"; return 1
  fi
  if ruling_namespace "$p"; then log "KEEP $p: operator ruling 2026-10-23 (retired only by the service-user pass)"; return 1; fi
  # The preserve-then-retire copies sit on the scratch disk; only retention may expire them.
  case "$PRESERVE_ROOT" in "$p"|"$p"/*) log "KEEP $p: holds the janitor's preserve root $PRESERVE_ROOT"; return 1 ;; esac
  case "$HELD_PRESERVE_ROOT" in "$p"|"$p"/*) log "KEEP $p: holds the janitor's preserve root $HELD_PRESERVE_ROOT"; return 1 ;; esac
  while IFS= read -r parent; do
    [ -n "$parent" ] || continue
    parent="${parent%/}"
    case "$parent" in "$p"|"$p"/*) keep_parent "$p"; return 1 ;; esac
  done < <(printf '%s\n%s\n' "$SCRATCH_PARENTS" "$STATE_PARENTS" | tr ':' '\n')
  if is_protected_worktree "$p"; then log "KEEP $p: protected by janitor configuration"; return 1; fi
  while IFS= read -r protected; do
    [ -n "$protected" ] || continue
    case "$protected" in "$p"/*) log "KEEP $p: protected by janitor configuration"; return 1 ;; esac
    case "$p" in "$protected"/*) log "KEEP $p: protected by janitor configuration"; return 1 ;; esac
  done < <(printf '%s\n' "$PROTECTED_WORKTREE_ROOTS" | tr ':' '\n')
  return 0
}
# W1-T15931: rmd_retirement_git returns 128 for any promisor config on a Git without --no-lazy-fetch (Azure's 2.43),
# so no read can fetch objects. That hold is right; this names it, so a healthy partial clone is not counted as broken
# metadata. A config read touches no objects. The hold itself is unchanged: the caller still holds the unit.
PARTIAL_CLONE_REASON="partial clone: this Git cannot read it without fetching"
partial_clone_held() {
  local repo="$1" top
  [ "${RMD_RETIREMENT_NO_LAZY_FETCH:-0}" != 1 ] || return 1
  top=$(cd -P -- "$repo" 2>/dev/null && pwd -P) || return 1
  [ -n "$(git -c safe.directory="$top" -C "$repo" config --get-regexp '^(extensions\.partialclone|remote\..*\.promisor)$' 2>/dev/null)" ]
}
scratch_repo_check() {
  local repo="$1" gitdir status
  if [ -L "$repo/.git" ]; then SCRATCH_REASON="Git metadata has an unexpected type"; return 1; fi
  if ! gitdir="$(rgit "$repo" rev-parse --absolute-git-dir 2>/dev/null)" || [ ! -d "$gitdir" ]; then
    SCRATCH_REASON="Git metadata is unreadable or missing"; return 1
  fi
  if [ -f "$gitdir/locked" ]; then SCRATCH_REASON="Git worktree is locked"; return 1; fi
  if ! git_head_idle "$repo"; then SCRATCH_REASON="recent or unverified Git HEAD activity"; return 1; fi
  worktree_clean "$repo"; status=$?
  if [ "$status" != 0 ]; then
    if [ "$status" = 1 ]; then SCRATCH_REASON="uncommitted changes"
    else SCRATCH_REASON="Git status failed (unknown)"; fi
    return 1
  fi
  worktree_ignored_safe "$repo"; status=$?
  if [ "$status" != 0 ]; then
    SCRATCH_REASON="ignored data includes paths beyond node_modules/coverage, or scan failed"; return 1
  fi
  SCRATCH_LIVE_REPOS+=("$repo")
}
scratch_repo_saved() {
  local scope=head
  [ -d "$1/.git" ] && scope=all
  rmd_workspace_published "$1" "$scope" "${2:-0}"
}
archive_scratch_bundle() {
  local f="$1" archive="$WORKTREE_ARCHIVE_ROOT/scratch" probe dest a b digest
  case "$archive" in "$f"|"$f"/*) return 1 ;; esac
  probe="$archive"
  while [ ! -e "$probe" ] && [ "$probe" != / ]; do probe="$(dirname "$probe")"; done
  a="$(fs_id "$probe")"; b="$(fs_id "$f")"
  [ -n "$a" ] && [ -n "$b" ] && [ "$a" != "$b" ] || return 1
  digest="$(cksum < "$f")" || return 1
  digest="${digest%% *}"
  dest="$archive/${f##*/}-$digest.bundle"
  log "ARCHIVE $f -> $dest"
  [ "$DRY_RUN" = 1 ] && return 0
  act mkdir -p -- "$archive" || return 1
  [ ! -L "$archive" ] || return 1
  if [ -e "$dest" ]; then cmp -s -- "$f" "$dest" || return 1
  else
    act cp -p -- "$f" "$dest" || return 1
    cmp -s -- "$f" "$dest" || return 1
  fi
  # Leave the original until the enclosing unit's final age/liveness checks.
  # Removing it now would refresh its parent and defeat the six-hour proof.
  return 0
}
# W1-T5547. A unit kept for a REPOSITORY reason (dirty, an ignored path beyond the disposable two,
# unreadable metadata, an unsaved branch or bundle with nowhere safe to go) has already passed the
# idle, lsof and docker-mount checks, so its regenerable trees go even though the unit stays: each
# repository's top-level node_modules/ and coverage/, by exact name, never through a symlink, only
# while Git confirms the tree is ignored and tracks nothing in it, and never one holding a *.bundle
# or a nested .git (the bundle rescue above reads coverage/). A locked worktree is an explicit hold.
PRUNED_COUNT=0
PRUNED_BYTES=0
keep_scratch_for_repo() {
  local p="$1" reason="$2" entries="$3" entry repo name tree found tracked bytes scope
  log "KEEP $p: $reason"
  case "$reason" in
    *not-proven-published*|*publication-unverified*|*Git\ metadata*|*Git\ status\ failed*|*Git\ HEAD\ activity*|*locked*|*lends*|*borrow*) return ;;
  esac
  while IFS= read -r entry; do
    case "$entry" in */.git) repo="${entry%/.git}" ;; *) continue ;; esac
    case "${repo#"$p"}/" in */node_modules/*|*/coverage/*) continue ;; esac
    [ -d "$repo" ] && [ ! -L "$repo" ] && [ ! -L "$entry" ] || continue
    scope="head"; [ -d "$repo/.git" ] && scope="all"
    if ! rmd_workspace_published "$repo" "$scope"; then log "KEEP $repo: $RMD_PUB_REASON; caches retained too"; continue; fi
    for name in node_modules coverage; do
      tree="$repo/$name"
      [ -e "$tree" ] || [ -L "$tree" ] || continue
      if [ -L "$tree" ] || [ ! -d "$tree" ]; then log "KEEP $tree: not a regular directory"; continue; fi
      if ! rgit "$repo" check-ignore -q -- "$name" 2>/dev/null || \
         ! tracked="$(rgit "$repo" ls-files -- "$name" 2>/dev/null)" || [ -n "$tracked" ]; then
        log "KEEP $tree: Git does not confirm it is ignored and untracked"; continue
      fi
      if ! found="$(find "$tree" \( -name .git -o -name '*.bundle' \) -print -quit 2>/dev/null)"; then
        log "KEEP $tree: content scan failed (unknown)"; continue
      fi
      if [ -n "$found" ]; then log "KEEP $tree: holds a bundle or repository ($found)"; continue; fi
      if [ "$DRY_RUN" != 1 ]; then snapshot_open; snapshot_docker; fi
      if ! is_idle "$tree" || is_open "$tree" || [ "$DOCKER_OK" != 1 ] || is_docker_mount "$tree"; then
        log "KEEP $tree: recent, active or unverified cache"; continue
      fi
      bytes="$(du_bytes "$tree")"
      log "PRUNE $tree: ${bytes:-unknown} bytes, unit kept for $reason"
      if act rm -rf -- "$tree"; then
        PRUNED_COUNT=$((PRUNED_COUNT + 1)); PRUNED_BYTES=$((PRUNED_BYTES + ${bytes:-0}))
        tally "prune ${p%/*}" "$bytes" "$tree"
      fi
    done
  done <<< "$entries"
}
# tsx's transpile cache, os.tmpdir()/tsx-<uid>. Measured 2026-10-06: /tmp/tsx-1000 at 2.7 GB on the
# 29 GB root disk (root at 91%). scratch_guard keeps `tsx-*` whole — removing the directory under a
# running build is never right — and nothing pruned INSIDE it. tsx (4.x) writes flat, write-once
# files and treats a missing one as a cache miss (recompile, rewrite), so a stale FILE is safely
# disposable while the directory stays. Only regular files older than TSX_MAX_AGE_MINUTES go, then
# empty subdirectories equally old (never the cache directory itself). find runs with -P (the
# default: no symlink is followed, and -type f never matches one) and -xdev (no other filesystem
# is entered). No per-file lsof check: tsx reads an entry and closes it, and unlinking a file a
# reader still holds frees nothing until it closes — but an lsof that failed still keeps everything.
TSX_PRUNED_COUNT=0
TSX_PRUNED_BYTES=0
prune_tsx_cache() {
  local summary_class=tsx summary_path="$1"
  local dir="$1" minutes stats count bytes
  minutes="$TSX_MAX_AGE_MINUTES"
  keep_container_path "$dir" && return
  if [ -L "$dir" ] || [ ! -d "$dir" ]; then log "KEEP $dir: not a regular directory"; return; fi
  if [ "$OPEN_OK" != 1 ]; then log "KEEP $dir: $OPEN_FAILURE (fail closed)"; return; fi
  if ! stats="$(find "$dir" -xdev -type f -mmin "+$minutes" -exec du -k {} + 2>/dev/null \
       | awk '{ n++; kb += $1 } END { printf "%d %d", n, kb * 1024 }')"; then
    log "KEEP $dir: tsx cache scan failed (unknown)"; return
  fi
  count="${stats%% *}"; bytes="${stats##* }"
  if [ "${count:-0}" -gt 0 ]; then
    log "PRUNE $dir: ${bytes} bytes, ${count} tsx cache files older than $(fmt_minutes "$TSX_MAX_AGE_MINUTES")"
    if act find "$dir" -xdev -type f -mmin "+$minutes" -delete; then
      TSX_PRUNED_COUNT=$((TSX_PRUNED_COUNT + count)); TSX_PRUNED_BYTES=$((TSX_PRUNED_BYTES + bytes))
      tally "tsx $dir" "$bytes" "$dir" partial
    fi
  fi
  if [ -n "$(find "$dir" -xdev -mindepth 1 -type d -empty -mmin "+$minutes" -print -quit 2>/dev/null)" ]; then
    act find "$dir" -xdev -mindepth 1 -depth -type d -empty -mmin "+$minutes" -delete
  fi
  log "KEEP $dir: tsx cache directory (entries newer than $(fmt_minutes "$TSX_MAX_AGE_MINUTES") stay)"
}

# W1-T5634. A unit another unit borrows objects from (objects/info/alternates) is kept: removing it
# left /mnt/scratch/g and h unable to read HEAD. ONE bounded scan per pass, only inside the configured
# roots: find -maxdepth 8 (a unit's repos sit at depth <= 4, as the repository scan below), no link
# followed, node_modules and object fan-out pruned, at most 64 lines read per file. A target outside
# the roots is only tested for existence, never opened. A failed scan keeps every unit it reaches.
ALTERNATES_OK=1
ALTERNATES=""  # "<alternates file><TAB><lexically normalized target>" lines
normalize_path() {
  printf '%s\n' "$1" | awk -F/ '{
    n = 0
    for (i = 1; i <= NF; i++) {
      if ($i == "" || $i == ".") continue
      if ($i == "..") { if (n > 0) n--; continue }
      s[++n] = $i
    }
    out = ""; for (i = 1; i <= n; i++) out = out "/" s[i]
    print (out == "" ? "/" : out)
  }'
}
# W1-T15891: scan_links <find args before the action> leaves SCAN_OUT as "<link><TAB><normalized absolute target>"
# lines. A find with -printf names each target itself; any other find gets readlink per link. Either way ONE awk
# normalizes them all: a fork per link cost the host about 60 s a pass (2,078 links, 2026-12-03 trace).
FIND_PRINTF=""
scan_links() {
  local link target pairs=""
  if [ -z "$FIND_PRINTF" ]; then
    if $FIND_CMD / -maxdepth 0 -printf '' >/dev/null 2>&1 </dev/null; then FIND_PRINTF=1; else FIND_PRINTF=0; fi
  fi
  if [ "$FIND_PRINTF" = 1 ]; then
    scan_find "$@" -printf '%p\t%l\n' || return 1
    pairs="$SCAN_OUT"
  else
    scan_find "$@" -print || return 1
    while IFS= read -r link; do
      [ -n "$link" ] || continue
      target="$(readlink -- "$link" 2>/dev/null)" || continue
      pairs="$pairs$link	$target
"
    done <<< "$SCAN_OUT"
  fi
  SCAN_OUT="$(printf '%s' "$pairs" | awk '{
    i = index($0, "\t"); if (i == 0) next
    link = substr($0, 1, i - 1); t = substr($0, i + 1)
    if (link == "") next
    if (substr(t, 1, 1) != "/") { d = link; sub(/\/[^\/]*$/, "", d); t = d "/" t }
    m = split(t, part, "/"); n = 0
    for (j = 1; j <= m; j++) {
      if (part[j] == "" || part[j] == ".") continue
      if (part[j] == "..") { if (n > 0) n--; continue }
      s[++n] = part[j]
    }
    out = ""; for (j = 1; j <= n; j++) out = out "/" s[j]
    print link "\t" (out == "" ? "/" : out)
  }')"
  [ -z "$SCAN_OUT" ] || SCAN_OUT="$SCAN_OUT
"
}
# links_into <link list> <unit> <unit's physical path>: each listed link outside the unit whose target is inside it,
# in one awk pass rather than a shell loop over every link for every unit.
links_into() {
  printf '%s' "$1" | LINKS_P="$2" LINKS_PP="$3" awk 'BEGIN { p = ENVIRON["LINKS_P"]; pp = ENVIRON["LINKS_PP"] } {
    i = index($0, "\t"); if (i == 0) next
    link = substr($0, 1, i - 1); t = substr($0, i + 1)
    if (link == "" || index(link, p "/") == 1 || index(link, pp "/") == 1) next
    if (t == p || index(t, p "/") == 1 || t == pp || index(t, pp "/") == 1) print link
  }'
}
# find into SCAN_OUT, each refused folder into SCAN_DENIED; only a non-refusal error fails (one foreign folder must not fail all).
scan_find() {
  local out line rc other=0
  SCAN_OUT=""; SCAN_DENIED=""
  out="$(LC_ALL=C $FIND_CMD "$@" 2>&1 </dev/null)"; rc=$?
  while IFS= read -r line; do
    case "$line" in
      "") ;;
      /*) SCAN_OUT="$SCAN_OUT$line
" ;;
      "find: "*": Permission denied")
        line="${line#find: }"; line="${line%: Permission denied}"; line="${line#\'}"; line="${line%\'}"
        SCAN_DENIED="$SCAN_DENIED$line
" ;;
      *) other=1 ;;
    esac
  done <<< "$out"
  [ "$rc" = 0 ] || { [ "$other" = 0 ] && [ -n "$SCAN_DENIED" ]; }
}
denied_inside() {
  local d
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    case "$d" in "$2"|"$2"/*) printf '%s\n' "$d"; return 0 ;; esac
  done <<< "$1"
  return 1
}
ALTERNATES_DENIED=""
snapshot_alternates() {
  local roots root files file lines line target
  roots="$(printf '%s\n%s\n%s\n%s\n%s\n%s\n' "$SCRATCH_ROOTS" "$SCRATCH_PARENTS" "$WORKTREE_ROOTS" "$LIVE_CHECKOUTS" "$PROTECTED_WORKTREE_ROOTS" "$TMP_ROOTS" | tr ':' '\n'
    # The preserve-then-retire phase judges these too, so their borrowers count in a full pass.
    [ "$ONLY_TMP" = 1 ] || printf '%s\n' "$PRESERVE_ROOTS" | tr ':' '\n'
    for root in "$CLEAN_HOME"/*/.claude/worktrees; do [ -d "$root" ] && printf '%s\n' "$root"; done
    state_units)"
  while IFS= read -r root; do
    root="${root%/}"
    [ -n "$root" ] && [ -d "$root" ] && [ ! -L "$root" ] || continue
    if ! scan_find "$root" -maxdepth 8 \( -name node_modules -o -path '*/objects/[0-9a-f][0-9a-f]' \
        -o -path '*/objects/pack' \) -prune -o -type f -path '*/objects/info/alternates' -print; then
      ALTERNATES_OK=0; return
    fi
    files="$SCAN_OUT"; ALTERNATES_DENIED="$ALTERNATES_DENIED$SCAN_DENIED"
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      lines="$(head -n 64 -- "$file" 2>/dev/null)" || { ALTERNATES_OK=0; return; }
      while IFS= read -r line; do
        case "$line" in ""|"#"*) continue ;; /*) target="$line" ;; *) target="${file%/info/alternates}/$line" ;; esac
        ALTERNATES="$ALTERNATES$file	$(normalize_path "$target")
"
      done <<< "$lines"
    done <<< "$files"
  done <<< "$roots"
}
# Sets SCRATCH_REASON and fails when unit $1 must stay: it borrows from a store that is gone, or a
# borrower outside it still names it. A borrower removed earlier in this pass no longer holds it.
lender_check() {
  local p="$1" pp file target borrower borrowers=""
  if [ "$ALTERNATES_OK" != 1 ]; then SCRATCH_REASON="alternates scan failed (unknown)"; return 1; fi
  if file="$(denied_inside "$ALTERNATES_DENIED" "$p")"; then SCRATCH_REASON="alternates scan refused at $file (unknown)"; return 1; fi
  pp="$(cd -P -- "$p" 2>/dev/null && pwd -P)" || pp="$p"
  while IFS='	' read -r file target; do
    [ -n "$file" ] || continue
    case "$file" in
      "$p"/*) [ -d "$target" ] || { SCRATCH_REASON="borrows from missing $target"; return 1; } ;;
      *) case "$target" in
           "$p"|"$p"/*|"$pp"|"$pp"/*)
             [ -f "$file" ] || continue
             borrower="${file%/objects/info/alternates}"; borrower="${borrower%/.git}"
             case ", $borrowers, " in *", $borrower, "*) ;; *) borrowers="$borrowers${borrowers:+, }$borrower" ;; esac ;;
         esac ;;
    esac
  done <<< "$ALTERNATES"
  [ -z "$borrowers" ] || { SCRATCH_REASON="lends objects to $borrowers"; return 1; }
}
# W1-T14971: retire_held_scratch_unit <unit> <bare|broken|seed> <hold reason>. The caller has already proved the
# unit idle for the scratch window, closed and unmounted. A unit idle past HOLD_EXPIRE_DAYS is copied to the preserve
# root (each bare repository as a verified bundle, the rest as a listed tarball, with a MANIFEST), then removed.
# A unit owned in whole or part by another user is reported with its size and never removed.
HELD_LINKS_TAKEN=0; HELD_MARK_TAKEN=0
# held_unit_hosts_nothing <unit>: fails with SCRATCH_REASON when a repository inside the unit registers a linked
# worktree outside it, or when the registrations cannot be read.
# held_outside_borrowers <unit>: fails with SCRATCH_REASON when an alternates file outside the unit points into it.
held_outside_borrowers() {
  local p="$1" pp file target borrower borrowers=""
  if [ "$ALTERNATES_OK" != 1 ]; then SCRATCH_REASON="alternates scan failed (unknown)"; return 1; fi
  pp="$(cd -P -- "$p" 2>/dev/null && pwd -P)" || pp="$p"
  while IFS='	' read -r file target; do
    [ -n "$file" ] || continue
    case "$file" in "$p"/*|"$pp"/*) continue ;; esac
    case "$target" in
      "$p"|"$p"/*|"$pp"|"$pp"/*)
        borrower="${file%/objects/info/alternates}"; borrower="${borrower%/.git}"
        borrowers="$borrowers${borrowers:+, }$borrower" ;;
    esac
  done <<< "$ALTERNATES"
  [ -z "$borrowers" ] || { SCRATCH_REASON="lends objects to $borrowers"; return 1; }
  return 0
}
held_unit_hosts_nothing() {
  local p="$1" pp reg target file gitdir registrations gitfiles
  pp="$(cd -P -- "$p" 2>/dev/null && pwd -P)" || pp="$p"
  scan_find "$p" -path '*/worktrees/*/gitdir' -type f -print || { SCRATCH_REASON="linked worktree scan failed (unknown)"; return 1; }
  registrations="$SCAN_OUT"
  while IFS= read -r reg; do
    [ -n "$reg" ] || continue
    target="$(head -n 1 -- "$reg" 2>/dev/null)" || { SCRATCH_REASON="linked worktree registration unreadable ($reg)"; return 1; }
    target="${target%/.git}"
    case "$target" in "$p"/*) ;; *) SCRATCH_REASON="hosts linked worktree ${target:-$reg} outside the unit"; return 1 ;; esac
  done <<< "$registrations"
  gitfiles="$(find "$p" -type f -name .git -print 2>/dev/null)" || { SCRATCH_REASON="linked worktree scan failed (unknown)"; return 1; }
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    IFS= read -r target < "$file" || { SCRATCH_REASON="linked worktree pointer unreadable ($file)"; return 1; }
    case "$target" in "gitdir: "*) gitdir="${target#gitdir: }" ;; *) continue ;; esac
    case "$gitdir" in /*) ;; *) gitdir="${file%/*}/$gitdir" ;; esac
    gitdir="$(normalize_path "$gitdir")"
    case "$gitdir" in "$p"/*|"$pp"/*) ;; *) SCRATCH_REASON="contains linked worktree ${file%/.git} outside its repository"; return 1 ;; esac
  done <<< "$gitfiles"
  return 0
}
held_gitdir_unreferenced() {
  local p="$1" pp root file line gitdir
  pp="$(cd -P -- "$p" 2>/dev/null && pwd -P)" || pp="$p"
  while IFS= read -r root; do
    root="${root%/}"
    [ -n "$root" ] && [ -d "$root" ] && [ ! -L "$root" ] || continue
    scan_find "$root" -maxdepth 8 -type f -name .git -print || { SCRATCH_REASON="separate Git directory scan failed (unknown)"; return 1; }
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      case "$file" in "$p"/*|"$pp"/*) continue ;; esac
      IFS= read -r line < "$file" || { SCRATCH_REASON="separate Git directory pointer unreadable ($file)"; return 1; }
      case "$line" in "gitdir: "*) gitdir="${line#gitdir: }" ;; *) continue ;; esac
      case "$gitdir" in /*) ;; *) gitdir="${file%/*}/$gitdir" ;; esac
      gitdir="$(normalize_path "$gitdir")"
      case "$gitdir" in "$p"|"$p"/*|"$pp"|"$pp"/*)
        SCRATCH_REASON="separate Git directory used by ${file%/.git}"; return 1 ;;
      esac
    done <<< "$SCAN_OUT"
  done < <({ printf '%s\n' "$SCRATCH_ROOTS" "$SCRATCH_PARENTS" "$WORKTREE_ROOTS" "$LIVE_CHECKOUTS" "$PRESERVE_ROOTS" \
                     "$AGENT_SCRATCH" "$PROTECTED_WORKTREE_ROOTS" "$STATE_PARENTS" "$TMP_ROOTS" | tr ':' '\n'
             for root in "$CLEAN_HOME"/*/.claude/worktrees; do [ -d "$root" ] && printf '%s\n' "$root"; done; } | awk 'NF && !seen[$0]++')
  return 0
}
# W1-T14971: consumers can link into any held unit from inside node_modules (per package, Linux readonly links),
# which snapshot_links prunes. One extra walk of every janitor root, node_modules included, collects those links.
HELD_SEED_LINKS=""; HELD_SEED_LINKS_DENIED=""; HELD_SEED_LINKS_OK=1
held_seed_links() {
  local root
  HELD_SEED_LINKS=""; HELD_SEED_LINKS_DENIED=""; HELD_SEED_LINKS_OK=1
  while IFS= read -r root; do
    root="${root%/}"
    [ -n "$root" ] && [ -d "$root" ] && [ ! -L "$root" ] || continue
    if ! scan_links "$root" -xdev -name .git -prune -o -type l; then
      HELD_SEED_LINKS_OK=0; return
    fi
    HELD_SEED_LINKS="$HELD_SEED_LINKS$SCAN_OUT"
    HELD_SEED_LINKS_DENIED="$HELD_SEED_LINKS_DENIED$SCAN_DENIED"
  done < <({ printf '%s\n' "$SCRATCH_ROOTS" "$SCRATCH_PARENTS" "$WORKTREE_ROOTS" "$LIVE_CHECKOUTS" "$PRESERVE_ROOTS" \
                     "$AGENT_SCRATCH" "$PROTECTED_WORKTREE_ROOTS" "$STATE_PARENTS" | tr ':' '\n'
             for root in "$CLEAN_HOME"/*/.claude/worktrees; do [ -d "$root" ] && printf '%s\n' "$root"; done; } | awk 'NF && !seen[$0]++')
}
held_unit_unreferenced() {   # fails with SCRATCH_REASON when a link outside unit $1 points into it, or the walk failed
  local p="$1" kind="$2" pp link file
  [ "$HELD_SEED_LINKS_OK" = 1 ] || { SCRATCH_REASON="linked consumer scan failed (unknown)"; return 1; }
  pp="$(cd -P -- "$p" 2>/dev/null && pwd -P)" || pp="$p"
  if file="$(denied_inside "$HELD_SEED_LINKS_DENIED" "$p")" || file="$(denied_inside "$HELD_SEED_LINKS_DENIED" "$pp")"; then
    SCRATCH_REASON="linked consumer scan refused inside seed store at $file (unknown)"; return 1
  fi
  link="$(links_into "$HELD_SEED_LINKS" "$p" "$pp" | head -n 1)"
  [ -n "$link" ] || return 0
  if [ "$kind" = seed ]; then SCRATCH_REASON="seed store used by $link"
  else SCRATCH_REASON="held unit linked from $link"; fi
  return 1
}
retire_held_scratch_unit() {
  local summary_class=hold-expired summary_path="$1"
  local p="$1" kind="$2" why="$3" uid bytes found name final work rel bare listed walked
  local -a bares=()
  bytes="$(du_bytes "$p")"
  uid="$(owner_uid "$p")"
  if [ "$uid" != "$RUN_UID" ]; then log "KEEP $p: $why; foreign owner (uid ${uid:-unknown}, ${bytes:-unknown} bytes)"; return; fi
  if ! scan_find "$p" ! -user "$RUN_UID" -print -quit; then log "KEEP $p: $why; ownership scan failed (unknown)"; return; fi
  found="$(printf '%s\n' "$SCAN_OUT" | head -n 1)"
  if [ -n "$found" ]; then log "KEEP $p: $why; foreign owner (holds $found, ${bytes:-unknown} bytes)"; return; fi
  local IDLE_MINUTES=$(( HOLD_EXPIRE_DAYS * 1440 ))
  is_idle "$p"; case "$?" in
    0) ;;
    1) log "KEEP $p: $why (written within $HOLD_EXPIRE_DAYS days)"; return ;;
    *) log "KEEP $p: $why; activity probe failed (unknown)"; return ;;
  esac
  # Every kind: nothing outside the unit may borrow its objects, link into it or be a worktree it hosts.
  if ! lender_check "$p"; then
    case "$SCRATCH_REASON" in "borrows from missing "*) ;; *) log "KEEP $p: $why; $SCRATCH_REASON"; return ;; esac
  fi
  # lender_check stops at the first missing alternate; outside borrowers are checked on their own.
  if ! held_outside_borrowers "$p"; then log "KEEP $p: $why; $SCRATCH_REASON"; return; fi
  [ "$HELD_LINKS_TAKEN" = 1 ] || { snapshot_links; held_seed_links; HELD_LINKS_TAKEN=1; }
  if ! link_lender_check "$p"; then log "KEEP $p: $why; $SCRATCH_REASON"; return; fi
  if ! held_unit_hosts_nothing "$p"; then log "KEEP $p: $why; $SCRATCH_REASON"; return; fi
  if ! held_unit_unreferenced "$p" "$kind"; then log "KEEP $p: $why; $SCRATCH_REASON"; return; fi
  if ! held_gitdir_unreferenced "$p"; then log "KEEP $p: $why; $SCRATCH_REASON"; return; fi
  if [ -L "$PRESERVE_ROOT" ]; then log "KEEP $p: $why; preserve root $PRESERVE_ROOT is a symbolic link"; return; fi
  name="${p#/}"; name="${name//\//__}@$PRESERVE_STAMP"; final="$PRESERVE_ROOT/$name.held"
  if [ "$DRY_RUN" = 1 ]; then
    log "DRYRUN would: preserve then retire $p ($why; ${bytes:-unknown} bytes) to $final"
    tally "hold-expired ${p%/*}" "$bytes"; return
  fi
  if ! mkdir -p -- "$PRESERVE_ROOT" 2>/dev/null || ! chmod 700 "$PRESERVE_ROOT" 2>/dev/null; then log "KEEP $p: $why; cannot create $PRESERVE_ROOT"; return; fi
  [ "$HELD_MARK_TAKEN" = 1 ] || { preserve_root_mark; HELD_MARK_TAKEN=1; }
  if ! preserve_root_has_room; then log "KEEP $p: $why; preserve root $PRESERVE_ROOT is past its watched mark"; return; fi
  if [ -e "$final" ] || [ -L "$final" ]; then log "KEEP $p: $why; preserve copy $final already exists"; return; fi
  work="$PRESERVE_ROOT/.incoming-$name.held"
  mkdir -m 700 -- "$work" 2>/dev/null || { log "KEEP $p: $why; cannot create $work"; return; }
  if [ "$kind" = bare ]; then
    while IFS= read -r bare; do
      [ -n "$bare" ] && bares+=("${bare%/HEAD}")
    done < <(find "$p" \( -name .git -o -name node_modules \) -prune -o -type f -name HEAD -print 2>/dev/null)
    for bare in ${bares[@]+"${bares[@]}"}; do
      [ -d "$bare/objects" ] && [ -d "$bare/refs" ] || continue
      rel="${bare#"$p"}"; rel="${rel#/}"
      if [ -z "$(git --git-dir="$bare" for-each-ref --count=1 2>/dev/null)" ] || [ -f "$bare/shallow" ]; then
        # No refs or a shallow history: a bundle would not restore it, so the repository stays in the tarball.
        printf 'bare repository tarred whole (no refs or shallow): %s\n' "$bare" >> "$work/MANIFEST.txt"
        continue
      fi
      if :; then
        if ! git --git-dir="$bare" bundle create "$work/${rel//\//__}${rel:+.}all.bundle" --all >/dev/null 2>&1 </dev/null ||
           ! git clone --quiet --bare -- "$work/${rel//\//__}${rel:+.}all.bundle" "$work/.verify-clone" >/dev/null 2>&1 </dev/null; then
          rm -rf -- "$work"; log "KEEP $p: $why; bundle of $bare did not verify"; return
        fi
        rm -rf -- "$work/.verify-clone"
      fi
      printf 'bare repository: %s\n' "$bare" >> "$work/MANIFEST.txt"
    done
  fi
  # The bundle preserves refs and history; the tar also preserves worktrees and other files in a
  # bare unit, including uncommitted changes that a bundle cannot contain.
  if ! ( cd -- "${p%/*}" && tar -czf "$work/unit.tar.gz" -- "${p##*/}" ) </dev/null >/dev/null 2>&1; then
    rm -rf -- "$work"; log "KEEP $p: $why; tarball failed"; return
  fi
  if ! listed="$(tar -tzf "$work/unit.tar.gz" 2>/dev/null | wc -l | tr -d ' ')"; then
    rm -rf -- "$work"; log "KEEP $p: $why; tarball unreadable"; return
  else
    walked="$(find "$p" 2>/dev/null | wc -l | tr -d ' ')"
    if [ "$listed" != "$walked" ]; then rm -rf -- "$work"; log "KEEP $p: $why; tarball lists $listed entries, the folder holds $walked"; return; fi
  fi
  {
    printf 'Preserved by the Azure host janitor (deploy/rmd-host-cleanup.sh, W1-T14971 hold expiry).\n'
    printf 'path:   %s\nkind:   %s\nhold:   %s\nbytes:  %s\npreserved_at: %s\n' "$p" "$kind" "$why" "${bytes:-unknown}" "$PRESERVE_STAMP"
    printf 'expires: %s days after preservation (operator ruling 2026-10-23)\n\nRestore:\n' "$RETAIN_DAYS"
    printf '  tar -xzf %s/unit.tar.gz -C %s\n' "$final" "${p%/*}"
    printf '  git clone --bare <bundle> <dir>   # for each *.bundle listed above\n'
  } >> "$work/MANIFEST.txt" || { rm -rf -- "$work"; log "KEEP $p: $why; manifest write failed"; return; }
  mv -- "$work" "$final" || { rm -rf -- "$work"; log "KEEP $p: $why; preserve move failed"; return; }
  log "PRESERVE $p: copied to $final"
  snapshot_open; snapshot_docker
  local IDLE_MINUTES=$(( HOLD_EXPIRE_DAYS * 1440 ))
  if ! is_idle "$p" || is_open "$p" || [ "$DOCKER_OK" != 1 ] || is_docker_mount "$p"; then
    log "KEEP $p: changed or active before retire (copy kept: $final)"; return
  fi
  if ! audit_writable; then log "KEEP $p: audit log unwritable ($AUDIT_LOG; copy kept: $final)"; return; fi
  log "REMOVE $p: $why expired after $HOLD_EXPIRE_DAYS idle days; preserved then retired (${bytes:-unknown} bytes; copy: $final)"
  act rm -rf -- "$p" && tally "hold-expired ${p%/*}" "$bytes"
}
tally_scratch_partial_reclaim() {
  local p="$1" before="$2" after
  [ -n "$before" ] || return 0
  after="$(du_bytes "$p")" || return 0
  [ -n "$after" ] && [ "$before" -gt "$after" ] || return 0
  tally "sweep ${p%/*}" "$(( before - after ))" "$p" partial
}
sweep_scratch_unit() {
  local summary_class=sweep summary_path="$1"
  local p="$1" mount_policy="${2:-all}" status entries entry repo head bundles bytes seed_reason gitdir hosted wt_root
  local measured_bytes=""
  local IDLE_MINUTES="$SCRATCH_IDLE_MINUTES" SCRATCH_REASON=""
  # Empty when the unit holds no repository: healthy, and it still passes every check below.
  # ${a[@]+...} because Bash before 4.4 calls an empty array unbound under `set -u` (W1-T6594).
  local -a SCRATCH_LIVE_REPOS=()
  if wt_root="$(worktree_root_of "$p")"; then
    [ "$wt_root" != "${p%/}" ] || log "KEEP $p: worktree root; the worktree rules judge its children"
    return
  fi
  scratch_guard "$p" || return
  if wt_root="$(worktree_root_inside "$p")"; then log "KEEP $p: holds worktree root $wt_root"; return; fi
  is_worktree_idle "$p"; status=$?
  case "$status" in
    0) ;;
    1) log "KEEP $p: written within ${IDLE_MINUTES} min"; return ;;
    *) log "KEEP $p: activity probe failed (unknown)"; return ;;
  esac
  seed_reason=""; seed_reason=$(rmd_dependency_seed_risk "$p") || seed_reason=""
  case "$seed_reason" in ""|contains*) ;; *) log "KEEP $p: $seed_reason"; return ;; esac
  if is_open "$p"; then log "KEEP $p: held open by a process"; return; fi
  if [ "$DOCKER_OK" != 1 ]; then log "KEEP $p: docker probe failed (unknown)"; return; fi
  if [ "$mount_policy" = regenerable-entry ]; then
    if is_regenerable_entry_mount "$p"; then log "KEEP $p: $DOCKER_PATH_REASON"; return; fi
  elif is_docker_mount "$p"; then log "KEEP $p: $DOCKER_PATH_REASON"; return; fi
  if [ -n "$seed_reason" ]; then retire_held_scratch_unit "$p" seed "$seed_reason"; return; fi
  if [ -d "$p" ]; then
    bare_repository_scan "$p"; status=$?
    case "$status" in
      1) retire_held_scratch_unit "$p" bare "bare repository; Git history retained"; return ;;
      2) log "KEEP $p: repository scan failed (unknown)"; return ;;
    esac
  fi
  if ! entries="$(find "$p" -name node_modules -prune -o -name .git -prune -print 2>/dev/null)"; then
    log "KEEP $p: repository scan failed (unknown)"; return
  fi
  if ! lender_check "$p"; then
    case "$SCRATCH_REASON" in "borrows from missing "*) retire_held_scratch_unit "$p" broken "$SCRATCH_REASON"; return ;; esac
    keep_scratch_for_repo "$p" "$SCRATCH_REASON" "$entries"; return
  fi
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    case "$entry" in */.git) repo="${entry%/.git}" ;; *) log "KEEP $p: unreadable repository path"; return ;; esac
    if ! scratch_repo_check "$repo"; then keep_scratch_for_repo "$p" "$SCRATCH_REASON ($repo)" "$entries"; return; fi
    if [ -d "$repo/.git" ]; then
      gitdir=$(rgit "$repo" rev-parse --absolute-git-dir 2>/dev/null) || { log "KEEP $p: Git metadata unreadable"; return; }
      if hosted=$(clone_live_worktree "$gitdir"); then
        log "KEEP $p: hosts linked worktree $hosted; lender retained"; return
      fi
    fi
  done <<< "$entries"
  # Validate the whole unit before removing any of its repositories. Missing
  # metadata and unpublished work stay in place, even if an archive is possible.
  for repo in ${SCRATCH_LIVE_REPOS[@]+"${SCRATCH_LIVE_REPOS[@]}"}; do
    if ! rmd_remote_outside_retirement "$repo" "$p"; then
      log "KEEP $p: remote publication lender is inside removal unit or unverified ($repo)"; return
    fi
    head="$(rgit "$repo" rev-parse HEAD 2>/dev/null)" || { keep_scratch_for_repo "$p" "HEAD is unreadable" "$entries"; return; }
    if ! scratch_repo_saved "$repo"; then
      keep_scratch_for_repo "$p" "$RMD_PUB_REASON ($repo HEAD=$head)" "$entries"; return
    fi
  done
  if ! bundles="$(find "$p" -name .git -prune -o -type f -name '*.bundle' -print 2>/dev/null)"; then
    log "KEEP $p: bundle scan failed (unknown)"; return
  fi
  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    if ! archive_scratch_bundle "$entry"; then keep_scratch_for_repo "$p" "bundle could not be archived safely" "$entries"; return; fi
  done <<< "$bundles"
  if bytes="$(du_bytes "$p")"; then measured_bytes="$bytes"; fi
  if [ "$DRY_RUN" != 1 ]; then
    snapshot_open; snapshot_docker
    if [ "$mount_policy" = regenerable-entry ]; then
      is_regenerable_entry_mount "$p" && { log "KEEP $p: $DOCKER_PATH_REASON"; return; }
    elif is_docker_mount "$p"; then
      log "KEEP $p: $DOCKER_PATH_REASON"; return
    fi
    if ! is_worktree_idle "$p" || is_open "$p" || [ "$DOCKER_OK" != 1 ] || ! lender_check "$p"; then
      log "KEEP $p: changed or active before remove"; return
    fi
    SCRATCH_LIVE_REPOS=()
    while IFS= read -r entry; do
      [ -n "$entry" ] || continue
      repo="${entry%/.git}"
      if ! scratch_repo_check "$repo" || ! scratch_repo_saved "$repo" 1; then
        log "KEEP $p: Git state changed or not-proven-published before remove ($repo)"; return
      fi
    done <<< "$entries"
  fi
  for repo in ${SCRATCH_LIVE_REPOS[@]+"${SCRATCH_LIVE_REPOS[@]}"}; do
    if [ -f "$repo/.git" ]; then
      log "REMOVE $repo (linked worktree)"
      # A container-form serve generation: its caller removes the record after the tree (sweep_serve_git_entry).
      if [ -n "${REGEN_CONTAINER_GITDIR:-}" ] && [ "$repo" = "${p%/}" ]; then continue; fi
      if ! act rgit "$repo" worktree remove -- "$repo"; then
        log "KEEP $p: git worktree remove failed; no recursive filesystem fallback"
        tally_scratch_partial_reclaim "$p" "$measured_bytes"
        return
      fi
    fi
  done
  log "REMOVE $p"
  [ "$DRY_RUN" = 1 ] && log "DRYRUN would reclaim ${bytes:-unknown} bytes from $p"
  if act rm -rf -- "$p"; then
    tally "sweep ${p%/*}" "$bytes"
  else
    status=$?
    tally_scratch_partial_reclaim "$p" "$measured_bytes"
    return "$status"
  fi
}
sweep_scratch_root() {
  local summary_class=sweep summary_path="$1"
  local root="$1" unit
  root="${root%/}"
  [ -d "$root" ] && [ ! -L "$root" ] || return
  for unit in "$root"/* "$root"/.[!.]* "$root"/..?*; do
    [ -e "$unit" ] || [ -L "$unit" ] || continue
    sweep_scratch_unit "$unit"
  done
}
# ── W1-T5707: the state disk's top level ──
# Fails with STATE_REASON when child $1 of state parent $2 must stay whatever its idleness.
state_child_guard() {
  local p="$1" parent="$2" a b configured
  case " $STATE_DENY " in *" ${p##*/} "*) STATE_REASON="state-disk deny-list"; return 1 ;; esac
  if [ -L "$p" ]; then STATE_REASON="symbolic link"; return 1; fi
  a="$(fs_id "$p")"; b="$(fs_id "$parent")"
  if [ -z "$a" ] || [ -z "$b" ]; then STATE_REASON="filesystem probe failed (unknown)"; return 1; fi
  if [ "$a" != "$b" ]; then STATE_REASON="mount point"; return 1; fi
  if command -v mountpoint >/dev/null 2>&1 && mountpoint -q -- "$p" 2>/dev/null; then
    STATE_REASON="mount point"; return 1
  fi
  while IFS= read -r configured; do
    configured="${configured%/}"
    [ -n "$configured" ] || continue
    case "$configured" in "$p"|"$p"/*) STATE_REASON="holds janitor path $configured"; return 1 ;; esac
  done < <(printf '%s\n' "$ARCHIVE_ROOT" "$WORKTREE_ARCHIVE_ROOT" "$TMP_ROOTS" "$SCRATCH_ROOTS" \
             "$SCRATCH_PARENTS" "$WORKTREE_ROOTS" "$COVERAGE_LOCK_DIR" "$LOCK_FILE" "$PRESERVE_ROOT" \
             "$HELD_PRESERVE_ROOT" "$RETAIN_ROOTS" | tr ':' '\n')
}
# Fails with STATE_REASON when state parent $1 is the root disk's own directory (disk not mounted).
state_parent_ok() {
  local a b
  a="$(fs_id "$1")"; b="$(fs_id "$ROOT_FS")"
  if [ -z "$a" ] || [ -z "$b" ]; then STATE_REASON="filesystem probe failed (unknown)"; return 1; fi
  [ "$a" != "$b" ] || { STATE_REASON="on the same filesystem as $ROOT_FS (state disk not mounted)"; return 1; }
}
# The children a pass may judge, one per line: the alternates scan walks these, never docker/.
state_units() {
  local parent unit STATE_REASON
  while IFS= read -r parent; do
    parent="${parent%/}"
    [ -n "$parent" ] && [ -d "$parent" ] && [ ! -L "$parent" ] && ! keep_marker "$parent" quiet || continue
    state_parent_ok "$parent" || continue
    for unit in "$parent"/* "$parent"/.[!.]* "$parent"/..?*; do
      { [ -e "$unit" ] || [ -L "$unit" ]; } && state_child_guard "$unit" "$parent" && printf '%s\n' "$unit"
    done
  done < <(printf '%s\n' "$STATE_PARENTS" | tr ':' '\n')
}
sweep_state_parent() {
  local summary_class=sweep summary_path="${1%/}"
  local parent="${1%/}" unit STATE_REASON=""
  [ -d "$parent" ] || return
  keep_parent "$parent"
  if keep_marker "$parent" || [ -L "$parent" ]; then
    log "KEEP $parent: scratch keep marker or symbolic link"; return
  fi
  if ! state_parent_ok "$parent"; then log "KEEP $parent: $STATE_REASON"; return; fi
  for unit in "$parent"/* "$parent"/.[!.]* "$parent"/..?*; do
    [ -e "$unit" ] || [ -L "$unit" ] || continue
    summary_path="$unit"
    if state_child_guard "$unit" "$parent"; then sweep_scratch_unit "$unit"; else log "KEEP $unit: $STATE_REASON"; fi
  done
}
# ── W1-T5708: coverage scratch nested at any depth ──
# `coverageScratchDir` is `<tmpdir>/rmd-c-<12 hex>` and its gate lock is `/tmp/rmd-c-<hash>.lock`
# (a directory whose holder.json records pid, host and scratch). A SIGKILLed run leaves the scratch behind,
# and one nested in an ad-hoc checkout's tmp is never reclaimed by a later run of the same repo.
# Returns 0 when nothing holds the scratch; otherwise 1 with LOCK_REASON saying why.
coverage_lock_free() {
  local target="${1%/}" lock holder pid host scratch lock_name named
  LOCK_REASON=""
  for lock in "$COVERAGE_LOCK_DIR"/rmd-c-*.lock "$COVERAGE_LOCK_DIR/${target##*/}.lock"; do
    [ -e "$lock" ] || [ -L "$lock" ] || continue
    lock_name="${lock##*/}"
    named=0
    [ "$lock_name" = "${target##*/}.lock" ] && named=1
    holder="$lock/holder.json"
    if [ -L "$lock" ] || [ ! -f "$holder" ]; then
      if [ "$named" = 1 ]; then LOCK_REASON="its lock $lock is present with no holder record"; return 1; fi
      continue
    fi
    scratch="$(sed -n 's/.*"scratch":"\([^"]*\)".*/\1/p' "$holder" 2>/dev/null | head -n 1)"
    # The coverage gate hashes the checkout into its lock filename. Its holder record, not
    # the cache basename, identifies the scratch tree that the lock protects.
    case "$scratch/" in "$target/"*|"$target"/*) ;; *) [ "$named" = 1 ] || continue ;; esac
    pid="$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$holder" 2>/dev/null | head -n 1)"
    host="$(sed -n 's/.*"host":"\([^"]*\)".*/\1/p' "$holder" 2>/dev/null | head -n 1)"
    if [ -z "$pid" ] || [ -z "$host" ]; then LOCK_REASON="its lock $lock has an unattributed holder"; return 1; fi
    if [ "$host" != "$(hostname 2>/dev/null)" ]; then LOCK_REASON="its lock $lock is held from host $host"; return 1; fi
    if kill -0 "$pid" 2>/dev/null || [ -e "/proc/$pid" ] || ps -p "$pid" >/dev/null 2>&1; then
      LOCK_REASON="its lock $lock is held by live pid $pid"; return 1
    fi
  done
  return 0
}
NESTED_COVERAGE_SEEN=""
sweep_nested_coverage() {
  local summary_class=coverage summary_path=""
  local root="${1%/}" p idle_status bytes LOCK_REASON
  local IDLE_MINUTES="$SCRATCH_IDLE_MINUTES"
  [ -d "$root" ] && [ ! -L "$root" ] || return
  while IFS= read -r p; do
    summary_path="$p"
    [ -n "$p" ] || continue
    [[ "${p##*/}" =~ ^rmd-c-[0-9a-f]{12}$ ]] || continue
    ruling_namespace "$p" && continue
    case "$NESTED_COVERAGE_SEEN" in *"|$p|"*) continue ;; esac
    NESTED_COVERAGE_SEEN="$NESTED_COVERAGE_SEEN|$p|"
    keep_container_path "$p" && continue
    [ -d "$p" ] && [ ! -L "$p" ] || continue
    is_idle "$p"; idle_status=$?
    case "$idle_status" in
      0) ;;
      1) log "KEEP $p: written within ${IDLE_MINUTES} min"; continue ;;
      *) log "KEEP $p: activity probe failed (unknown)"; continue ;;
    esac
    if ! coverage_lock_free "$p"; then log "KEEP $p: $LOCK_REASON"; continue; fi
    if is_open "$p"; then log "KEEP $p: held open by a process"; continue; fi
    bytes="$(du_bytes "$p")"
    log "REMOVE $p: nested coverage scratch with no lock, ${bytes:-unknown} bytes"
    act rm -rf -- "$p" && tally "coverage $root" "$bytes"
  done < <(find "$root" -xdev -maxdepth 6 \( -name .git -o -name node_modules -o -name docker -o -name containerd \) -prune -o \
             -type d -name 'rmd-c-*' -print -prune 2>/dev/null)
}
ARCHIVE_OK=0
check_archive_root() {
  local summary_class=transcripts
  local a b probe="$ARCHIVE_ROOT"
  ARCHIVE_OK=0
  keep_container_path "$ARCHIVE_ROOT" && return
  # The archive root may not exist yet: judge the nearest existing ancestor.
  while [ ! -e "$probe" ] && [ "$probe" != "/" ] && [ "$probe" != "." ]; do probe="$(dirname "$probe")"; done
  a="$(fs_id "$probe")"; b="$(fs_id "$ROOT_FS")"
  if [ -z "$a" ] || [ -z "$b" ]; then
    log "REFUSE archive: cannot determine filesystem of $ARCHIVE_ROOT or $ROOT_FS"; return
  fi
  if [ "$a" = "$b" ]; then
    log "REFUSE archive: $ARCHIVE_ROOT is on the same filesystem as $ROOT_FS — moving there frees nothing"; return
  fi
  ARCHIVE_OK=1
}
# W1-T15446: only an ENROLLED store is archived. Enrollment is the provisioned writer lock that
# deploy/rmd-claude-transcript-writer.sh shares: a root-owned immutable pin naming the store's and the
# lock's physical identity. Any other store, such as an operator running Claude directly, is never
# touched, and the exclusive claim on fd 6 is held through the final idle check, copy and removal.
TRANSCRIPT_WRITER_LOCK=.rmd-transcript-writers.lock
STORE_REASON=""
writer_lock_stable() {
  local attrs
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -c '%u:%a' -- "$1" 2>/dev/null)" = 0:444 ] || return 1
  attrs="$(lsattr -d -- "$1" 2>/dev/null)" || return 1
  [[ "${attrs%% *}" == *i* ]]
}
# GNU stat first; BSD stat refuses -c. An unreadable identity prints nothing, and nothing never matches a pin.
store_identity() { stat -Lc '%d:%i' -- "$1" 2>/dev/null || stat -Lf '%d:%i' -- "$1" 2>/dev/null; }
# True when fd 6 still holds the lock in place. macOS reports another device number for /dev/fd/6, so -ef never
# holds there; BSD stat reads the open file from standard input instead. GNU stat reads -f as a filesystem query.
claim_holds_lock() {
  local named held
  [ "$1" -ef /dev/fd/6 ] && return 0
  [ "$(uname -s)" = Darwin ] || return 1
  named="$(store_identity "$1")" && held="$(stat -f '%d:%i' <&6 2>/dev/null)" && [ -n "$named" ] && [ "$named" = "$held" ]
}
store_enrollment_intact() {
  local store="$1" lock="$1/$TRANSCRIPT_WRITER_LOCK" pin="$1/$TRANSCRIPT_WRITER_LOCK-id" ids
  writer_lock_stable "$pin" && writer_lock_stable "$lock" || return 1
  ids="$(cat -- "$pin" 2>/dev/null)" || return 1
  [[ "$ids" =~ ^[0-9]+:[0-9]+\ [0-9]+:[0-9]+$ ]] || return 1
  [ "$(store_identity "$store")" = "${ids%% *}" ] &&
    [ "$(store_identity "$lock")" = "${ids#* }" ]
}
claim_transcript_store() {
  local store="$1" lock="$1/$TRANSCRIPT_WRITER_LOCK" rc=0
  STORE_REASON="transcript store is not enrolled for writer coordination"
  store_enrollment_intact "$store" || return 1
  exec 6<"$lock" || return 1
  $FLOCK_CMD -n -E 73 6 || rc=$?
  if [ "$rc" != 0 ]; then
    exec 6<&-
    if [ "$rc" = 73 ]; then STORE_REASON="a coordinated writer holds the transcript store"
    else STORE_REASON="transcript store lock unavailable (unknown)"; fi
    return 1
  fi
  # The claim proves exclusion only for the provisioned inode: recheck it is still the lock in place.
  if ! store_enrollment_intact "$store" || ! claim_holds_lock "$lock"; then exec 6<&-; return 1; fi
}
archive_transcript() {
  local summary_class=transcripts summary_path="$1"
  local f="$1" rel dest idle_status bytes
  keep_container_path "$f" && return
  is_idle "$f"; idle_status=$?
  case "$idle_status" in
    0) ;;
    1) log "KEEP $f: written within ${IDLE_MINUTES} min"; return ;;
    *) log "KEEP $f: activity probe failed (unknown)"; return ;;
  esac
  if is_open "$f"; then log "KEEP $f: held open by a process"; return; fi
  rel="${f#"$CLEAN_HOME"/}"; dest="$ARCHIVE_ROOT/$rel"
  if ! claim_transcript_store "$CLEAN_HOME/${rel%%/*}/.claude"; then log "KEEP $f: $STORE_REASON"; return; fi
  is_idle "$f"; idle_status=$?
  if [ "$idle_status" != 0 ]; then exec 6<&-; log "KEEP $f: written before the writer claim was held"; return; fi
  log "ARCHIVE $f -> $dest"
  bytes="$(du_bytes "$f")"
  if [ "$DRY_RUN" = 1 ]; then exec 6<&-; log "DRYRUN would: move $f to $dest"; tally "transcripts $ARCHIVE_ROOT" "$bytes"; return; fi
  mkdir -p "$(dirname "$dest")" && cp -p -- "$f" "$dest" && rm -f -- "$f" && tally "transcripts $ARCHIVE_ROOT" "$bytes"
  exec 6<&-
}

# ── preserve-then-retire (operator 2026-10-23): the Mac preserve-retire.py design on this janitor's
# own guards; holds, copy format and restore steps are in deploy/mac/JANITOR.md.
PRESERVE_STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
PRESERVE_RETIRED=0; PRESERVE_HELD=0
owner_uid() { stat -c %u -- "$1" 2>/dev/null || stat -f %u -- "$1" 2>/dev/null; }
url_without_credentials() { printf '%s\n' "$1" | sed -E 's#^([A-Za-z][A-Za-z0-9+.-]*://)[^/@]*@#\1#'; }
remote_published() {
  local url prefix
  url="$(url_without_credentials "$1")"
  for prefix in $PUBLISHED_REMOTES; do case "$url" in "$prefix"*) return 0 ;; esac; done
  return 1
}
preserve_hold() {
  PRESERVE_HELD=$(( PRESERVE_HELD + 1 ))
  log "KEEP $1: preserve-then-retire hold: $2"
}
RULING_CHILD=""
preserve_skip() {
  local p="$1" other
  worktree_root_of "$p" >/dev/null && return 0
  [ "$p" = "$RULING_CHILD" ] && return 1
  ruling_namespace "$p" && [ -z "$RULING_CHILD" ] && return 0
  case "${p##*/}" in
    swapfile|lost+found|worktrees|tmp|npm-cache|node-compile-cache|node-v*-linux-x64*|tsx-*|.remudero-coverage|state|docker|containerd|host-cleanup-validation-bundles-*|.incoming-*) return 0 ;;
  esac
  split_paths "$PRESERVE_ROOTS" "$PRESERVE_ROOT" "$HELD_PRESERVE_ROOT" "$ARCHIVE_ROOT" "$WORKTREE_ARCHIVE_ROOT" \
    "$RETAIN_ROOTS" "$COVERAGE_PATHS" "$LOCK_FILE"
  for other in ${SPLIT_PATHS[@]+"${SPLIT_PATHS[@]}"}; do
    other="${other%/}"
    [ -n "$other" ] || continue
    # Walk a folder holding a worktree root; skip the root and its descendants above.
    case "$other" in
      "$p") return 0 ;;
      "$p"/*) [ "$(worktree_root_of "$other")" = "$other" ] || return 0 ;;
    esac
  done
  return 1
}
preserve_oversized() {
  local repo="$1" files f rel
  files="$(find "$repo" \( -name .git -o -name node_modules -o -name coverage -o -name dist -o -name .turbo -o -name .next \) -prune \
             -o -type f -size "+${MAX_UNTRACKED_MB}M" -print 2>/dev/null)" || return 1
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    rel="${f#"$repo"/}"
    rgit "$repo" ls-files --error-unmatch -- "$rel" >/dev/null 2>&1 || { printf '%s\n' "$rel"; return 0; }
  done <<< "$files"
}
preserve_exclusions() {
  local repo="$1" unit="$2" url
  url="$(rgit "$repo" remote get-url origin 2>/dev/null)" || return 0
  remote_published "$url" || return 0
  rmd_remote_outside_retirement "$repo" "$unit" || return 0
  if rmd_publication_snapshot "$repo"; then
    printf '%s\n' "$RMD_PUB_REFS" | awk '$2 ~ /^refs\/(heads|tags)\// { print $1 "^{commit}" }' |
      rgit "$repo" cat-file --batch-check='%(objectname) %(objecttype)' 2>/dev/null |
      awk '$2 == "commit" { print "^" $1 }' | sort -u
    return 0
  fi
  return 0
}
preserve_write() {
  local repo="$1" unit="$2" work="$3" head="$4" final="$5" branch excl count objects r name url path component cache_root tracked remotes_text="" cache_index cache_omit i
  local -a revs=() tar_excludes=() path_parts=() cache_roots=() cache_decisions=()
  branch="$(rgit "$repo" symbolic-ref -q --short HEAD 2>/dev/null)" || branch="(detached)"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    url="$(rgit "$repo" remote get-url "$name" 2>/dev/null)" || { PRESERVE_REASON="remote-url-unreadable"; return 1; }
    remotes_text="$remotes_text  $name $(url_without_credentials "$url")
"
  done < <(rgit "$repo" remote 2>/dev/null)
  excl="$(preserve_exclusions "$repo" "$unit")"
  rgit "$repo" for-each-ref --format='%(objectname) %(refname)' > "$work/refs.txt" 2>/dev/null || { PRESERVE_REASON="refs-unreadable"; return 1; }
  PRESERVED_REFS_HASH="$(rgit "$repo" hash-object --stdin < "$work/refs.txt")" || { PRESERVE_REASON="refs-hash-failed"; return 1; }
  revs=(--all HEAD "$head")
  while read -r r name; do [ -n "$r" ] && revs+=("$r"); done < "$work/refs.txt"
  while IFS= read -r r; do [ -n "$r" ] && revs+=("$r"); done <<< "$excl"
  count="$(rgit "$repo" rev-list --count "${revs[@]}" 2>/dev/null)" || { PRESERVE_REASON="history-unrecoverable (rev-list failed)"; return 1; }
  objects="$(rgit "$repo" rev-list --objects --no-object-names "${revs[@]}" 2>/dev/null | wc -l)" || { PRESERVE_REASON="objects-unrecoverable (rev-list failed)"; return 1; }
  if [ "${objects:-0}" -gt 0 ]; then
    rgit "$repo" bundle create "$work/unpublished.bundle" "${revs[@]}" >/dev/null 2>&1 </dev/null || { PRESERVE_REASON="bundle-create-failed"; return 1; }
    rgit "$repo" bundle verify "$work/unpublished.bundle" >/dev/null 2>&1 </dev/null || { PRESERVE_REASON="bundle-unverified"; return 1; }
  fi
  rgit "$repo" diff --binary HEAD > "$work/uncommitted.patch" 2>/dev/null || { PRESERVE_REASON="diff-failed"; return 1; }
  [ -s "$work/uncommitted.patch" ] || rm -f -- "$work/uncommitted.patch"
  rgit "$repo" diff --cached --binary > "$work/staged.patch" 2>/dev/null || { PRESERVE_REASON="staged-diff-failed"; return 1; }
  [ -s "$work/staged.patch" ] || rm -f -- "$work/staged.patch"
  rgit "$repo" ls-files -z --others > "$work/.untracked" 2>/dev/null || { PRESERVE_REASON="untracked-listing-failed"; return 1; }
  if [ -s "$work/.untracked" ]; then
    tar_excludes=(--exclude=.git)
    : > "$work/.untracked-to-archive" || { PRESERVE_REASON="untracked-listing-failed"; return 1; }
    while IFS= read -r -d '' path; do
      # Generated directories can occur below any untracked path. Cache Git's decision per
      # directory, not per file: large node_modules trees commonly contain hundreds of paths.
      # A familiar directory name alone is never enough to discard payload from the save.
      IFS='/' read -r -a path_parts <<< "$path"
      cache_root=""
      cache_omit=0
      for component in "${path_parts[@]}"; do
        [ -n "$cache_root" ] && cache_root="$cache_root/"
        cache_root="$cache_root$component"
        case "$component" in node_modules|coverage|dist|.next|.turbo) ;; *) continue ;; esac
        cache_index=-1
        for i in "${!cache_roots[@]}"; do
          if [ "${cache_roots[$i]}" = "$cache_root" ]; then cache_index="$i"; break; fi
        done
        if [ "$cache_index" -lt 0 ]; then
          # A node_modules symlink points at a live dependency tree rather than carrying
          # worktree payload. Preserve the link target in place, never in the saved tarball.
          if { [ "$component" = node_modules ] && [ -L "$repo/$cache_root" ]; } ||
             { rgit "$repo" check-ignore -q -- "$cache_root" 2>/dev/null &&
               tracked="$(rgit "$repo" ls-files -- "$cache_root" 2>/dev/null)" && [ -z "$tracked" ]; }; then
            cache_decisions+=(omit)
          else
            cache_decisions+=(keep)
          fi
          cache_roots+=("$cache_root")
          cache_index=$((${#cache_roots[@]} - 1))
        fi
        if [ "${cache_decisions[$cache_index]}" = omit ]; then cache_omit=1; break; fi
      done
      [ "$cache_omit" = 1 ] && continue
      printf '%s\0' "$path" >> "$work/.untracked-to-archive" || { PRESERVE_REASON="untracked-listing-failed"; return 1; }
    done < "$work/.untracked"
    if [ -s "$work/.untracked-to-archive" ] &&
       { ! ( cd -- "$repo" && tar -czf "$work/untracked.tar.gz" "${tar_excludes[@]}" --null -T "$work/.untracked-to-archive" ) </dev/null >/dev/null 2>&1 ||
         ! tar -tzf "$work/untracked.tar.gz" </dev/null >/dev/null 2>&1; }; then
      PRESERVE_REASON="untracked-tarball-failed"; return 1
    fi
  fi
  rm -f -- "$work/.untracked" "$work/.untracked-to-archive"
  {
    printf 'Preserved by the Azure host janitor (deploy/rmd-host-cleanup.sh, preserve-then-retire).\n'
    printf 'path:   %s\nunit:   %s\nhead:   %s  branch: %s\npreserved_at: %s\n' "$repo" "$unit" "$head" "$branch" "$PRESERVE_STAMP"
    printf 'commits not on a published remote: %s\nobjects not on a published remote: %s\nremotes:\n%s' "$count" "$objects" "$remotes_text"
    printf 'expires: %s days after preservation (operator ruling 2026-10-23)\n\nRestore:\n' "$RETAIN_DAYS"
    printf '  git clone <upstream URL from remotes above> <dir> && cd <dir>\n'
    printf '  git bundle unbundle %s/unpublished.bundle   # if present; restores every unpublished ref object\n' "$final"
    printf '  # refs.txt lists every original ref: git update-ref <ref> <sha> recreates the ones you want\n'
    printf '  git checkout %s\n  git apply --binary %s/uncommitted.patch   # if present\n  tar -xzf %s/untracked.tar.gz              # if present\n' "$head" "$final" "$final"
    printf '  git apply --cached --binary %s/staged.patch   # if present; restores the index independently\n' "$final"
  } > "$work/MANIFEST.txt" || { PRESERVE_REASON="manifest-write-failed"; return 1; }
}
preserve_repo() {
  local repo="$1" unit="$2" head big name final work
  PRESERVE_REASON=""; PRESERVED_DIR=""; PRESERVED_HEAD=""; PRESERVED_REFS_HASH=""
  if ! head="$(rgit "$repo" rev-parse --verify HEAD 2>/dev/null)" || ! rgit "$repo" cat-file -e 'HEAD^{tree}' 2>/dev/null; then
    PRESERVE_REASON="history-unrecoverable (HEAD unreadable)"; return 1
  fi
  if ! big="$(preserve_oversized "$repo")"; then PRESERVE_REASON="untracked-file scan failed (unknown)"; return 1; fi
  if [ -n "$big" ]; then PRESERVE_REASON="untracked-file-over-${MAX_UNTRACKED_MB}MB ($big)"; return 1; fi
  if ! rgit "$repo" remote >/dev/null 2>&1; then PRESERVE_REASON="remotes-unreadable"; return 1; fi
  name="${repo#/}"; name="${name//\//__}@$PRESERVE_STAMP"
  final="$PRESERVE_ROOT/$name"
  PRESERVED_HEAD="$head"
  if [ "$DRY_RUN" = 1 ]; then PRESERVED_DIR="$final"; log "DRYRUN would: preserve $repo to $final"; return 0; fi
  if [ -e "$final" ] || [ -L "$final" ]; then PRESERVE_REASON="preserve copy $final already exists"; return 1; fi
  work="$PRESERVE_ROOT/.incoming-$name"
  if ! mkdir -m 700 -- "$work" 2>/dev/null; then PRESERVE_REASON="cannot create $work"; return 1; fi
  if ! preserve_write "$repo" "$unit" "$work" "$head" "$final" || ! mv -- "$work" "$final"; then
    rm -rf -- "$work"; PRESERVE_REASON="${PRESERVE_REASON:-preserve-move-failed}"; return 1
  fi
  PRESERVED_DIR="$final"
  log "PRESERVE $repo: copied to $final (HEAD=$head)"
}
PRESERVE_MARK_PCT=""; PRESERVE_MARK_KB=0
preserve_root_mark() {
  local i dev pdev
  pdev="$($DF_CMD "$PRESERVE_ROOT" 2>/dev/null | awk 'NR==2 { print $1 }')"
  [ -n "$pdev" ] || return 0
  for i in "${!W_PATH[@]}"; do
    [ -e "${W_PATH[$i]}" ] || continue
    dev="$($DF_CMD "${W_PATH[$i]}" 2>/dev/null | awk 'NR==2 { print $1 }')"
    [ "$dev" = "$pdev" ] || continue
    if [ -z "$PRESERVE_MARK_PCT" ] || [ "${W_PCT[$i]}" -lt "$PRESERVE_MARK_PCT" ]; then PRESERVE_MARK_PCT="${W_PCT[$i]}"; fi
    [ "${W_FREE_KB[$i]}" -gt "$PRESERVE_MARK_KB" ] && PRESERVE_MARK_KB="${W_FREE_KB[$i]}"
  done
}
preserve_root_has_room() {
  local row pct avail
  [ -n "$PRESERVE_MARK_PCT" ] || return 0
  row="$($DF_CMD "$PRESERVE_ROOT" 2>/dev/null | awk 'NR==2 { gsub("%","",$5); print $5, $4 }')"
  read -r pct avail <<< "$row"
  case "${pct:-x}${avail:-x}" in *[!0-9]*) return 1 ;; esac
  [ "$pct" -lt "$PRESERVE_MARK_PCT" ] && [ "$avail" -ge "$PRESERVE_MARK_KB" ]
}
docker_mount_inside() {
  local p="$1" mount
  while IFS= read -r mount; do
    mount="${mount%/}"
    [ -n "$mount" ] || continue
    case "$mount" in "$p"/*) return 0 ;; esac
  done <<< "$DOCKER_MOUNTS"
  return 1
}
unit_bundles() {   # unit_bundles <unit> <bundle files found in it>: those not inside a repository of the unit
  local p="$1" f
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    dump_in_repo "$f" "$p" || printf '%s\n' "$f"
  done <<< "$2"
}
preserve_bundles() {
  local p="$1" list="$2" name final work f
  PRESERVE_REASON=""; PRESERVED_DIR=""
  name="${p#/}"; name="${name//\//__}@$PRESERVE_STAMP"; final="$PRESERVE_ROOT/$name.bundles"
  if [ "$DRY_RUN" = 1 ]; then PRESERVED_DIR="$final"; log "DRYRUN would: copy the loose bundles of $p to $final"; return 0; fi
  if [ -e "$final" ] || [ -L "$final" ]; then PRESERVE_REASON="preserve copy $final already exists"; return 1; fi
  work="$PRESERVE_ROOT/.incoming-$name.bundles"
  mkdir -m 700 -- "$work" 2>/dev/null || { PRESERVE_REASON="cannot create $work"; return 1; }
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    mkdir -p -- "$work/$(dirname -- "${f#"$p"/}")" && cp -p -- "$f" "$work/${f#"$p"/}" && cmp -s -- "$f" "$work/${f#"$p"/}" ||
      { rm -rf -- "$work"; PRESERVE_REASON="bundle copy failed ($f)"; return 1; }
  done <<< "$list"
  printf 'Loose bundles of %s, preserved %s by the Azure host janitor; restore with git fetch <bundle> or git clone <bundle>.\nexpires: %s days after preservation (operator ruling 2026-10-23)\n' \
    "$p" "$PRESERVE_STAMP" "$RETAIN_DAYS" > "$work/MANIFEST.txt" && mv -- "$work" "$final" ||
    { rm -rf -- "$work"; PRESERVE_REASON="bundle manifest failed"; return 1; }
  PRESERVED_DIR="$final"
  log "PRESERVE $p: loose bundles copied to $final"
}
# A repository is judged whole; a folder held only by something inside it is descended, each child
# judged on its own, and stays while any child does (operator 2026-10-23).
preserve_unit() {
  local p="$1" summary_path="$1" entries bundles status uid found seed_reason entry repo gitdir reg target i bytes copies="" pp
  local is_repo=0 descend="" protected denied wt_root
  local IDLE_MINUTES="$SCRATCH_IDLE_MINUTES" SCRATCH_REASON=""
  local -a repos=() heads=() ref_hashes=()
  [ -d "$p" ] && [ ! -L "$p" ] || return 0
  preserve_skip "$p" && return 0
  # W1-T15896: ONE walk finds both the unit's Git entries and its loose bundles, each pruned at node_modules and .git
  # as the two walks it replaces were; on the host each walk cost 11 to 15 ms a unit (2026-12-03 trace).
  scan_find "$p" -name node_modules -prune -o -name .git -prune -print -o -type f -name '*.bundle' -print; status=$?
  denied="$SCAN_DENIED"
  entries=""; found=""
  while IFS= read -r entry; do
    case "$entry" in
      "") ;;
      */.git) entries="$entries$entry
" ;;
      *) found="$found$entry
" ;;
    esac
  done <<< "$SCAN_OUT"
  bundles="$(unit_bundles "$p" "$found")"
  [ -n "$entries$bundles" ] || return 0   # no repository and no bundle: the other sweeps own it
  uid="$(owner_uid "$p")"
  if [ "$uid" != "$RUN_UID" ]; then preserve_hold "$p" "foreign owner (uid ${uid:-unknown}, pass uid $RUN_UID)"; return; fi
  if [ "$status" != 0 ]; then preserve_hold "$p" "repository scan failed (unknown)"; return; fi
  if keep_marker "$p"; then preserve_hold "$p" "scratch keep marker"; return; fi
  if is_protected_worktree "$p"; then preserve_hold "$p" "protected by janitor configuration"; return; fi
  { [ -e "$p/.git" ] || [ -L "$p/.git" ]; } && is_repo=1
  [ -z "$denied" ] || descend="unreadable path inside ($(printf '%s\n' "$denied" | head -n 1))"
  if wt_root="$(worktree_root_inside "$p")"; then descend="${descend:-holds worktree root $wt_root}"; fi
  if [ -f "$p/HEAD" ] && [ -d "$p/objects" ] && [ -d "$p/refs" ]; then preserve_hold "$p" "bare repository; Git history retained"; return; fi
  while IFS= read -r protected; do
    protected="${protected%/}"
    [ -n "$protected" ] || continue
    case "$protected" in
      "$p"/*/*) descend="${descend:-holds protected checkout $protected}" ;;
      "$p"/*) preserve_hold "$p" "holds protected checkout $protected"; return ;;
    esac
  done < <(printf '%s\n%s\n' "$PROTECTED_WORKTREE_ROOTS" "$LIVE_CHECKOUTS" | tr ':' '\n')
  if seed_reason=$(rmd_dependency_seed_risk "$p"); then
    case "$seed_reason" in contains*) descend="${descend:-$seed_reason}" ;; *) preserve_hold "$p" "$seed_reason"; return ;; esac
  fi
  if scan_find "$p" ! -user "$RUN_UID" -print -quit; then found="$(printf '%s\n' "$SCAN_OUT" | head -n 1)"
  else found=""; descend="${descend:-ownership scan failed (unknown)}"; fi
  [ -z "$found" ] || descend="${descend:-foreign owner (holds $found)}"
  if [ -z "$descend" ]; then
    is_worktree_idle "$p"; status=$?
    case "$status" in
      0) ;;
      1) descend="written within ${IDLE_MINUTES} min" ;;
      *) descend="activity probe failed (unknown)" ;;
    esac
  fi
  [ -n "$descend" ] || ! is_open "$p" || descend="held open by a process"
  if [ "$DOCKER_OK" != 1 ]; then preserve_hold "$p" "Docker mount snapshot failed (unknown)"; return; fi
  if docker_mount_inside "$p"; then descend="${descend:-holds the mount of a running container}"
  elif is_docker_mount "$p"; then log "KEEP $p: Docker mount ($DOCKER_PATH_REASON)"; return; fi
  if [ -z "$descend" ]; then
    bare_repository_scan "$p"; status=$?
    case "$status" in
      1) descend="holds a bare repository" ;;
      2) descend="repository scan failed (unknown)" ;;
    esac
  fi
  if [ -z "$descend" ] && ! lender_check "$p"; then descend="$SCRATCH_REASON"; fi
  if [ -z "$descend" ] && ! link_lender_check "$p"; then descend="$SCRATCH_REASON"; LINK_LENDERS+=("$p"); fi
  if [ -z "$descend" ]; then
    pp="$(cd -P -- "$p" 2>/dev/null && pwd -P)" || pp="$p"
    while IFS= read -r entry; do
      [ -n "$entry" ] || continue
      case "$entry" in */.git) repo="${entry%/.git}" ;; *) descend="unreadable repository path"; break ;; esac
      if [ -L "$entry" ]; then descend="Git metadata has an unexpected type ($repo)"; break; fi
      if ! gitdir="$(rgit "$repo" rev-parse --absolute-git-dir 2>/dev/null)" || [ ! -d "$gitdir" ]; then
        if partial_clone_held "$repo"; then descend="$PARTIAL_CLONE_REASON ($repo)"
        else descend="history-unrecoverable: Git metadata is unreadable or missing ($repo)"; fi
        break
      fi
      if [ -f "$gitdir/locked" ]; then descend="Git worktree is locked ($repo)"; break; fi
      if ! git_head_idle "$repo"; then descend="recent or unverified Git HEAD activity ($repo)"; break; fi
      if [ -d "$repo/.git" ]; then
        for reg in "$gitdir"/worktrees/*/; do
          [ -d "$reg" ] || continue
          target="$(head -n 1 -- "${reg}gitdir" 2>/dev/null)" || { descend="linked worktree registration unreadable (${reg%/})"; break 2; }
          target="${target%/.git}"
          case "$target" in "$p"/*|"$pp"/*) ;; *) descend="hosts linked worktree ${target:-${reg%/}} outside the unit"; break 2 ;; esac
        done
      fi
      repos+=("$repo")
    done <<< "$entries"
  fi
  if [ -n "$descend" ]; then
    if [ "$is_repo" = 1 ]; then
      case "$descend" in
        written\ within*|held\ open*|recent\ or\ unverified*) log "KEEP $p: $descend" ;;
        *) preserve_hold "$p" "$descend" ;;
      esac
      return
    fi
    log "KEEP $p: folder of units kept ($descend); each child judged on its own"
    local child
    for child in "$p"/* "$p"/.[!.]* "$p"/..?*; do
      { [ -e "$child" ] || [ -L "$child" ]; } || continue
      preserve_unit "$child"
    done
    return
  fi
  for repo in ${repos[@]+"${repos[@]}"}; do
    if [ "$DRY_RUN" != 1 ] && ! preserve_root_has_room; then
      preserve_hold "$p" "preserve root $PRESERVE_ROOT is past its watched mark"; return
    fi
    if ! preserve_repo "$repo" "$p"; then preserve_hold "$p" "$PRESERVE_REASON ($repo)"; return; fi
    heads+=("$PRESERVED_HEAD"); ref_hashes+=("$PRESERVED_REFS_HASH"); copies="$copies${copies:+ }$PRESERVED_DIR"
  done
  if [ -n "$bundles" ]; then
    if [ "$DRY_RUN" != 1 ] && ! preserve_root_has_room; then
      preserve_hold "$p" "preserve root $PRESERVE_ROOT is past its watched mark"; return
    fi
    if ! preserve_bundles "$p" "$bundles"; then preserve_hold "$p" "$PRESERVE_REASON"; return; fi
    copies="$copies${copies:+ }$PRESERVED_DIR"
  fi
  bytes="$(du_bytes "$p")"
  if [ "$DRY_RUN" = 1 ]; then
    log "DRYRUN would: retire $p after preserving ${#repos[@]} repositories (${bytes:-unknown} bytes)"
    tally "preserve-retire ${p%/*}" "$bytes"
    return
  fi
  snapshot_open; snapshot_docker
  if ! is_worktree_idle "$p" || is_open "$p" || [ "$DOCKER_OK" != 1 ] || is_docker_mount "$p" || ! lender_check "$p" ||
     ! link_lender_check "$p"; then
    preserve_hold "$p" "changed or active before retire (copies kept: $copies)"; return
  fi
  i=0
  for repo in ${repos[@]+"${repos[@]}"}; do
    gitdir="$(rgit "$repo" rev-parse --absolute-git-dir 2>/dev/null)" || { preserve_hold "$p" "Git metadata changed before retire ($repo)"; return; }
    if [ -f "$gitdir/locked" ] || ! git_head_idle "$repo" || [ "$(rgit "$repo" rev-parse --verify HEAD 2>/dev/null)" != "${heads[$i]}" ]; then
      preserve_hold "$p" "HEAD moved or worktree locked before retire ($repo; copies kept: $copies)"; return
    fi
    if ! found="$(rgit "$repo" for-each-ref --format='%(objectname) %(refname)' 2>/dev/null | rgit "$repo" hash-object --stdin)" || [ "$found" != "${ref_hashes[$i]}" ]; then
      preserve_hold "$p" "Git refs moved or became unreadable before retire ($repo; copies kept: $copies)"; return
    fi
    i=$(( i + 1 ))
  done
  if ! audit_writable; then preserve_hold "$p" "audit log unwritable ($AUDIT_LOG)"; return; fi
  log "REMOVE $p: preserved then retired (${bytes:-unknown} bytes; copies: $copies)"
  # A linked worktree of a repository outside the unit (a live checkout's) leaves through its owner's Git.
  for repo in ${repos[@]+"${repos[@]}"}; do
    [ -f "$repo/.git" ] || continue
    gitdir="$(rgit "$repo" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || continue
    case "$gitdir" in "$p"/*|"$pp"/*) continue ;; esac
    if [ "${gitdir##*/}" = .git ] && rgit "${gitdir%/.git}" worktree remove --force -- "$repo" 2>/dev/null; then
      rgit "${gitdir%/.git}" worktree prune 2>/dev/null || true
    elif [ "${gitdir##*/}" = .git ] || ! rgit "$repo" worktree remove --force -- "$repo" 2>/dev/null; then
      preserve_hold "$p" "git worktree remove failed; no recursive filesystem fallback (copies kept: $copies)"; return
    fi
  done
  if [ -e "$p" ] && ! rm -rf -- "$p"; then preserve_hold "$p" "unit removal failed (copies kept: $copies)"; return; fi
  PRESERVE_RETIRED=$(( PRESERVE_RETIRED + 1 ))
  tally "preserve-retire ${p%/*}" "$bytes"
}
# A unit a symlink outside it points into (a linked-to node_modules) is a lender; links are never followed.
LINKS=""; LINKS_OK=1; LINK_LENDERS=(); LINKS_DENIED=""
snapshot_links() {
  local root
  LINKS=""; LINKS_OK=1; LINKS_DENIED=""
  while IFS= read -r root; do
    root="${root%/}"
    [ -n "$root" ] && [ -d "$root" ] && [ ! -L "$root" ] || continue
    scan_links "$root" -xdev \( -name .git -o \( -name node_modules -type d \) \) -prune -o -type l || { LINKS_OK=0; return; }
    LINKS="$LINKS$SCAN_OUT"; LINKS_DENIED="$LINKS_DENIED$SCAN_DENIED"
  done < <(printf '%s\n%s\n' "$PRESERVE_ROOTS" "$LIVE_CHECKOUTS" | tr ':' '\n' | awk 'NF && !seen[$0]++')
}
link_lender_check() {   # fails with SCRATCH_REASON when a live link outside unit $1 points into it
  local p="$1" pp link borrowers=""
  if [ "$LINKS_OK" != 1 ]; then SCRATCH_REASON="symlink scan failed (unknown)"; return 1; fi
  if link="$(denied_inside "$LINKS_DENIED" "$p")"; then SCRATCH_REASON="symlink scan refused at $link (unknown)"; return 1; fi
  pp="$(cd -P -- "$p" 2>/dev/null && pwd -P)" || pp="$p"
  while IFS= read -r link; do
    [ -n "$link" ] && [ -L "$link" ] && borrowers="$borrowers${borrowers:+, }$link"
  done < <(links_into "$LINKS" "$p" "$pp")
  [ -z "$borrowers" ] || { SCRATCH_REASON="lends files to symlinks $borrowers"; return 1; }
}
ruling_remove_plain() {
  local summary_class=ruling summary_path="$1"
  local c="$1" n="$2" status bytes seed_reason
  local IDLE_MINUTES="$SCRATCH_IDLE_MINUTES"
  if keep_marker "$c"; then preserve_hold "$c" "scratch keep marker"; return; fi
  if ! scan_find "$c" ! -user "$RUN_UID" -print -quit || [ -n "$SCAN_OUT$SCAN_DENIED" ]; then
    preserve_hold "$c" "foreign-owned or unreadable content"; return
  fi
  if seed_reason=$(rmd_dependency_seed_risk "$c"); then preserve_hold "$c" "$seed_reason"; return; fi
  is_worktree_idle "$c"; status=$?
  case "$status" in
    0) ;;
    1) log "KEEP $c: written within ${IDLE_MINUTES} min"; return ;;
    *) preserve_hold "$c" "activity probe failed (unknown)"; return ;;
  esac
  if is_open "$c"; then log "KEEP $c: held open by a process"; return; fi
  if [ "$DOCKER_OK" != 1 ] || is_docker_mount "$c"; then preserve_hold "$c" "Docker mount or snapshot failed ($DOCKER_PATH_REASON)"; return; fi
  bytes="$(du_bytes "$c")"
  log "REMOVE $c: idle scratch retired under the operator ruling of 2026-10-23"
  act rm -rf -- "$c" && tally "ruling $n" "$bytes"
}
ruling_retire() {
  local n c
  while IFS= read -r n; do
    n="${n%/}"
    [ -n "$n" ] && [ -d "$n" ] && [ ! -L "$n" ] || continue
    log "MARKER-RULING $n: operator 2026-10-23: retire idle operator/wt-* worktrees and top-level tmp, tmp-*, t3.*; keep everything else (an active operator session whose plan records holds)"
    for c in "$n"/operator/wt-* "$n"/tmp "$n"/tmp-* "$n"/t3.*; do
      [ -d "$c" ] && [ ! -L "$c" ] || continue
      RULING_CHILD="$c"
      if scan_find "$c" -name node_modules -prune -o \( -name .git -o -name '*.bundle' \) -print -quit && [ -z "$SCAN_OUT" ]; then
        ruling_remove_plain "$c" "$n"
      else
        preserve_unit "$c"
      fi
      RULING_CHILD=""
    done
  done < <(printf '%s\n' "$RULING_NAMESPACES" | tr ':' '\n' | awk 'NF && !seen[$0]++')
}
preserve_then_retire() {
  local summary_class=preserve-retire summary_path=""
  local root unit retired_before lender
  [ -n "$PRESERVE_ROOTS" ] || return 0
  if [ -L "$PRESERVE_ROOT" ]; then log "REFUSE preserve-then-retire: $PRESERVE_ROOT is a symbolic link"; return; fi
  if [ "$OPEN_OK" != 1 ]; then log "REFUSE preserve-then-retire: $OPEN_FAILURE — keeping everything (fail closed)"; return; fi
  if [ "$DRY_RUN" != 1 ]; then
    if ! mkdir -p -- "$PRESERVE_ROOT" 2>/dev/null || ! chmod 700 "$PRESERVE_ROOT" 2>/dev/null; then
      log "REFUSE preserve-then-retire: cannot create $PRESERVE_ROOT"; return
    fi
    preserve_root_mark
  fi
  log "rmd-host-cleanup: preserve-then-retire over ${PRESERVE_ROOTS} into $PRESERVE_ROOT (copies expire after $RETAIN_DAYS days)"
  snapshot_links
  retired_before="$PRESERVE_RETIRED"
  while IFS= read -r root; do
    root="${root%/}"
    [ -n "$root" ] && [ -d "$root" ] && [ ! -L "$root" ] || continue
    for unit in "$root"/* "$root"/.[!.]* "$root"/..?*; do
      { [ -e "$unit" ] || [ -L "$unit" ]; } || continue
      summary_path="$unit"
      preserve_unit "$unit"
    done
  done < <(printf '%s\n' "$PRESERVE_ROOTS" | tr ':' '\n' | awk 'NF && !seen[$0]++')
  ruling_retire
  while [ "${#LINK_LENDERS[@]}" -gt 0 ] && [ "$PRESERVE_RETIRED" != "$retired_before" ]; do
    retired_before="$PRESERVE_RETIRED"
    set -- "${LINK_LENDERS[@]}"; LINK_LENDERS=()
    for lender in "$@"; do
      if ruling_namespace "$lender"; then RULING_CHILD="$lender"; fi
      summary_path="$lender"
      preserve_unit "$lender"; RULING_CHILD=""
    done
  done
  log "rmd-host-cleanup: preserve-then-retire retired $PRESERVE_RETIRED units, held $PRESERVE_HELD"
}

# ── dump housekeeping (the Mac rule, JANITOR.md). A resumable root (Codex sessions) is compressed to
# `.zst`, which Codex resumes (it cannot resume `.gz`), and is never deleted from.
DUMP_COMPRESSED=0; DUMP_EXPIRED=0; DUMP_ESTIMATE_DEADLINE=""
dump_in_repo() {   # true when an ancestor of file $1, up to root $2, is a repository
  local d="${1%/*}" stop="$2"
  while :; do
    if [ -e "$d/.git" ] || { [ -f "$d/HEAD" ] && [ -d "$d/objects" ] && [ -d "$d/refs" ]; }; then return 0; fi
    [ "$d" = "$stop" ] && return 1
    case "$d" in "$stop"/*) d="${d%/*}" ;; *) return 0 ;; esac
  done
}
file_sig() { stat -c '%s %Y' -- "$1" 2>/dev/null || stat -f '%z %m' -- "$1" 2>/dev/null; }
dump_pack() {
  local ext="$1" path="$2"; shift 2
  if [ "$ext" = zst ]; then "$@" zstd -q -3 -c -- "$path"; else "$@" gzip -6 -c -- "$path"; fi
}
dump_unpack() { if [ "$1" = zst ]; then zstd -q -dc -- "$2"; else gzip -dc -- "$2"; fi; }
compress_dump() {   # compress_dump <file> <root> <gz|zst>
  local f="$1" root="$2" ext="$3" tmp="$1.$3.incoming" before after mode orig packed tool=gzip
  [ "$ext" = zst ] && tool=zstd
  if [ -e "$tmp" ] || [ -L "$tmp" ] || [ -e "$f.gz" ] || [ -L "$f.gz" ] || [ -e "$f.zst" ] || [ -L "$f.zst" ]; then
    log "KEEP $f: a compressed copy is already beside it"; return
  fi
  if ! command -v "$tool" >/dev/null 2>&1; then log "KEEP $f: $tool unavailable"; return; fi
  orig="$(wc -c < "$f" | tr -d ' ')"
  if [ "$DRY_RUN" = 1 ]; then
    log "DRYRUN would: $tool $f (${orig} bytes; idle dump)"
    # Stream an estimate without writing a copy. Bound both the per-file and pass-wide work.
    if [ -z "$DUMP_ESTIMATE_DEADLINE" ]; then DUMP_ESTIMATE_DEADLINE=$(( SECONDS + 5 )); fi
    if [ "$SECONDS" -lt "$DUMP_ESTIMATE_DEADLINE" ] &&
      packed="$(dump_pack "$ext" "$f" timeout -k 1s 1s 2>/dev/null </dev/null | wc -c | tr -d ' ')"; then
      tally "dumps-$tool $root" "$(( orig > packed ? orig - packed : 0 ))" "$f" partial
    else
      summary_reclaim "dumps-$tool" unknown "$f" partial
    fi
    return
  fi
  before="$(file_sig "$f")" || { log "KEEP $f: stat failed (unknown)"; return; }
  if ! dump_pack "$ext" "$f" > "$tmp" 2>/dev/null </dev/null || ! dump_unpack "$ext" "$tmp" 2>/dev/null </dev/null | cmp -s - "$f"; then
    rm -f -- "$tmp"; log "KEEP $f: compression read-back failed"; return
  fi
  after="$(file_sig "$f")"
  if [ "$before" != "$after" ]; then rm -f -- "$tmp"; log "KEEP $f: changed while compressing"; return; fi
  mode="$(stat -c %a -- "$f" 2>/dev/null || stat -f %Lp -- "$f" 2>/dev/null)" && chmod "$mode" "$tmp" 2>/dev/null
  if ! touch -r "$f" -- "$tmp" 2>/dev/null || ! audit_writable || ! mv -n -- "$tmp" "$f.$ext" 2>/dev/null || [ -e "$tmp" ]; then
    rm -f -- "$tmp"; log "KEEP $f: could not place $f.$ext"; return
  fi
  packed="$(wc -c < "$f.$ext" | tr -d ' ')"
  log "PRUNE $f: $(( orig - packed )) bytes, compressed beside itself as $f.$ext after a full read-back"
  { mkdir -p -- "$(dirname -- "$DUMP_RECEIPT")" && printf '%s\t%s\n' "$f.$ext" "$packed" >> "$DUMP_RECEIPT"; } 2>/dev/null ||
    summary_path="$f.$ext" log "KEEP $f.$ext: compression receipt unwritable; this copy will not expire"
  if rm -f -- "$f"; then DUMP_COMPRESSED=$(( DUMP_COMPRESSED + 1 )); tally "dumps-$tool $root" "$(( orig - packed ))" "$f" partial; fi
}
# A dump is a file of at least DUMP_MIN_MB, never inside a repository or an installed package/toolchain tree.
dump_excluded() {   # dump_excluded <file> <root>
  local d="${1%/*}" stop="$2" x
  while :; do
    if [ -e "$d/.git" ] || [ -e "$d/pyvenv.cfg" ] || { [ -f "$d/HEAD" ] && [ -d "$d/objects" ] && [ -d "$d/refs" ]; }; then return 0; fi
    case "${d##*/}" in docker|containerd|node_modules|site-packages|dist-packages|*.dist-info|*.egg-info|.cargo|.rustup|.venv|venv) return 0 ;; esac
    case "$d/" in */lib/python[0-9]*/*|*/pkg/mod/*) return 0 ;; esac
    for x in "$d"/lib/python[0-9]*; do [ -d "$x" ] && return 0; done
    [ "$d" = "$stop" ] && return 1
    case "$d" in "$stop"/*) d="${d%/*}" ;; *) return 0 ;; esac
  done
}
DUMP_RECEIPT="${RMD_CLEANUP_DUMP_RECEIPT:-$CLEAN_HOME/.local/state/remudero/janitor-compressed.tsv}"
# W1-T15865: the receipt is read once a pass; a packed file is sized only when its path is listed.
DUMP_RECEIPT_TEXT=""
dump_receipted() {
  case "$DUMP_RECEIPT_TEXT" in *$'\n'"$1"$'\t'*) ;; *) return 1 ;; esac
  case "$DUMP_RECEIPT_TEXT" in *$'\n'"$1"$'\t'"$(wc -c < "$1" | tr -d ' ')"$'\n'*) return 0 ;; esac
  return 1
}
# W1-T15799: one walk per root (its units are the start points, 512 a walk), not two walks per unit.
dump_walk() {   # dump_walk <root> <resumable 0|1> <unit>...
  local root="$1" only="$2" f summary_path="" bytes idle_m="$IDLE_MINUTES" keep_m=$(( DUMP_RETAIN_DAYS * 1440 ))
  local min_c=$(( DUMP_MIN_MB * 1048576 - 1 ))
  local -a plain=(-name "*.json") packed=(-name "*.json.gz" -o -name "*.json.zst")
  local -a prune=(\( -name docker -o -name containerd -o -name node_modules -o -name .git -o -name site-packages -o -name dist-packages -o -name .venv -o -name venv
                     -o -name '*.dist-info' -o -name '*.egg-info' -o -name .cargo -o -name .rustup -o -path '*/lib/python[0-9]*'
                     -o -path '*/pkg/mod' \) -prune)
  local s
  for s in jsonl ndjson log lcov info; do
    plain+=(-o -name "*.$s"); packed+=(-o -name "*.$s.gz" -o -name "*.$s.zst")
  done
  shift 2
  while [ "$#" -gt 0 ]; do
    local -a units=("${@:1:512}")
    shift "$(( $# < 512 ? $# : 512 ))"
    if [ "$only" != 1 ]; then
      while IFS= read -r f; do
        [ -n "$f" ] && [ -f "$f" ] && [ ! -L "$f" ] || continue
        # Only a copy this janitor compressed expires: judge the receipt before any per-file check.
        case "$f" in *.gz|*.zst) dump_receipted "$f" || continue ;; esac
        keep_container_path "$f" && continue
        dump_excluded "$f" "$root" && continue
        [ "$(owner_uid "$f")" = "$RUN_UID" ] || continue
        summary_path="$f"
        if is_open "$f"; then log "KEEP $f: held open by a process"; continue; fi
        bytes="$(du_bytes "$f")"
        log "REMOVE $f: dump unchanged ${DUMP_RETAIN_DAYS} days"
        if act rm -f -- "$f"; then DUMP_EXPIRED=$(( DUMP_EXPIRED + 1 )); tally "dumps-expire $root" "$bytes"; fi
      done < <($FIND_CMD "${units[@]}" -xdev "${prune[@]}" -o -type f \( \( \( "${plain[@]}" \) -size "+${min_c}c" \) -o \( "${packed[@]}" \) \) \
                 ! -mmin "-$idle_m" ! -cmin "-$idle_m" -mmin "+$keep_m" -print 2>/dev/null)
    fi
    while IFS= read -r f; do
      [ -n "$f" ] && [ -f "$f" ] && [ ! -L "$f" ] || continue
      summary_path="$f"
      keep_container_path "$f" && continue
      dump_excluded "$f" "$root" && continue
      [ "$(owner_uid "$f")" = "$RUN_UID" ] || continue
      if is_open "$f"; then log "KEEP $f: held open by a process"; continue; fi
      if [ "$only" = 1 ]; then compress_dump "$f" "$root" zst; else compress_dump "$f" "$root" gz; fi
    done < <($FIND_CMD "${units[@]}" -xdev "${prune[@]}" -o -type f \( "${plain[@]}" \) \
               ! -mmin "-$idle_m" ! -cmin "-$idle_m" -size "+${min_c}c" -print 2>/dev/null)
  done
}
dump_housekeeping() {
  local summary_class=dumps
  local root unit
  local -a units
  [ -n "$DUMP_ROOTS$DUMP_RESUMABLE_ROOTS" ] || return 0
  DUMP_RECEIPT_TEXT=""
  if [ -f "$DUMP_RECEIPT" ]; then DUMP_RECEIPT_TEXT=$'\n'"$(cat -- "$DUMP_RECEIPT" 2>/dev/null)"$'\n'; fi
  if [ "$OPEN_OK" != 1 ]; then log "REFUSE dump housekeeping: $OPEN_FAILURE — keeping everything (fail closed)"; return; fi
  while IFS= read -r root; do
    root="${root%/}"
    [ -n "$root" ] && [ -d "$root" ] && [ ! -L "$root" ] || continue
    units=()
    for unit in "$root"/* "$root"/.[!.]* "$root"/..?*; do
      { [ -e "$unit" ] && [ ! -L "$unit" ]; } || continue
      preserve_skip "$unit" && continue
      [ "$(owner_uid "$unit")" = "$RUN_UID" ] || continue
      ! keep_marker "$unit" || continue
      is_protected_worktree "$unit" && continue
      units+=("$unit")
    done
    [ "${#units[@]}" -eq 0 ] || dump_walk "$root" 0 "${units[@]}"
  done < <(printf '%s\n' "$DUMP_ROOTS" | tr ':' '\n' | awk 'NF && !seen[$0]++')
  while IFS= read -r root; do
    root="${root%/}"
    [ -n "$root" ] && [ -d "$root" ] && [ ! -L "$root" ] || continue
    [ "$(owner_uid "$root")" = "$RUN_UID" ] || { summary_path="$root" log "KEEP $root: resumable dump root is not the pass identity's own"; continue; }
    dump_walk "$root" 1 "$root"
  done < <(printf '%s\n' "$DUMP_RESUMABLE_ROOTS" | tr ':' '\n' | awk 'NF && !seen[$0]++')
  log "rmd-host-cleanup: dump housekeeping compressed $DUMP_COMPRESSED and expired $DUMP_EXPIRED dumps"
}

# ── retention (ruling 2026-10-23): each top-level file, or entry inside a top-level folder, of an
# archive root expires once unchanged (mtime and ctime) for RETAIN_DAYS; roots reaching live data are refused.
retain_root_ok() {
  local r="$1" c cs
  case "$r" in /*) ;; *) RETAIN_REASON="not an absolute path"; return 1 ;; esac
  [ "$r" != / ] || { RETAIN_REASON="is /"; return 1; }
  case "$r/" in */host-cleanup-validation-bundles-*) RETAIN_REASON="a live validation-bundles tree"; return 1 ;; esac
  if [ -L "$r" ] || [ ! -d "$r" ]; then RETAIN_REASON="not a regular directory"; return 1; fi
  for c in "$STATE_DISK" "$SCRATCH_DISK" "$CLEAN_HOME" "$ROOT_FS" /tmp "$PRESERVE_ROOTS"; do
    while IFS= read -r cs; do
      [ -n "$cs" ] || continue
      cs="${cs%/}/"
      case "$cs" in "$r/"|"$r/"*) RETAIN_REASON="contains $cs"; return 1 ;; esac
    done < <(printf '%s\n' "$c" | tr ':' '\n')
  done
}
expire_entry() {   # expire_entry <entry> <days> <tally key> <why>
  local summary_class="${3%% *}" summary_path="$1"
  local e="$1" days="$2" key="$3" why="$4" m recent bytes
  keep_container_path "$e" && return
  [ -e "$e" ] && [ ! -L "$e" ] || return 0
  case "${e##*/}" in host-cleanup-validation-bundles-*) return 0 ;; esac
  m=$(( days * 1440 ))
  if ! recent="$($FIND_CMD "$e" \( -mmin "-$m" -o -cmin "-$m" \) -print -quit 2>/dev/null)"; then
    log "KEEP $e: age probe failed (unknown)"; return 0
  fi
  [ -z "$recent" ] || return 0
  if is_open "$e"; then log "KEEP $e: held open by a process"; return 0; fi
  bytes="$(du_bytes "$e")"
  log "REMOVE $e: $why"
  if act rm -rf -- "$e"; then tally "$key" "$bytes"; else log "KEEP $e: removal failed"; fi
}
expire_dated_root() {
  local summary_class=retention summary_path=""
  local root="${1%/}" e c RETAIN_REASON="" why="archived copy unchanged ${RETAIN_DAYS} days (operator ruling 2026-10-23)"
  [ -e "$root" ] || return 0
  if ! retain_root_ok "$root"; then log "REFUSE retention $root: $RETAIN_REASON"; return; fi
  for e in "$root"/* "$root"/.[!.]* "$root"/..?*; do
    [ -e "$e" ] && [ ! -L "$e" ] || continue
    case "${e##*/}" in host-cleanup-validation-bundles-*) continue ;; esac
    summary_path="$e"
    keep_container_path "$e" && continue
    if [ -d "$e" ]; then
      if [ "$RUN_UID" != 0 ] && [ ! -w "$e" ]; then log "KEEP $e: its expired entries are the root pass's (folder not writable by uid $RUN_UID)"; continue; fi
      for c in "$e"/* "$e"/.[!.]* "$e"/..?*; do
        [ -e "$c" ] && [ ! -L "$c" ] || continue
        expire_entry "$c" "$RETAIN_DAYS" "retention $root" "$why"
      done
      if [ -r "$e" ] && [ -z "$(ls -A -- "$e" 2>/dev/null)" ] && is_idle "$e"; then
        log "REMOVE $e: emptied archive folder"; act rmdir -- "$e"
      fi
    else
      if [ "$RUN_UID" != 0 ] && [ ! -w "$root" ]; then log "KEEP $e: expired entries here are the root pass's"; continue; fi
      expire_entry "$e" "$RETAIN_DAYS" "retention $root" "$why"
    fi
  done
}
expire_preserved_copies() {
  local summary_class=retention summary_path="" e root bytes
  local -a roots=("$PRESERVE_ROOT")
  [ "$HELD_PRESERVE_ROOT" = "$PRESERVE_ROOT" ] || roots+=("$HELD_PRESERVE_ROOT")
  for root in "${roots[@]}"; do
    [ -d "$root" ] && [ ! -L "$root" ] || continue
    for e in "$root"/*@[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z \
             "$root"/*@[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.held \
             "$root"/*@[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z.orphan "$root"/.incoming-*; do
      [ -d "$e" ] && [ ! -L "$e" ] || continue
      summary_path="$e"
      keep_container_path "$e" && continue
      [ "$(owner_uid "$e")" = "$RUN_UID" ] || continue   # only copies this identity made
      case "${e##*/}" in
        .incoming-*)   # an interrupted copy never counted as one; it goes once idle
          if is_idle "$e" && ! is_open "$e"; then
            bytes="$(du_bytes "$e")"
            log "REMOVE $e: interrupted preservation"
            act rm -rf -- "$e" && tally "retention $root" "$bytes"
          fi ;;
        *) expire_entry "$e" "$RETAIN_DAYS" "retention $root" "preserved copy older than ${RETAIN_DAYS} days (operator ruling 2026-10-23)" ;;
      esac
    done
  done
}
# Codex rollout logs. On Azure ~/.codex IS $STATE_DISK/agent-codex (one bind mount), so these are
# the same files DUMP_RESUMABLE_ROOTS keeps uncompressed for a resume; a resume happens within its
# run, never a week later. On 2026-11-07 18,426 logs idle over 7 days held 10 GB of /mnt/rmd.
keep_codex_session_dirs() {
  local dir
  summary_skip_keep=1 log "KEEP $CLEAN_HOME/.codex: $1"
  for dir in "$CLEAN_HOME/.codex/sessions" "$CLEAN_HOME/.codex/archived_sessions"; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    summary_keep_path codex-sessions "$dir"
  done
}
sweep_codex_sessions() {
  local summary_class=codex-sessions summary_path=""
  local dir f bytes id mounts source dest extra resolved identity held hold_reason i cursor suffix
  local -a source_ids=() destinations=()
  [ "$CODEX_SESSION_DAYS" -gt 0 ] || return 0
  [ -d "$CLEAN_HOME/.codex/sessions" ] || [ -d "$CLEAN_HOME/.codex/archived_sessions" ] || return 0
  snapshot_docker
  if [ "$DOCKER_OK" != 1 ]; then keep_codex_session_dirs "$DOCKER_PATH_REASON $DOCKER_FAIL_NOTE"; return; fi
  snapshot_open
  if [ "$OPEN_OK" != 1 ]; then keep_codex_session_dirs "$OPEN_FAILURE (fail closed)"; return; fi
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    if ! mounts="$($DOCKER_CMD inspect --format '{{range .Mounts}}{{printf "%s\t%s\n" .Source .Destination}}{{end}}' "$id" 2>/dev/null)"; then
      keep_codex_session_dirs "container log aliases unreadable (fail closed)"; return
    fi
    while IFS=$'\t' read -r source dest extra; do
      [ -n "$source$dest$extra" ] || continue
      case "$source:$dest" in /*:/*) ;; *) keep_codex_session_dirs "container log aliases invalid (fail closed)"; return ;; esac
      [ -z "$extra" ] || { keep_codex_session_dirs "container log aliases invalid (fail closed)"; return; }
      [ -d "$source" ] || continue
      identity="$(container_path_identity "$source")" || { keep_codex_session_dirs "mount source unreadable: container=$(docker_container_name "$id") source=$source read=$identity (fail closed)"; return; }
      source_ids+=("$identity"); destinations+=("${dest%/}")
    done <<< "$mounts"
  done <<< "$DOCKER_IDS"
  for dir in "$CLEAN_HOME/.codex/sessions" "$CLEAN_HOME/.codex/archived_sessions"; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    while IFS= read -r -d '' f; do
      summary_path="$f"
      # A mounted Codex HOME is expected; a bind-mounted log itself must still stay in place.
      identity="$(container_path_identity "$f")" || { log "KEEP $f: log identity unreadable: read=$identity (unknown)"; continue; }
      case "$DOCKER_IDENTITIES" in *"|$identity|"*) log "KEEP $f: running container mount"; continue ;; esac
      resolved="$(cd -P -- "${f%/*}" 2>&1 && pwd -P)" || { log "KEEP $f: log parent unreadable: path=${f%/*} read=$resolved (unknown)"; continue; }
      resolved="$resolved/${f##*/}"; held=0; hold_reason=""
      if is_open "$f" || is_open "$resolved"; then held=1; fi
      if [ "${#source_ids[@]}" -gt 0 ]; then
        cursor="${resolved%/*}"; suffix="/${resolved##*/}"
        while :; do
          identity="$(container_path_identity "$cursor")" || { held=1; hold_reason="parent path identity unreadable: path=$cursor read=$identity"; break; }
          for i in "${!source_ids[@]}"; do
            if [ "$identity" = "${source_ids[$i]}" ] && is_open "${destinations[$i]}$suffix"; then held=1; fi
          done
          [ "$cursor" = / ] && break
          suffix="/${cursor##*/}$suffix"; cursor="${cursor%/*}"; [ -n "$cursor" ] || cursor=/
        done
      fi
      if [ "$held" = 1 ]; then log "KEEP $f: ${hold_reason:-held open by a process}"; continue; fi
      bytes="$(du_bytes "$f")"
      log "REMOVE $f: Codex session log idle ${CODEX_SESSION_DAYS} days"
      act rm -f -- "$f" && tally "codex-sessions $dir" "$bytes"
    done < <($FIND_CMD -P "$dir" -xdev -type f \( -name 'rollout-*.jsonl' -o -name 'rollout-*.jsonl.zst' -o -name 'rollout-*.jsonl.gz' \) \
               -mmin "+$(( CODEX_SESSION_DAYS * 1440 ))" -cmin "+$(( CODEX_SESSION_DAYS * 1440 ))" -print0 2>/dev/null)
  done
}

# ── W1-T15017: idle fleet transcripts are ARCHIVED off the state disk, never deleted ──
# Each store (active, older) is judged on its own: its own resume history, window, receipt identity and
# MANIFEST under <archive root>/<label>/. Nothing moves unless the archive root is on another disk than the
# state disk, scratch storage and the store, the store is enrolled (W1-T15446) with its exclusive claim
# held on fd 6, and every protected writer cgroup is empty. A source is removed only after its copy is
# byte-verified, synced and listed in the private MANIFEST, and is revalidated under the claim.
FLEET_ARCHIVE_DIR=""
FLEET_GAP_SECONDS=0
fleet_file_sig() { stat -c '%s:%Y:%d:%i' -- "$1" 2>/dev/null || stat -f '%z:%m:%d:%i' -- "$1" 2>/dev/null; }
fleet_sync() { sync -- "$1" 2>/dev/null || sync; }
fleet_sha256() {
  local out
  if command -v sha256sum >/dev/null 2>&1; then out="$(sha256sum -- "$1" 2>/dev/null)" || return 1
  elif command -v shasum >/dev/null 2>&1; then out="$(shasum -a 256 -- "$1" 2>/dev/null)" || return 1
  else return 1; fi
  printf '%s\n' "${out%% *}"
}
fleet_archive_root_verified() {
  local root="${CLAUDE_FLEET_ARCHIVE_ROOT%/}" probe arch state scratch
  FLEET_ARCHIVE_DIR=""
  case "$root" in
    /?*) ;;
    *) log "REFUSE claude fleet archive: root '$CLAUDE_FLEET_ARCHIVE_ROOT' is not an absolute path (nothing moved)"; return 1 ;;
  esac
  if [ -L "$root" ]; then log "REFUSE claude fleet archive: root $root is a symlink (nothing moved)"; return 1; fi
  probe="$root"
  while [ ! -e "$probe" ] && [ "$probe" != / ] && [ "$probe" != . ]; do probe="$(dirname "$probe")"; done
  arch="$(fs_id "$probe")"; state="$(fs_id "$STATE_DISK")"; scratch="$(fs_id "$SCRATCH_DISK")"
  if [ -z "$arch" ] || [ -z "$state" ] || [ -z "$scratch" ]; then
    log "REFUSE claude fleet archive: cannot determine the disk of $root, $STATE_DISK or $SCRATCH_DISK (nothing moved)"; return 1
  fi
  if [ "$arch" = "$state" ]; then
    log "REFUSE claude fleet archive: root $root is on the state disk $STATE_DISK — it frees nothing there (nothing moved)"; return 1
  fi
  if [ "$arch" = "$scratch" ]; then
    log "REFUSE claude fleet archive: root $root is on scratch storage $SCRATCH_DISK, which a deallocate wipes (nothing moved)"; return 1
  fi
  FLEET_ARCHIVE_DIR="$root"
}
# 0 only when every configured writer cgroup, and every cgroup beneath it, lists no process: a detached
# descendant that closed its inherited lock descriptor is still a member of its writer's cgroup.
fleet_writer_cgroups_empty() {
  local cg procs content seen=0
  if [ -z "$CLAUDE_WRITER_CGROUPS" ]; then STORE_REASON="no protected writer cgroup is named, so a writer outside the lock cannot be excluded"; return 1; fi
  while IFS= read -r cg; do
    [ -n "$cg" ] || continue
    if [ ! -d "$cg" ] || [ -L "$cg" ]; then STORE_REASON="protected writer cgroup $cg is unreadable"; return 1; fi
    while IFS= read -r -d '' procs; do
      seen=1
      content="$(cat -- "$procs" 2>/dev/null)" || { STORE_REASON="protected writer cgroup member list $procs is unreadable"; return 1; }
      if [ -n "$content" ]; then STORE_REASON="a writer process is still in protected cgroup $cg"; return 1; fi
    done < <(find -P "$cg" -name cgroup.procs -print0 2>/dev/null)
  done < <(printf '%s\n' "$CLAUDE_WRITER_CGROUPS" | tr ':' '\n')
  if [ "$seen" != 1 ]; then STORE_REASON="no protected writer cgroup lists its members"; return 1; fi
}
# Learn the largest gap between a transcript's last observed modification time and its next one. Sets
# FLEET_GAP_SECONDS; a dry run reads the history and writes nothing. Returns 1, leaving the history as it
# was, when the walk or the stored history could not be read in full.
fleet_observe_resumes() {
  local dir="$1" projects="$2" obs history="$1/resume-history" oldgap=0 out newhist=/dev/null
  if [ -e "$dir/resume-gap" ]; then
    oldgap="$(cat -- "$dir/resume-gap" 2>/dev/null)" || return 1
    case "$oldgap" in ""|*[!0-9]*) return 1 ;; esac
  fi
  [ -e "$history" ] || history=/dev/null
  obs="$($FIND_CMD -P "$projects" -xdev -type f -exec stat -c '%Y %n' -- {} + 2>/dev/null)" || return 1
  if [ "$DRY_RUN" != 1 ]; then newhist="$dir/resume-history.new"; rm -f -- "$newhist"; fi
  out="$(printf '%s\n' "$obs" | awk -v old="$oldgap" -v outfile="$newhist" -v prior="$history" '
    BEGIN { max = old + 0 }
    FILENAME == prior { i = index($0, "\t"); if (i > 0) seen[substr($0, i + 1)] = substr($0, 1, i - 1) + 0; next }
    { i = index($0, " "); if (i < 2) next; m = substr($0, 1, i - 1) + 0; p = substr($0, i + 1)
      if (m <= 0 || p == "") next
      if ((p in seen) && m > seen[p] && m - seen[p] > max) max = m - seen[p]
      printf "%s\t%s\n", m, p > outfile }
    END { print max }' "$history" -)" || return 1
  case "$out" in ""|*[!0-9]*) return 1 ;; esac
  FLEET_GAP_SECONDS="$out"
  if [ "$DRY_RUN" != 1 ]; then
    [ -e "$newhist" ] || : > "$newhist" || return 1
    chmod 600 "$newhist" && mv -f -- "$newhist" "$dir/resume-history" || return 1
    printf '%s\n' "$out" > "$dir/resume-gap.new" && chmod 600 "$dir/resume-gap.new" &&
      mv -f -- "$dir/resume-gap.new" "$dir/resume-gap" || return 1
  fi
}
# One verified move. The claim on fd 6 is held by the caller from before the copy to after the removal.
fleet_archive_file() {
  local label="$1" store="$2" projects="$3" sdir="$4" window="$5" f="$6"
  local manifest="$sdir/MANIFEST" rel dest part pre post digest bytes stamp
  rel="${f#"$projects"/}"; dest="$sdir/files/$rel"
  pre="$(fleet_file_sig "$f")" || { log "KEEP $f: transcript unreadable (unknown)"; return; }
  [ ! -e "$dest" ] || dest="$dest.${pre#*:}"
  bytes="$(du_bytes "$f")"
  if [ "$DRY_RUN" = 1 ]; then
    log "DRYRUN would: archive $f to $dest"; tally "claude-fleet-archive $projects" "$bytes"; return
  fi
  part="$dest.partial.$$"
  if ! { ( umask 077; mkdir -p -- "$(dirname -- "$dest")" ) && cp -p -- "$f" "$part" && chmod 600 -- "$part" &&
         cmp -s -- "$f" "$part" && [ "$(fleet_file_sig "$f")" = "$pre" ]; }; then
    rm -f -- "$part"; log "KEEP $f: the $label archive copy did not verify against the original"; return
  fi
  if ! digest="$(fleet_sha256 "$part")" || ! mv -f -- "$part" "$dest"; then
    rm -f -- "$part" "$dest"; log "KEEP $f: the $label archive copy could not be recorded"; return
  fi
  stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if ! fleet_sync "$dest" || ! { ( umask 077; printf 'ARCHIVED\t%s\t%s\t%s\t%s\t%s\t%s\n' "$stamp" "$digest" "${pre%%:*}" "$rel" "$dest" "$label" >> "$manifest" ) ; } ||
     ! fleet_sync "$manifest"; then
    rm -f -- "$dest"; log "KEEP $f: the $label archive MANIFEST could not be written and synced"; return
  fi
  post="$(fleet_file_sig "$f")" || post=""
  if [ "$post" != "$pre" ] || [ -n "$($FIND_CMD "$f" \( -mmin "-$window" -o -cmin "-$window" \) -print -quit 2>/dev/null)" ] ||
     ! cmp -s -- "$f" "$dest" || ! store_enrollment_intact "$store" || ! claim_holds_lock "$store/$TRANSCRIPT_WRITER_LOCK" ||
     ! fleet_writer_cgroups_empty; then
    ( umask 077; printf 'RETAINED\t%s\t%s\t%s\t%s\n' "$stamp" "$rel" "$dest" "$label" >> "$manifest" ); fleet_sync "$manifest"
    rm -f -- "$dest"; log "KEEP $f: changed or writer-held after its $label archive copy was listed"; return
  fi
  log "ARCHIVE $f -> $dest: fleet Claude transcript idle past its $label window"
  if act rm -f -- "$f"; then tally "claude-fleet-archive $projects" "$bytes"
  else
    ( umask 077; printf 'RETAINED\t%s\t%s\t%s\t%s\n' "$stamp" "$rel" "$dest" "$label" >> "$manifest" ); fleet_sync "$manifest"
    rm -f -- "$dest"
  fi
}
# The store's claim is held from before its idle files are listed to after the last removal.
fleet_archive_claimed_store() {
  local label="$1" store="$2" projects="$3" real="$4" ident="$5"
  local sdir="$FLEET_ARCHIVE_DIR/$label" f rel identity window gap_minutes
  summary_path="$projects"
  if ! fleet_writer_cgroups_empty; then log "KEEP $projects: $STORE_REASON"; return; fi
  if [ "$DRY_RUN" != 1 ]; then
    ( umask 077; mkdir -p -- "$sdir/files" ) || { log "KEEP $projects: the $label archive folder cannot be created"; return; }
    [ -e "$sdir/store-id" ] || { ( umask 077; printf '%s\n' "$ident" > "$sdir/store-id" ) && fleet_sync "$sdir/store-id"; } ||
      { log "KEEP $projects: the $label archive receipt identity cannot be written"; return; }
  fi
  if ! fleet_observe_resumes "$sdir" "$projects"; then
    log "KEEP $projects: modification times or the $label resume history are unreadable (unknown)"; return
  fi
  gap_minutes=$(( (2 * FLEET_GAP_SECONDS + 59) / 60 )); window="$FLEET_ARCHIVE_FLOOR_MINUTES"
  [ "$gap_minutes" -le "$window" ] || window="$gap_minutes"
  while IFS= read -r -d '' f; do
    summary_path="$f"; rel="${f#"$projects"}"
    identity="$(container_path_identity "$f")" || { log "KEEP $f: transcript identity unreadable: read=$identity (unknown)"; continue; }
    case "$DOCKER_IDENTITIES" in *"|$identity|"*) log "KEEP $f: running container mount"; continue ;; esac
    if is_open "$f" || is_open "$real$rel" || { [ "$label" = active ] && is_open "$CLAUDE_FLEET_CONTAINER_PROJECTS$rel"; }; then
      log "KEEP $f: held open by a process"; continue
    fi
    fleet_archive_file "$label" "$store" "$projects" "$sdir" "$window" "$f"
  done < <($FIND_CMD -P "$projects" -xdev -type f -mmin "+$window" -cmin "+$window" -print0 2>/dev/null)
  summary_path="$projects"
  if [ -n "$($FIND_CMD -P "$projects" -xdev -mindepth 1 -type d -empty -mmin "+$window" -print -quit 2>/dev/null)" ]; then
    log "REMOVE $projects/*: empty transcript folders idle past their $label window"
    act $FIND_CMD -P "$projects" -xdev -mindepth 1 -depth -type d -empty -mmin "+$window" -delete
  fi
}
fleet_archive_store() {
  local label="$1" store="$2" projects="$2/projects" real ident src_dev arch_dev scratch_dev held
  [ -d "$store" ] && [ ! -L "$store" ] && [ -d "$projects" ] && [ ! -L "$projects" ] || return 0
  summary_path="$projects"
  real="$(cd -P -- "$projects" 2>&1 && pwd -P)" || { log "KEEP $projects: store path unreadable: read=$real (fail closed)"; return; }
  ident="$(container_path_identity "$store")" || { log "KEEP $projects: store identity unreadable: read=$ident (unknown)"; return; }
  case "$real/" in "$FLEET_ARCHIVE_DIR"/*) log "KEEP $projects: the archive root is inside the store"; return ;; esac
  case "$FLEET_ARCHIVE_DIR/" in "$real"/*|"${store%/}"/*) log "KEEP $projects: the archive root is inside the store"; return ;; esac
  src_dev="$(fs_id "$projects")"; arch_dev="$(fs_id "${FLEET_ARCHIVE_DIR}")"
  [ -n "$arch_dev" ] || arch_dev="$(fs_id "$(dirname -- "$FLEET_ARCHIVE_DIR")")"
  scratch_dev="$(fs_id "$SCRATCH_DISK")"
  if [ -z "$src_dev" ] || [ -z "$arch_dev" ]; then log "KEEP $projects: the disk of the store or its archive is unreadable (unknown)"; return; fi
  if [ "$src_dev" = "$arch_dev" ]; then log "KEEP $projects: the store shares a disk with the archive root"; return; fi
  if [ "$src_dev" = "$scratch_dev" ]; then log "KEEP $projects: the store is on scratch storage"; return; fi
  if [ -e "$FLEET_ARCHIVE_DIR/$label/store-id" ]; then
    held="$(cat -- "$FLEET_ARCHIVE_DIR/$label/store-id" 2>/dev/null)" || { log "KEEP $projects: the $label receipt identity is unreadable (unknown)"; return; }
    if [ "$held" != "$ident" ]; then log "KEEP $projects: the $label archive receipts belong to another store ($held, not $ident)"; return; fi
  fi
  if ! claim_transcript_store "$store"; then log "KEEP $projects: $STORE_REASON"; return; fi
  local verifier="$SCRIPT_DIR/rmd-transcript-enrollment.sh" reason
  if [ ! -f "$verifier" ]; then
    exec 6<&-
    log "KEEP $store ($label): enrollment verifier $verifier is missing"
    return
  fi
  if ! reason="$(bash "$verifier" verify --store "$store" --label "$label" --archive-root "$FLEET_ARCHIVE_DIR" --boot-id-file "${RMD_CLEANUP_BOOT_ID_FILE:-/proc/sys/kernel/random/boot_id}" 6<&- 2>&1)"; then
    exec 6<&-
    log "KEEP $store ($label): $reason"
    return
  fi
  fleet_archive_claimed_store "$label" "$store" "$projects" "$real" "$ident"
  exec 6<&-
}
sweep_claude_fleet_archive() {
  local summary_class=claude-fleet-archive summary_path="$CLAUDE_FLEET_STORE/projects" active older
  fleet_archive_root_verified || return 0
  snapshot_docker
  if [ "$DOCKER_OK" != 1 ]; then log "KEEP $summary_path: $DOCKER_PATH_REASON $DOCKER_FAIL_NOTE"; return; fi
  snapshot_open
  if [ "$OPEN_OK" != 1 ]; then log "KEEP $summary_path: $OPEN_FAILURE (fail closed)"; return; fi
  fleet_archive_store active "$CLAUDE_FLEET_STORE"
  if [ -n "$CLAUDE_FLEET_OLDER_STORE" ]; then
    active="$(container_path_identity "$CLAUDE_FLEET_STORE" 2>/dev/null)" || active=""
    older="$(container_path_identity "$CLAUDE_FLEET_OLDER_STORE" 2>/dev/null)" || older=""
    if [ -n "$older" ] && [ "$older" = "$active" ]; then summary_path="$CLAUDE_FLEET_OLDER_STORE/projects" log "KEEP $summary_path: the older store is the active store"
    else fleet_archive_store older "$CLAUDE_FLEET_OLDER_STORE"; fi
  fi
}

# The fleet's Claude store (W1-T16297). Every worker's .claude/projects links into this store's
# projects/ (src/lib/worker-home.ts), and containers mount it at /home/node/.claude/fleet-auth
# (deploy/serve-container.sh). Nothing bounded it: on 2026-12-07 about 6.4 GB of its 8 GB had been
# idle over 7 days. Only files under projects/ are judged; the login beside them is never touched.
CLAUDE_FLEET_CONTAINER_PROJECTS=/home/node/.claude/fleet-auth/claude/projects
sweep_claude_fleet_transcripts() {
  local summary_class=claude-fleet-transcripts summary_path=""
  local projects="$CLAUDE_FLEET_STORE/projects" real f rel identity bytes claimed=0 window
  [ "$CLAUDE_FLEET_TRANSCRIPT_DAYS" -gt 0 ] || return 0
  # W1-T15017: with an archive root named, idle transcripts are archived under their own rules, never deleted.
  if [ -n "$CLAUDE_FLEET_ARCHIVE_ROOT" ]; then sweep_claude_fleet_archive; return 0; fi
  [ -d "$projects" ] && [ ! -L "$projects" ] || return 0
  summary_path="$projects"
  snapshot_docker
  if [ "$DOCKER_OK" != 1 ]; then log "KEEP $projects: $DOCKER_PATH_REASON $DOCKER_FAIL_NOTE"; return; fi
  snapshot_open
  if [ "$OPEN_OK" != 1 ]; then log "KEEP $projects: $OPEN_FAILURE (fail closed)"; return; fi
  # lsof names the physical path; a store reached through a linked ~/.claude is held there too.
  real="$(cd -P -- "$projects" 2>&1 && pwd -P)" || { log "KEEP $projects: store path unreadable: read=$real (fail closed)"; return; }
  if store_enrollment_intact "$CLAUDE_FLEET_STORE"; then
    if ! claim_transcript_store "$CLAUDE_FLEET_STORE"; then log "KEEP $projects: $STORE_REASON"; return; fi
    claimed=1
  fi
  window=$(( CLAUDE_FLEET_TRANSCRIPT_DAYS * 1440 ))
  while IFS= read -r -d '' f; do
    summary_path="$f"; rel="${f#"$projects"}"
    identity="$(container_path_identity "$f")" || { log "KEEP $f: transcript identity unreadable: read=$identity (unknown)"; continue; }
    case "$DOCKER_IDENTITIES" in *"|$identity|"*) log "KEEP $f: running container mount"; continue ;; esac
    if is_open "$f" || is_open "$real$rel" || is_open "$CLAUDE_FLEET_CONTAINER_PROJECTS$rel"; then
      log "KEEP $f: held open by a process"; continue
    fi
    bytes="$(du_bytes "$f")"
    log "REMOVE $f: fleet Claude transcript idle ${CLAUDE_FLEET_TRANSCRIPT_DAYS} days"
    act rm -f -- "$f" && tally "claude-fleet-transcripts $projects" "$bytes"
  done < <($FIND_CMD -P "$projects" -xdev -type f -mmin "+$window" -cmin "+$window" -print0 2>/dev/null)
  summary_path="$projects"
  if [ -n "$($FIND_CMD -P "$projects" -xdev -mindepth 1 -type d -empty -mmin "+$window" -print -quit 2>/dev/null)" ]; then
    log "REMOVE $projects/*: empty transcript folders idle ${CLAUDE_FLEET_TRANSCRIPT_DAYS} days"
    act $FIND_CMD -P "$projects" -xdev -mindepth 1 -depth -type d -empty -mmin "+$window" -delete
  fi
  if [ "$claimed" = 1 ]; then exec 6<&-; fi
}

# W1-T16391: the Claude CLI writes .claude.json through .claude.json.tmp.<pid>.<hex> (or <milliseconds>) and
# renames it; an interrupted write leaves the temp in the store root for good. Every .claude.json.tmp.* file
# directly under the root is eligible. The window and the open, mount and fail-closed rules are the transcript sweep's.
CLAUDE_FLEET_CONTAINER_STORE=/home/node/.claude/fleet-auth/claude
sweep_claude_fleet_store_temps() {
  local summary_class=claude-fleet-store-temps summary_path=""
  local store="${1%/}" label="$2" real f name identity idle bytes window temps=()
  [ "$CLAUDE_FLEET_TRANSCRIPT_DAYS" -gt 0 ] || return 0
  [ -d "$store" ] && [ ! -L "$store" ] || return 0
  if [ "$label" = older ]; then
    local active older
    active="$(container_path_identity "$CLAUDE_FLEET_STORE" 2>/dev/null)" || active=""
    older="$(container_path_identity "$store" 2>/dev/null)" || older=""
    if [ -n "$older" ] && [ "$older" = "$active" ]; then return 0; fi
  fi
  while IFS= read -r -d '' f; do temps+=("$f"); done \
    < <($FIND_CMD -P "$store" -xdev -maxdepth 1 -type f -name '.claude.json.tmp.*' -print0 2>/dev/null)
  [ "${#temps[@]}" -gt 0 ] || return 0
  summary_path="$store"
  snapshot_docker
  if [ "$DOCKER_OK" != 1 ]; then log "KEEP $store: $DOCKER_PATH_REASON $DOCKER_FAIL_NOTE"; return; fi
  snapshot_open
  if [ "$OPEN_OK" != 1 ]; then log "KEEP $store: $OPEN_FAILURE (fail closed)"; return; fi
  real="$(cd -P -- "$store" 2>&1 && pwd -P)" || { log "KEEP $store: store path unreadable: read=$real (fail closed)"; return; }
  window=$(( CLAUDE_FLEET_TRANSCRIPT_DAYS * 1440 ))
  for f in "${temps[@]}"; do
    summary_path="$f"; name="${f##*/}"
    identity="$(container_path_identity "$f")" || { log "KEEP $f: temp file identity unreadable: read=$identity (unknown)"; continue; }
    case "$DOCKER_IDENTITIES" in *"|$identity|"*) log "KEEP $f: running container mount"; continue ;; esac
    if is_open "$f" || is_open "$real/$name" || { [ "$label" = active ] && is_open "$CLAUDE_FLEET_CONTAINER_STORE/$name"; }; then
      log "KEEP $f: held open by a process"; continue
    fi
    idle="$($FIND_CMD -P "$f" -maxdepth 0 -mmin "+$window" -cmin "+$window" -print 2>/dev/null)" ||
      { log "KEEP $f: activity probe failed (unknown)"; continue; }
    [ -n "$idle" ] || { log "KEEP $f: modified or changed within ${CLAUDE_FLEET_TRANSCRIPT_DAYS} days"; continue; }
    bytes="$(du_bytes "$f")"
    log "REMOVE $f: leftover claude.json temp idle ${CLAUDE_FLEET_TRANSCRIPT_DAYS} days"
    act rm -f -- "$f" && tally "claude-fleet-store-temps $store" "$bytes"
  done
}

# entrypoint.sh seeds the account through a home-level temp; an interrupted seed can leave it behind.
sweep_claude_account_seed_temps() {
  local summary_class=claude-account-seed-temps summary_path="$CLEAN_HOME"
  local home="${CLEAN_HOME%/}" real f identity idle_status bytes temps=()
  [ -d "$home" ] && [ ! -L "$home" ] || return 0
  for f in "$home"/.claude.json.rmd-seed.*; do
    [ -f "$f" ] && [ ! -L "$f" ] && temps+=("$f")
  done
  [ "${#temps[@]}" -gt 0 ] || return 0
  real="$(cd -P -- "$home" 2>&1 && pwd -P)" || { log "KEEP $home: home path unreadable: read=$real (fail closed)"; return; }
  snapshot_docker
  snapshot_open
  for f in "${temps[@]}"; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    summary_path="$f"
    keep_container_path "$f" && continue
    if [ "$OPEN_OK" != 1 ]; then log "KEEP $f: $OPEN_FAILURE (fail closed)"; continue; fi
    identity="$(container_path_identity "$f")" || { log "KEEP $f: temp file identity unreadable: read=$identity (unknown)"; continue; }
    if is_open "$f" || is_open "$real/${f##*/}" || is_open "/home/node/${f##*/}"; then
      log "KEEP $f: held open by a process"; continue
    fi
    is_idle "$f"; idle_status=$?
    case "$idle_status" in
      0) ;;
      1) log "KEEP $f: written within ${IDLE_MINUTES} min"; continue ;;
      *) log "KEEP $f: activity probe failed (unknown)"; continue ;;
    esac
    bytes="$(du_bytes "$f")"
    log "REMOVE $f: leftover Claude account seed idle ${IDLE_MINUTES} min"
    act rm -f -- "$f" && tally "claude-account-seed-temps $home" "$bytes" "$f"
  done
}

# Agent scratch roots (~/rmd-work): operators leave notes, logs, probe scripts and copied trees as
# immediate children. A Git-holding child is the worktree sweep's to judge; any other child goes once
# everything in it is idle and nothing holds it, unless it holds state, keys or coordination files.
# On 2026-11-07, 693 such entries (903 MB) sat in Azure's rmd-work, some from August.
AGENT_SCRATCH_HOLD=(-name .rmd-janitor-keep -o -name .rmd-scratch-keep -o \( -type f \( -name ledger -o -name 'ledger.*' \) \) -o -name '*.ndjson'
  -o -name '*.jsonl' -o -name '*.json' -o -name state -o -name '*.sqlite*' -o -name '*.lock' -o -name '*.pid' -o -name .env -o -name '.env.*'
  -o -name '*.pem' -o -name '*.key' -o -name 'id_rsa*' -o -name 'id_ed25519*' -o -type s -o -type p)
sweep_agent_scratch() {
  local summary_class=agent-scratch summary_path=""
  local root="${1%/}" e found idle_status bytes
  [ -d "$root" ] && [ ! -L "$root" ] || return 0
  for e in "$root"/* "$root"/.[!.]* "$root"/..?*; do
    summary_path="$e"
    { [ -e "$e" ] || [ -L "$e" ]; } || continue
    keep_container_path "$e" && continue
    if keep_marker "$e"; then log "KEEP $e: scratch keep marker"; continue; fi
    if [ -d "$e" ] && [ ! -L "$e" ]; then
      found="$($FIND_CMD -P "$e" \( -name .git -o \( -type d -name objects -exec test -f '{}/../HEAD' \; -exec test -d '{}/../refs' \; \) \) -print -quit 2>/dev/null)" || { log "KEEP $e: repository scan failed (unknown)"; continue; }
      [ -z "$found" ] || continue
    fi
    is_idle "$e"; idle_status=$?
    case "$idle_status" in 0) ;; 1) continue ;; *) log "KEEP $e: activity probe failed (unknown)"; continue ;; esac
    if is_open "$e"; then log "KEEP $e: held open by a process"; continue; fi
    if ! found="$(find -P "$e" \( "${AGENT_SCRATCH_HOLD[@]}" \) -print -quit 2>/dev/null)"; then
      log "KEEP $e: content scan failed (unknown)"; continue
    fi
    if [ -n "$found" ]; then log "KEEP $e: holds state, keys or coordination ($found)"; continue; fi
    bytes="$(du_bytes "$e")"
    log "REMOVE $e: agent scratch idle $(fmt_minutes "$IDLE_MINUTES")"
    act rm -rf -- "$e" && tally "agent-scratch $root" "$bytes"
  done
}

retention() {
  local root
  while IFS= read -r root; do
    [ -n "$root" ] && expire_dated_root "$root"
  done < <(printf '%s\n' "$RETAIN_ROOTS" | tr ':' '\n' | awk 'NF && !seen[$0]++')
}

fmt_kb() { if [ "$1" -ge 1048576 ]; then printf '%sG' "$(( $1 / 1048576 ))"; else printf '%sM' "$(( $1 / 1024 ))"; fi; }
mark_text() { printf '%s%%' "$1"; [ -z "$2" ] || printf '/%s' "$2"; }

# W1-T15869: each file keeps GROWTH_WINDOW_HOURS of samples per device, and the estimate is a least-squares fit over
# every sample in that window from this file and its janitor-disk-usage-*.tsv siblings (the hourly root pass and the
# six-hourly user pass), falls included, so one rise between two close samples is not extrapolated to a day.
growth_files() {
  local dir="${GROWTH_FILE%/*}" f
  [ "$dir" != "$GROWTH_FILE" ] || dir=.
  [ -f "$GROWTH_FILE" ] && [ ! -L "$GROWTH_FILE" ] && printf '%s\n' "$GROWTH_FILE"
  for f in "$dir"/janitor-disk-usage-*.tsv; do
    [ -f "$f" ] && [ ! -L "$f" ] && [ "$f" != "$GROWTH_FILE" ] && printf '%s\n' "$f"
  done
}
report_disk_growth() {
  local now="$1" device="$2" used="$3" avail="$4" mount="$5" line
  local -a files=()
  [ "$DRY_RUN" != 1 ] || return 0
  while IFS= read -r line; do files+=("$line"); done < <(growth_files)
  [ "${#files[@]}" -gt 0 ] || return 0
  line="$(awk -F '\t' -v now="$now" -v device="$device" -v used="$used" -v avail="$avail" -v mount="$mount" \
    -v horizon="$GROWTH_HORIZON_HOURS" -v window="$GROWTH_WINDOW_HOURS" -v uid="$RUN_UID" '
      $1 == device && $2 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ && $2 < now && $2 >= now - window * 3600 { t[++n] = $2; u[n] = $3 }
      END {
        if (n == 0) exit
        t[++n] = now; u[n] = used; first = now
        for (i = 1; i <= n; i++) { mt += t[i]; mu += u[i]; if (t[i] < first) first = t[i] }
        mt /= n; mu /= n
        for (i = 1; i <= n; i++) { sxy += (t[i] - mt) * (u[i] - mu); sxx += (t[i] - mt) ^ 2 }
        if (sxx <= 0) exit
        slope = sxy / sxx
        if (slope <= 0) exit
        hours = avail / slope / 3600
        if (hours <= horizon)
          printf "DISK-GROWTH mount=%s device=%s fills_within_hours=%.1f free_bytes=%.0f growth_bytes_per_day=%.0f samples=%d span_hours=%.1f uid=%s",
            mount, device, hours, avail * 1024, slope * 1024 * 86400, n, (now - first) / 3600, uid
      }' "${files[@]}" 2>/dev/null)" || return 0
  [ -z "$line" ] || log "$line"
}
save_disk_growth() {
  local samples="$1" now="$2" dir="${GROWTH_FILE%/*}" temp kept=""
  [ "$DRY_RUN" != 1 ] && [ -n "$samples" ] || return 0
  [ "$dir" != "$GROWTH_FILE" ] || dir=.
  if [ -L "$GROWTH_FILE" ] || { [ -e "$GROWTH_FILE" ] && [ ! -f "$GROWTH_FILE" ]; } ||
      ! mkdir -p -- "$dir" 2>/dev/null || ! temp="$(mktemp "$dir/.janitor-growth.XXXXXX" 2>/dev/null)"; then
    log "WARN $GROWTH_FILE: disk growth sample could not be written"
    return 0
  fi
  if [ -f "$GROWTH_FILE" ]; then
    kept="$(awk -F '\t' -v now="$now" -v window="$GROWTH_WINDOW_HOURS" \
      'NF == 3 && $2 ~ /^[0-9]+$/ && $2 < now && $2 >= now - window * 3600' "$GROWTH_FILE" 2>/dev/null)"
    [ -z "$kept" ] || kept="$kept"$'\n'
  fi
  if ! { printf '%s%s' "$kept" "$samples" > "$temp" && mv -f -- "$temp" "$GROWTH_FILE"; }; then
    rm -f -- "$temp"
    log "WARN $GROWTH_FILE: disk growth sample could not be written"
  fi
}

# One line per watched device, then a FAIL line for each device at or above its percent or below
# its minimum free space. Paths sharing a device merge into one entry holding the strictest of each
# part (lowest percent, largest minimum free). Sets FS_FAILED.
judge_filesystems() {
  local i j n=0 row dev avail pct mount used fails="" now samples=""
  local D_DEV=() D_MOUNT=() D_PCT=() D_AVAIL=() D_USED=() D_MPCT=() D_MKB=() D_MTXT=()
  now="$(date -u +%s)"
  FS_FAILED=0
  for i in "${!W_PATH[@]}"; do
    [ -e "${W_PATH[$i]}" ] || continue
    row="$($DF_CMD "${W_PATH[$i]}" 2>/dev/null | awk 'NR==2 { gsub("%","",$5); print $1, $5, $4, $3, $6 }')"
    read -r dev pct avail used mount <<<"$row"
    case "${pct:-x}${avail:-x}" in *[!0-9]*)
      log "rmd-host-cleanup: fs ${W_PATH[$i]} unknown (df unreadable), mark $(mark_text "${W_PCT[$i]}" "${W_FREE_TXT[$i]}")"
      continue ;;
    esac
    for (( j = 0; j < n; j++ )); do [ "${D_DEV[$j]}" = "$dev" ] && break; done
    if [ "$j" = "$n" ]; then
      D_DEV[n]="$dev"; D_MOUNT[n]="${mount:-${W_PATH[$i]}}"; D_PCT[n]="$pct"; D_AVAIL[n]="$avail"; D_USED[n]="$used"
      D_MPCT[n]="${W_PCT[$i]}"; D_MKB[n]="${W_FREE_KB[$i]}"; D_MTXT[n]="${W_FREE_TXT[$i]}"; n=$(( n + 1 ))
    else
      [ "${W_PCT[$i]}" -lt "${D_MPCT[$j]}" ] && D_MPCT[j]="${W_PCT[$i]}"
      if [ "${W_FREE_KB[$i]}" -gt "${D_MKB[$j]}" ]; then D_MKB[j]="${W_FREE_KB[$i]}"; D_MTXT[j]="${W_FREE_TXT[$i]}"; fi
    fi
  done
  for (( j = 0; j < n; j++ )); do
    log "rmd-host-cleanup: fs ${D_MOUNT[$j]} (${D_DEV[$j]}) ${D_PCT[$j]}% used, $(fmt_kb "${D_AVAIL[$j]}") free, mark $(mark_text "${D_MPCT[$j]}" "${D_MTXT[$j]}")"
    used="${D_USED[$j]}"
    case "$now:$used" in :*|*:|*[!0-9:]*) ;;
      *)
        report_disk_growth "$now" "${D_DEV[$j]}" "$used" "${D_AVAIL[$j]}" "${D_MOUNT[$j]}"
        samples="$samples$(printf '%s\t%s\t%s' "${D_DEV[$j]}" "$now" "$used")"$'\n'
        ;;
    esac
    if [ "${D_PCT[$j]}" -ge "${D_MPCT[$j]}" ] || [ "${D_AVAIL[$j]}" -lt "${D_MKB[$j]}" ]; then
      fails="${fails}rmd-host-cleanup: FAIL ${D_MOUNT[$j]} is at ${D_PCT[$j]}% with $(fmt_kb "${D_AVAIL[$j]}") free (${D_DEV[$j]}), past its mark $(mark_text "${D_MPCT[$j]}" "${D_MTXT[$j]}")
"
      FS_FAILED=1
    fi
  done
  save_disk_growth "$samples" "$now"
  [ -z "$fails" ] || printf '%s' "$fails"
}

# ── W1-T12316: an inflight lock written by a process on this host that is gone ──
# The same test as deploy/recycle-container.sh's same-host branch (this file is installed as a copy
# and cannot source it): the lock's host is this host, and its pid is dead or started more than 2 s
# after the lock's startedAt. Any other answer keeps the lock, whatever its age. Default dirs: the
# pass's home, and the home this script is installed in (the hourly pass runs as root).
INFLIGHT_DIRS="${RMD_CLEANUP_INFLIGHT_DIRS-$CLEAN_HOME/rmd-state2/state/inflight:$SEED_GUARD_DIR/rmd-state2/state/inflight}"
INFLIGHT_CONTAINER_ID_RE='^[0-9a-f]{12}$|^[0-9a-f]{64}$'
inflight_field() {   # inflight_field <lock> <key>: the value of a quoted string field
  grep -ao "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" "$1" 2>/dev/null | head -1 | sed -E 's/.*"([^"]*)"[[:space:]]*$/\1/' || true
}
inflight_pid() {
  grep -ao '"pid"[[:space:]]*:[[:space:]]*[0-9]*' "$1" 2>/dev/null | head -1 | sed -E 's/.*:[[:space:]]*([0-9]*)$/\1/' || true
}
inflight_lock_identity() {
  local file="$1" inode bytes
  if inode="$(stat -c '%d:%i' -- "$file" 2>/dev/null)"; then :
  else inode="$(stat -f '%d:%i' -- "$file" 2>/dev/null)" || return 1; fi
  bytes="$(cksum < "$file" 2>/dev/null)" || return 1
  [ -n "$inode" ] && [ -n "$bytes" ] || return 1
  printf '%s %s' "$inode" "$bytes"
}
inflight_json() { printf '"%s"' "$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"; }
inflight_host_identity() {
  local id
  id="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  id="${id%.}"
  printf '%s' "${id%.local}"
}
inflight_same_host() {
  local a b bare qualified
  a="$(inflight_host_identity "$1")"
  b="$(inflight_host_identity "$2")"
  [ -n "$a" ] && [ -n "$b" ] || return 1
  [ "$a" = "$b" ] && return 0
  case "$a" in *.*) qualified="$a"; bare="$b" ;; *) qualified="$b"; bare="$a" ;; esac
  case "$bare" in *.*) return 1 ;; esac
  case "$qualified" in *.*) ;; *) return 1 ;; esac
  printf '%s' "$bare" | grep -Eq "$INFLIGHT_CONTAINER_ID_RE" && return 1
  [ "${qualified%%.*}" = "$bare" ]
}
inflight_epoch_of() {
  local iso="$1" trimmed
  [ -n "$iso" ] || return 0
  date -u -d "$iso" +%s 2>/dev/null && return 0
  trimmed="${iso%Z}"
  date -u -j -f "%Y-%m-%dT%H:%M:%S" "${trimmed%.*}" +%s 2>/dev/null || true
}
inflight_pid_start_epoch() {
  local pid="$1" btime rest ticks hz lstart
  if [ -r "/proc/$pid/stat" ] && btime="$(awk '$1 == "btime" { print $2 }' /proc/stat 2>/dev/null)"; then
    rest="$(sed -E 's/^.*\) //' "/proc/$pid/stat" 2>/dev/null || true)"
    ticks="$(printf '%s\n' "$rest" | awk '{ print $20 }')"
    hz="$(getconf CLK_TCK 2>/dev/null || true)"
    if printf '%s' "$btime:$ticks:$hz" | grep -Eq '^[0-9]+:[0-9]+:[1-9][0-9]*$'; then
      printf '%s' "$((btime + ticks / hz))"
      return 0
    fi
  fi
  lstart="$(ps -o lstart= -p "$pid" 2>/dev/null || true)"
  [ -n "$lstart" ] || return 0
  date -d "$lstart" +%s 2>/dev/null || date -j -f '%a %b %e %T %Y' "$lstart" +%s 2>/dev/null || true
}
# Sets INFLIGHT_VERDICT (empty: keep) and INFLIGHT_EVIDENCE for a lock this host wrote.
inflight_verdict() {
  local f="$1" pid started lock_epoch start_epoch pids listed_pid pid_seen=0 table_read=0
  INFLIGHT_VERDICT=""; INFLIGHT_EVIDENCE=""; INFLIGHT_START_EPOCH=""
  pid="$(inflight_pid "$f")"
  printf '%s' "$pid" | grep -Eq '^[1-9][0-9]*$' || return 0
  if [ -d /proc/self ]; then
    if [ ! -e "/proc/$pid" ]; then INFLIGHT_VERDICT="pid-dead"; INFLIGHT_EVIDENCE="pid $pid is dead: no /proc/$pid on this host"; return 0; fi
  else
    # `ps -p` also fails on probe errors. A successful, nonempty process-table read is the only
    # absence proof when /proc is unavailable; an unreadable table keeps the lock.
    pids="$(ps -e -o pid= 2>/dev/null)" || return 0
    for listed_pid in $pids; do
      case "$listed_pid" in *[!0-9]*|'') return 0 ;; esac
      table_read=1
      [ "$listed_pid" = "$pid" ] && pid_seen=1
    done
    [ "$table_read" = 1 ] || return 0
    if [ "$pid_seen" = 0 ]; then
      INFLIGHT_VERDICT="pid-dead"
      INFLIGHT_EVIDENCE="pid $pid is dead: a successful ps process-table read finds no such process on this host"
      return 0
    fi
  fi
  started="$(inflight_field "$f" startedAt)"
  lock_epoch="$(inflight_epoch_of "$started")"
  start_epoch="$(inflight_pid_start_epoch "$pid")"
  INFLIGHT_START_EPOCH="$start_epoch"
  printf '%s' "$lock_epoch:$start_epoch" | grep -Eq '^[0-9]+:[0-9]+$' || return 0
  if [ "$((start_epoch - lock_epoch))" -gt 2 ]; then
    INFLIGHT_VERDICT="pid-reused"
    INFLIGHT_EVIDENCE="pid $pid was used again: the process started at epoch $start_epoch, the lock at $started (epoch $lock_epoch)"
  fi
}
reclaim_host_inflight_locks() {
  local summary_class=inflight-lock summary_path=""
  local dir f self host slot run_id pid started owner dest ledger identity current seen=":"
  self="$(hostname 2>/dev/null || true)"
  while IFS= read -r dir; do
    [ -n "$dir" ] && [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    case "$seen" in *":$dir:"*) continue ;; esac
    seen="$seen$dir:"
    for f in "$dir"/*.lock; do
      [ -f "$f" ] && [ ! -L "$f" ] || continue
      summary_path="$f"
      identity="$(inflight_lock_identity "$f")" || { log "KEEP $f: lock identity unreadable"; continue; }
      host="$(inflight_field "$f" host)"
      if ! inflight_same_host "$host" "$self"; then log "KEEP $f: written on host ${host:-unknown}, not this host"; continue; fi
      inflight_verdict "$f"
      if [ -z "$INFLIGHT_VERDICT" ]; then log "KEEP $f: written on this host and its process is alive with the lock's start time, or cannot be tested"; continue; fi
      slot="$(basename "$f" .lock)"; run_id="$(inflight_field "$f" run_id)"; pid="$(inflight_pid "$f")"
      started="$(inflight_field "$f" startedAt)"; owner="$(owner_uid "$f")"
      dest="$dir/reclaimed/$(basename "$f").host-cleanup-$$"
      if [ "$DRY_RUN" = 1 ]; then
        log "DRYRUN would: reclaim lock $f (slot $slot, run ${run_id:-unknown}): $INFLIGHT_EVIDENCE"
        continue
      fi
      sed 's/^/    /' "$f" 2>/dev/null || true
      if ! mkdir -p -- "$dir/reclaimed"; then log "KEEP $f: could not create $dir/reclaimed"; continue; fi
      current="$(inflight_lock_identity "$f")" || current=""
      if [ "$current" != "$identity" ]; then log "KEEP $f: lock changed during the host pid probe; the replacement still blocks"; continue; fi
      if ! mv -- "$f" "$dest"; then log "KEEP $f: could not move it to $dir/reclaimed"; continue; fi
      log "RECLAIM-LOCK $f (slot $slot, run ${run_id:-unknown}): $INFLIGHT_EVIDENCE; moved to $dest"
      printf 'reclaimed by rmd-host-cleanup.sh (W1-T12316) pid %s at %s\nhost: %s\npid: %s\nlock owner uid: %s\nlock startedAt: %s\nprocess start epoch: %s\nverdict: %s\nevidence: %s\n' \
        "$$" "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$host" "$pid" "${owner:-unknown}" "$started" "${INFLIGHT_START_EPOCH:-none, no live process}" \
        "$INFLIGHT_VERDICT" "$INFLIGHT_EVIDENCE" > "$dest.reason" 2>/dev/null || log "WARN $dest.reason: could not be written"
      chown --reference="$dir" -- "$dir/reclaimed" "$dest.reason" 2>/dev/null || true
      ledger="$(dirname "$dir")/ledger.ndjson"
      [ -d "$(dirname "$ledger")" ] || continue
      printf '{"ts":"%s","run_id":%s,"task_id":%s,"step":"host_cleanup.inflight_reclaimed","lane":"deploy","pid":%s,"host":%s,"verdict":%s,"evidence":%s,"lock_owner_uid":%s,"lock_started_at":%s,"cleanup_pid":%s}\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$(inflight_json "${run_id:-HOST-CLEANUP-$$}")" "$(inflight_json "$slot")" "$pid" "$(inflight_json "$host")" \
        "$(inflight_json "$INFLIGHT_VERDICT")" "$(inflight_json "$INFLIGHT_EVIDENCE")" "$(inflight_json "${owner:-unknown}")" "$(inflight_json "$started")" "$$" \
        >> "$ledger" 2>/dev/null || log "WARN $ledger: the host_cleanup.inflight_reclaimed row could not be written"
    done
  done < <(printf '%s\n' "$INFLIGHT_DIRS" | tr ':' '\n')
}

# ── the pass ──
before_pct="$(df_field pct)"; before_avail="$(df_field avail)"

# The tightest watched filesystem picks the tier: TIER_HEADROOM points below its mark (0 when it is
# past its minimum free space), TIER_WHY saying which one. No readable filesystem is the floor.
# RMD_CLEANUP_ROOT_FS reuses the pass's own "before" reading rather than asking df again.
TIER_HEADROOM=""; TIER_WHY="no watched filesystem readable"
for i in "${!W_PATH[@]}"; do
  [ -e "${W_PATH[$i]}" ] || continue
  if [ "${W_PATH[$i]}" = "$ROOT_FS" ]; then
    t_pct="$before_pct"; t_avail="$before_avail"
  else
    t_row="$($DF_CMD "${W_PATH[$i]}" 2>/dev/null | awk 'NR==2 { gsub("%","",$5); print $5, $4 }')"
    t_pct=""; t_avail=""; read -r t_pct t_avail <<<"$t_row"
  fi
  case "${t_pct:-x}${t_avail:-x}" in *[!0-9]*) continue ;; esac
  t_head=$(( W_PCT[i] - 10#$t_pct ))
  if [ "$(( 10#$t_avail ))" -lt "${W_FREE_KB[$i]}" ] && [ "$t_head" -gt 0 ]; then t_head=0; fi
  if [ -z "$TIER_HEADROOM" ] || [ "$t_head" -lt "$TIER_HEADROOM" ]; then
    TIER_HEADROOM="$t_head"
    TIER_WHY="${W_PATH[$i]} ${t_pct}% used, mark $(printf '%s%%' "${W_PCT[$i]}")${W_FREE_TXT[$i]:+/${W_FREE_TXT[$i]}}"
  fi
done
TIER_MINUTES="$(retention_window "${TIER_HEADROOM:-0}")"

# pin_window <name> <shown value> <minutes> — sets PINNED to a pinned window, raised to the floor
# (and logged as CLAMP) when it is under it.
pin_window() {
  PINNED=$(( 10#$3 ))
  if [ "$PINNED" -lt "$FLOOR_MINUTES" ]; then
    log "CLAMP $1=$2: under the six-hour floor; using $(fmt_minutes "$FLOOR_MINUTES")"
    PINNED="$FLOOR_MINUTES"
  fi
}
if [ -n "$IDLE_MINUTES" ]; then
  pin_window IDLE_MINUTES "$IDLE_MINUTES min" "$IDLE_MINUTES"; IDLE_MINUTES="$PINNED"; IDLE_SOURCE="pinned by IDLE_MINUTES"
else
  IDLE_MINUTES="$TIER_MINUTES"; IDLE_SOURCE="tiered: tightest is $TIER_WHY"
fi
if [ -n "$SCRATCH_IDLE_MINUTES" ]; then
  pin_window RMD_CLEANUP_SCRATCH_IDLE_MINUTES "$SCRATCH_IDLE_MINUTES min" "$SCRATCH_IDLE_MINUTES"; SCRATCH_IDLE_MINUTES="$PINNED"
else
  SCRATCH_IDLE_MINUTES="$IDLE_MINUTES"
fi
if [ -n "$TSX_MAX_AGE_HOURS" ]; then
  pin_window RMD_CLEANUP_TSX_MAX_AGE_HOURS "$TSX_MAX_AGE_HOURS h" "$(( 10#$TSX_MAX_AGE_HOURS * 60 ))"; TSX_MAX_AGE_MINUTES="$PINNED"
else
  TSX_MAX_AGE_MINUTES="$IDLE_MINUTES"
fi
log "rmd-host-cleanup: retention idle $(fmt_minutes "$IDLE_MINUTES"), scratch $(fmt_minutes "$SCRATCH_IDLE_MINUTES"), tsx $(fmt_minutes "$TSX_MAX_AGE_MINUTES") ($IDLE_SOURCE)"

# W1-T15655: one line per phase with its wall and CPU seconds, so a long pass names the phase that dominates.
# CPU is this shell's utime+stime plus its waited-for children's, from /proc/$$/stat (read without a fork);
# with no /proc it says "cpu unknown". Measurement only: no phase's work changes.
PHASE_NAME="" PHASE_WALL0="" PHASE_CPU0=""
PHASE_TICKS="$(getconf CLK_TCK 2>/dev/null || echo 100)"
phase_now() { if [ -n "${EPOCHREALTIME:-}" ]; then printf '%s' "${EPOCHREALTIME/[.,]/}"; else printf '%s000000' "$SECONDS"; fi; }
phase_cpu_ticks() {
  local stat f
  [ -r "/proc/$$/stat" ] && IFS= read -r stat < "/proc/$$/stat" || { printf ''; return; }
  read -r -a f <<< "${stat##*) }"
  printf '%s' "$(( f[11] + f[12] + f[13] + f[14] ))"
}
phase() {   # phase <name>: closes the open phase (its line) and opens <name>; `phase ""` only closes
  local wall cpu
  wall="$(phase_now)"; cpu="$(phase_cpu_ticks)"
  if [ -n "$PHASE_NAME" ]; then
    local cpu_text="cpu unknown"
    [ -n "$cpu" ] && [ -n "$PHASE_CPU0" ] && cpu_text="cpu $(awk -v t="$(( cpu - PHASE_CPU0 ))" -v hz="$PHASE_TICKS" 'BEGIN { printf "%.2f", t / hz }')s"
    log "rmd-host-cleanup: phase $PHASE_NAME wall $(awk -v us="$(( wall - PHASE_WALL0 ))" 'BEGIN { printf "%.2f", us / 1000000 }')s $cpu_text"
  fi
  PHASE_NAME="$1" PHASE_WALL0="$wall" PHASE_CPU0="$cpu"
}

exec 5> >(cleanup_github_diagnostics)

phase open-snapshot
snapshot_open
[ "$OPEN_OK" = 1 ] || log "REFUSE sweeps: $OPEN_FAILURE — keeping everything (fail closed)"

phase scratch
snapshot_docker
if [ "$ONLY_TMP" != 1 ]; then prune_fleet_docker; fi
snapshot_alternates
while IFS= read -r root; do
  [ -n "$root" ] && sweep_scratch_root "$root"
done < <(printf '%s\n' "$SCRATCH_ROOTS" | tr ':' '\n')
while IFS= read -r parent; do
  [ -n "$parent" ] && [ -d "$parent" ] || continue
  parent="${parent%/}"
  keep_parent "$parent"
  if keep_marker "$parent" || [ -L "$parent" ]; then
    summary_class=sweep summary_path="$parent" log "KEEP $parent: scratch keep marker or symbolic link"; continue
  fi
  sweep_scratch_root "$parent"
done < <(printf '%s\n' "$SCRATCH_PARENTS" | tr ':' '\n')
while IFS= read -r parent; do
  [ -n "$parent" ] && sweep_state_parent "$parent"
done < <(printf '%s\n' "$STATE_PARENTS" | tr ':' '\n')

phase tmp-roots
for root in $(printf '%s' "$TMP_ROOTS" | tr ':' ' '); do
  [ -d "$root" ] || continue
  for g in $TMP_GLOBS; do
    for p in "$root"/$g; do [ -e "$p" ] && sweep_path "$p"; done
  done
  for p in "$root"/tsx-*; do
    { [ -e "$p" ] || [ -L "$p" ]; } && prune_tsx_cache "$p"
  done
  # big idle scratch files that sit inside a root rather than directly under it
  while IFS= read -r f; do
    [ -e "$f" ] && sweep_path "$f"
  done < <(find "$root" -maxdepth 3 -type f -size "+${BIG_MB}M" 2>/dev/null)
done

phase coverage
while IFS= read -r root; do
  [ -n "$root" ] && sweep_nested_coverage "$root"
done < <(printf '%s\n' "$NESTED_COVERAGE_ROOTS" | tr ':' '\n')

while IFS= read -r coverage; do
  [ -n "$coverage" ] && [ -e "$coverage" ] && sweep_path "$coverage"
done < <(printf '%s\n' "$COVERAGE_PATHS" | tr ':' '\n')

phase inflight-locks
reclaim_host_inflight_locks

if [ "$ONLY_TMP" != 1 ]; then
  log_fleet_transcripts
  phase worktrees
  for wt in "$CLEAN_HOME"/*/.claude/worktrees/*; do
    [ -d "$wt" ] || continue
    derived_note "$wt"
    if is_protected_worktree "$wt"; then summary_class=sweep summary_path="$wt" log "KEEP $wt: protected by janitor configuration"
    else sweep_worktree "$wt"; fi
  done

  while IFS= read -r root; do
    [ -n "$root" ] && [ -d "$root" ] || continue
    for wt in "$root"/*; do
      [ -d "$wt" ] || continue
      derived_note "$wt"
      if is_protected_worktree "$wt"; then summary_class=sweep summary_path="$wt" log "KEEP $wt: protected by janitor configuration"
      else sweep_worktree "$wt"; fi
    done
  done < <(printf '%s\n' "$WORKTREE_ROOTS" | tr ':' '\n')

  phase home-clones
  sweep_home_clone_worktrees
  sweep_derived_worktrees
  phase regenerable-caches
  sweep_regenerable_caches
  phase shadowed-roots
  sweep_shadowed_worktree_roots
  phase live-checkouts
  while IFS= read -r checkout; do
    [ -n "$checkout" ] && sweep_live_checkout "$checkout"
  done < <(printf '%s\n' "$LIVE_CHECKOUTS" | tr ':' '\n')

  phase preserve-retire
  preserve_then_retire
  phase dumps
  dump_housekeeping

  phase transcripts
  check_archive_root
  if [ "$ARCHIVE_OK" = 1 ]; then
    for f in "$CLEAN_HOME"/*/.claude/projects/*/*.jsonl; do
      [ -f "$f" ] && archive_transcript "$f"
    done
    if [ -d "$ARCHIVE_ROOT" ] && [ ! -L "$ARCHIVE_ROOT" ]; then
      while IFS= read -r old; do
        [ -n "$old" ] || continue
        summary_class=archive-expire keep_container_path "$old" && continue
        bytes="$(du_bytes "$old")"
        log "REMOVE $old: archive older than ${ARCHIVE_DAYS} days"
        summary_class=archive-expire act rm -f -- "$old" && tally "archive-expire $ARCHIVE_ROOT" "$bytes" "$old"
      done < <(find "$ARCHIVE_ROOT" -type f -mtime "+$ARCHIVE_DAYS" 2>/dev/null)
      if [ -n "$(find "$ARCHIVE_ROOT" -mindepth 1 -type d -empty -mmin "+$IDLE_MINUTES" -print -quit 2>/dev/null)" ]; then
        log "REMOVE $ARCHIVE_ROOT/*: empty transcript folders idle $(fmt_minutes "$IDLE_MINUTES")"
        act find "$ARCHIVE_ROOT" -mindepth 1 -depth -type d -empty -mmin "+$IDLE_MINUTES" -delete
      fi
    fi
  fi
  phase preserved-copies
  expire_preserved_copies
  phase codex-sessions
  sweep_codex_sessions
  # Its own class and reclaim-total line, timed inside this window: the phase list is pinned elsewhere.
  sweep_claude_fleet_transcripts
  sweep_claude_fleet_store_temps "$CLAUDE_FLEET_STORE" active
  if [ -n "$CLAUDE_FLEET_OLDER_STORE" ]; then
    sweep_claude_fleet_store_temps "$CLAUDE_FLEET_OLDER_STORE" older
  fi
  sweep_claude_account_seed_temps
  phase agent-scratch
  while IFS= read -r root; do
    [ -n "$root" ] && sweep_agent_scratch "$root"
  done < <(printf '%s\n' "$AGENT_SCRATCH" | tr ':' '\n')

  phase watch
  for wr in $WATCH_ROOTS; do
    [ -d "$wr" ] || continue
    find "$wr" -maxdepth 3 -type f -size "+${WATCH_MB}M" 2>/dev/null | while IFS= read -r f; do
      log "WATCH: $f is over ${WATCH_MB} MB"
    done
  done
else
  log "rmd-host-cleanup: temporary-roots-only mode"
fi
phase retention
retention
phase ""

if [ "$PRUNED_COUNT" -gt 0 ]; then
  log "rmd-host-cleanup: pruned $PRUNED_COUNT regenerable trees from kept scratch units ($PRUNED_BYTES bytes)"
fi
if [ "$TSX_PRUNED_COUNT" -gt 0 ]; then
  log "rmd-host-cleanup: pruned $TSX_PRUNED_COUNT stale tsx cache files ($TSX_PRUNED_BYTES bytes)"
fi
after_pct="$(df_field pct)"; after_avail="$(df_field avail)"
reclaimed=""
case "${before_pct:-x}${before_avail:-x}${after_pct:-x}${after_avail:-x}" in
  *[!0-9]*) ;;
  *) reclaimed=" ($(( (10#$after_avail - 10#$before_avail) / 1024 )) MB reclaimed this pass)" ;;
esac
case "$before_pct" in ""|*[!0-9]*) before_pct=unknown ;; *) before_pct="${before_pct}%" ;; esac
case "$after_pct" in ""|*[!0-9]*) after_pct=unknown ;; *) after_pct="${after_pct}%" ;; esac
log "rmd-host-cleanup: / ${before_pct} -> ${after_pct}${reclaimed}"
[ "$DRY_RUN" = 1 ] && log "rmd-host-cleanup: DRY_RUN=1 — nothing was changed"

print_tallies
print_class_summary
rmd_decision_summary "$DECISION_LOG"
if [ "$DRY_RUN" = 1 ]; then log "rmd-host-cleanup: decision-report none (a dry run writes no receipt)"
else log "rmd-host-cleanup: decision-report $DECISION_LOG"; fi
judge_filesystems
[ "$FS_FAILED" = 0 ] || exit 1
exit 0

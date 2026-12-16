# Host janitor and transcript archive placement

Source inventory read in the W1-T16504 checkout on 2026-12-16. Citations below name
checkout files and physical lines; they establish source behavior, not deployed
copies, cron environments, mounts or successful live reclamation. Those live
properties remain **UNVERIFIED**. Switches use `NAME( ... )` notation for reference;
this is documentation notation, not shell invocation syntax.

## Janitor entry points

The Azure root-disk janitor is `deploy/rmd-host-cleanup.sh` (W1-T4770), identified
at [deploy/rmd-host-cleanup.sh:2](../../deploy/rmd-host-cleanup.sh#L2).
Its scheduling authority is `deploy/install-host-units.sh`, not the janitor itself
([deploy/rmd-host-cleanup.sh:50](../../deploy/rmd-host-cleanup.sh#L50)).
The installer copies the script to `/home/${SERVICE_USER}/rmd-host-cleanup.sh` in
the default core host layout and defines `7 */6 * * *`
([deploy/install-host-units.sh:2374](../../deploy/install-host-units.sh#L2374),
[deploy/install-host-units.sh:2379](../../deploy/install-host-units.sh#L2379)).
The hourly temp adapter delegates to that script with
`RMD_CLEANUP_ONLY_TMP( 1 )`; it is not a separate transcript archiver
([deploy/rmd-tmp-sweep.sh:14](../../deploy/rmd-tmp-sweep.sh#L14),
[deploy/rmd-tmp-sweep.sh:22](../../deploy/rmd-tmp-sweep.sh#L22)).

Within the full pass, the relevant sequence is preserve-retire, dumps,
transcripts, preserved-copies, codex-sessions, fleet-transcript sweep, then
agent-scratch. The fleet sweep runs inside that sequence without its own `phase`
call; earlier worktree/cache phases and later watch reporting also exist
([deploy/rmd-host-cleanup.sh:4282](../../deploy/rmd-host-cleanup.sh#L4282),
[deploy/rmd-host-cleanup.sh:4294](../../deploy/rmd-host-cleanup.sh#L4294),
[deploy/rmd-host-cleanup.sh:4323](../../deploy/rmd-host-cleanup.sh#L4323)).

The Mac entry point is `deploy/mac/remudero-janitor.sh`. Its companion helpers
are `tmp-reclaim.sh`, `cache-reclaim.py` and `preserve-retire.py`
([deploy/mac/remudero-janitor.sh:1621](../../deploy/mac/remudero-janitor.sh#L1621),
[deploy/mac/remudero-janitor.sh:1663](../../deploy/mac/remudero-janitor.sh#L1663),
[deploy/mac/remudero-janitor.sh:1744](../../deploy/mac/remudero-janitor.sh#L1744)).
Installation and the shared launcher are documented in
[deploy/mac/JANITOR.md:6](../../deploy/mac/JANITOR.md#L6) and
[deploy/mac/JANITOR.md:11](../../deploy/mac/JANITOR.md#L11).
Transcript coverage remains open: **UNVERIFIED** whether the Mac janitor archives
agent transcripts. Reading its helpers establishes Codex session deletion and
archived-thread deletion, not an Azure-equivalent Claude transcript archiver
([deploy/mac/preserve-retire.py:24](../../deploy/mac/preserve-retire.py#L24),
[deploy/mac/preserve-retire.py:1104](../../deploy/mac/preserve-retire.py#L1104)).
The shell's scratch guards also protect JSONL files
([deploy/mac/remudero-janitor.sh:828](../../deploy/mac/remudero-janitor.sh#L828));
that guard does not establish end-to-end transcript archiving.

The TypeScript paths serve distinct populations:

| Path | Observed responsibility and source |
| --- | --- |
| `src/lib/disk-artifact-reclaim.ts` | Regenerable `coverage` and `node_modules` only; its allowlist is at [line 32](../../src/lib/disk-artifact-reclaim.ts#L32). |
| `src/lib/object-reaper.ts` | Git-object maintenance; prune arguments are at [line 39](../../src/lib/object-reaper.ts#L39). Its [line 1](../../src/lib/object-reaper.ts#L1) explicitly calls legacy reaper exports unreachable from production dispatch. |
| `src/lib/clone-reaper.ts` | Abandoned review clones, with standalone-clone and liveness distinctions described at [line 2](../../src/lib/clone-reaper.ts#L2) and [line 19](../../src/lib/clone-reaper.ts#L19). |
| `src/lib/worktree-retire.ts` | Shadow registered-worktree inventory; no removal port, as stated at [line 25](../../src/lib/worktree-retire.ts#L25). The daemon supplies the live checkout and reports candidates at [src/cli/commands/daemon.ts:3133](../../src/cli/commands/daemon.ts#L3133). |
| `src/lib/plan-task-move-janitor.ts` | Plan-PR mover, not disk cleanup: the tick gates on remote PR state and invokes the task mover, [lines 2–24](../../src/lib/plan-task-move-janitor.ts#L2). |

## Transcript stores and disks

Per-home transcripts are selected by `$CLEAN_HOME/*/.claude/projects/*/*.jsonl`,
where `RMD_CLEANUP_HOME( ... )` defaults to HOME. The transcripts phase archives
them into `ARCHIVE_ROOT`
([deploy/rmd-host-cleanup.sh:178](../../deploy/rmd-host-cleanup.sh#L178),
[deploy/rmd-host-cleanup.sh:4299](../../deploy/rmd-host-cleanup.sh#L4299)).
`RMD_CLEANUP_STATE_DISK( ... )` defaults to `/mnt/rmd` and
`RMD_SCRATCH_ROOT( ... )` to `/mnt/scratch`
([deploy/rmd-host-cleanup.sh:179](../../deploy/rmd-host-cleanup.sh#L179)).
`RMD_CLEANUP_ARCHIVE_ROOT( ... )` defaults to `<state disk>/host/archive`, hence
`/mnt/rmd/host/archive`
([deploy/rmd-host-cleanup.sh:207](../../deploy/rmd-host-cleanup.sh#L207)).
The per-home destination must be on a different filesystem from the protected
root disk; that check is distinct from the fleet destination checks below
([deploy/rmd-host-cleanup.sh:2767](../../deploy/rmd-host-cleanup.sh#L2767)).

The active fleet store defaults to `$HOME/.claude/fleet-auth/claude`, selected by
`RMD_CLEANUP_CLAUDE_FLEET_STORE( ... )`; the older store defaults to
`$HOME/.claude-fleet`, selected by `RMD_CLEANUP_CLAUDE_FLEET_OLDER_STORE( ... )`
([deploy/rmd-host-cleanup.sh:292](../../deploy/rmd-host-cleanup.sh#L292),
[deploy/rmd-host-cleanup.sh:297](../../deploy/rmd-host-cleanup.sh#L297)).
The producer path agrees: `sharedClaudeCredentialDir` constructs the active
store; `workerClaudeCredentialDir` prefers it when present, then the older store,
then `.claude`. Non-Darwin worker homes link only `.claude/projects` into the
selected store, while Darwin links `.claude`
([src/lib/worker-home.ts:1532](../../src/lib/worker-home.ts#L1532),
[src/lib/worker-home.ts:1536](../../src/lib/worker-home.ts#L1536),
[src/lib/worker-home.ts:680](../../src/lib/worker-home.ts#L680),
[src/lib/worker-home.ts:693](../../src/lib/worker-home.ts#L693)).
The fleet sweep also checks container-visible
`/home/node/.claude/fleet-auth/claude/projects`
([deploy/rmd-host-cleanup.sh:3818](../../deploy/rmd-host-cleanup.sh#L3818)).

**Default deletion:** `RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT( ... )` is empty when
unset. The fleet sweep then deletes eligible files under the active store's
`projects/` after the configured idle interval: both mtime and ctime must exceed
`RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS( ... )`, default 7 days; 0 disables the
sweep. Docker/open-file checks and, for enrolled stores, the writer claim gate
removal. This is deletion, not movement into `/mnt/rmd/host/archive`
([deploy/rmd-host-cleanup.sh:293](../../deploy/rmd-host-cleanup.sh#L293),
[deploy/rmd-host-cleanup.sh:3819](../../deploy/rmd-host-cleanup.sh#L3819),
[deploy/rmd-host-cleanup.sh:3833](../../deploy/rmd-host-cleanup.sh#L3833),
[deploy/rmd-host-cleanup.sh:3847](../../deploy/rmd-host-cleanup.sh#L3847)).
The deletion branch does not iterate the older store; describing both stores as
deleted after seven days would overstate this implementation. Archive mode
explicitly visits both stores independently
([deploy/rmd-host-cleanup.sh:3805](../../deploy/rmd-host-cleanup.sh#L3805)).

When the fleet archive switch is nonempty, the sweep delegates to
`sweep_claude_fleet_archive`, with no deletion fallback on archive refusal
([deploy/rmd-host-cleanup.sh:3824](../../deploy/rmd-host-cleanup.sh#L3824)).
Archive mode refuses destinations on the state disk, scratch disk, or the store's
own disk; unknown disk identity also holds the store
([deploy/rmd-host-cleanup.sh:3640](../../deploy/rmd-host-cleanup.sh#L3640),
[deploy/rmd-host-cleanup.sh:3784](../../deploy/rmd-host-cleanup.sh#L3784)).
It requires enrolled stores, exclusive writer coordination and empty cgroups
named by `RMD_CLEANUP_CLAUDE_WRITER_CGROUPS( ... )`; its idle floor is 14 days,
extended to twice the largest observed resume gap. Copy verification, sync and
private manifests precede source removal
([deploy/rmd-host-cleanup.sh:2783](../../deploy/rmd-host-cleanup.sh#L2783),
[deploy/rmd-host-cleanup.sh:3624](../../deploy/rmd-host-cleanup.sh#L3624),
[deploy/rmd-host-cleanup.sh:3664](../../deploy/rmd-host-cleanup.sh#L3664),
[deploy/rmd-host-cleanup.sh:3759](../../deploy/rmd-host-cleanup.sh#L3759)).
The installer cron construction carries worktree settings but does not name the
fleet archive switch or writer cgroups; source support alone therefore does not
prove scheduled archive enablement
([deploy/install-host-units.sh:2445](../../deploy/install-host-units.sh#L2445)).

## Derived worktrees: W1-T13396

`RMD_CLEANUP_DERIVED_WORKTREES_ACT( ... )` defaults to report-only for unset,
empty or 0; 1 enables action. It covers linked root-disk worktrees discovered
through known checkouts and missed by configured-root/home-clone sweeps
([deploy/rmd-host-cleanup.sh:118](../../deploy/rmd-host-cleanup.sh#L118),
[deploy/rmd-host-cleanup.sh:340](../../deploy/rmd-host-cleanup.sh#L340),
[deploy/rmd-host-cleanup.sh:1670](../../deploy/rmd-host-cleanup.sh#L1670)).
The production installer propagates 1 into the cron line only when its own
environment supplies 1
([deploy/install-host-units.sh:2441](../../deploy/install-host-units.sh#L2441)).

The pinning file is
`test/deploy/the-host-janitor-reclaims-idle-hand-worktrees-on-the-root-disk.test.ts`:
criterion 1 checks reporting without filesystem/registration changes at
[line 95](../../test/deploy/the-host-janitor-reclaims-idle-hand-worktrees-on-the-root-disk.test.ts#L95);
criterion 2 checks dependency pruning before published-tree retirement at
[line 137](../../test/deploy/the-host-janitor-reclaims-idle-hand-worktrees-on-the-root-disk.test.ts#L137);
criterion 3 keeps unpublished/unprovable trees at
[line 163](../../test/deploy/the-host-janitor-reclaims-idle-hand-worktrees-on-the-root-disk.test.ts#L163);
criterion 4 checks doubt/KEEP and dry-run preservation at
[line 187](../../test/deploy/the-host-janitor-reclaims-idle-hand-worktrees-on-the-root-disk.test.ts#L187).
These are inspected test contracts, not a claim that this inventory executed them.

## Placement candidates and constraints

Transcript archiving placement remains an **operator ruling**. No candidate is
selected here. The costs below are implications of the cited boundaries, not
measurements of implementation effort.

| Candidate | Evidence | Cost or boundary to resolve |
| --- | --- | --- |
| Azure host janitor | Already has per-home and fleet archive branches, [deploy/rmd-host-cleanup.sh:4299](../../deploy/rmd-host-cleanup.sh#L4299), [line 3824](../../deploy/rmd-host-cleanup.sh#L3824). | Must supply a fleet destination outside state/scratch/store disks and provision writer coordination; the per-home state-disk default cannot substitute for that destination. |
| Mac janitor/helpers | Helper composition at [deploy/mac/remudero-janitor.sh:1621](../../deploy/mac/remudero-janitor.sh#L1621), [line 1663](../../deploy/mac/remudero-janitor.sh#L1663), [line 1744](../../deploy/mac/remudero-janitor.sh#L1744). | Must first establish transcript coverage, then account for Mac installation layouts and destination policy; coverage remains UNVERIFIED above. |
| TypeScript reclaim path | Artifact allowlist at [src/lib/disk-artifact-reclaim.ts:32](../../src/lib/disk-artifact-reclaim.ts#L32); clone population at [src/lib/clone-reaper.ts:19](../../src/lib/clone-reaper.ts#L19). | Transcript retention would introduce a distinct artifact policy and producer/destination path beyond regenerable caches or whole review clones. |
| Daemon shadow worktree janitor | Reports only, with no removal port, [src/cli/commands/daemon.ts:3133](../../src/cli/commands/daemon.ts#L3133), [src/lib/worktree-retire.ts:25](../../src/lib/worktree-retire.ts#L25). | Acting archiving would require a new effect boundary and transcript discovery, rather than merely enabling an existing removal port. |

The plan-shard archive ruling is separate: DECISIONS.md withdraws W1-T2657
(`plan/merged.d`, archived-from-location) and W1-T2658 (`rmd archive-merged`)
as an unauthorized approach
([DECISIONS.md:2167](../../DECISIONS.md#L2167)). Its later account explicitly
identifies this as the 2026-09-04 ruling
([DECISIONS.md:2479](../../DECISIONS.md#L2479)). This inventory does not reopen it
or treat the plan-PR mover as transcript storage.

**UNVERIFIED:** the supplied task context describes W1-T4021 as the reaper
candidate-source defect and W1-T4023 as reclaim rungs riding the dispatch path.
Their records/status were not found in this checkout, so their asserted open
status and exact contracts are not established here. They are related placement
questions, not authorization to change either path in this research document.

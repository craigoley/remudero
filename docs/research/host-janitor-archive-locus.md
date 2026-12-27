# Host janitor and transcript archive placement

The 2026-12-27 ledger re-verification below supersedes the earlier runtime verdicts.
The 2026-12-18 Azure verification found the worker mount and the checkout defaults.
Live fleet archive enablement, filesystem placement, and execution remain
**unknown**. The source inventory below was first read on 2026-12-16.
Switches use `NAME( ... )` notation for reference.

## Azure ledger re-verification, 2026-12-27

**Corpus and boundary.** The supplied extract covers ledger timestamps from
2026-12-13T13:53:22.141Z inclusive to 2026-12-27T13:53:22.141Z exclusive.
All 105 parsed rows have host `azure` and step `host_resource.janitor_pass`:
this is the positive control for the field and phase census. Extraction coverage
is 1 live, 0 plain and 288 gzip sources, with no unread archives. The newest
ledger row is 2026-12-27T13:03:45.809Z, recording pass
`2026-12-27T12:23:41Z`. The extract does not cover a post-instrumentation pass:
commit `2cf057c5da9d8894b1721215b0d4493171a2b8dd` was committed at
2026-12-27T13:29:19Z. Its presence in this checkout establishes source support,
not deployment or runtime success. This checkout is two commits behind the local
`origin/main` reference; that reference's document also lacks these new verdicts.

**Enablement verdict: unknown.** No row carries `fleet_mode` (0/105), including
that latest Azure pass. Missing fields do not mean `off` or `delete`. The current
producer logs `archive` when the fleet archive root is nonempty, otherwise
`delete` for positive retention and `off` for zero retention
([mode producer](../../deploy/rmd-host-cleanup.sh#L2040)). The heartbeat reads
that annotation from the completed non-dry pass and publishes its mode and
four device fields ([heartbeat producer](../../scripts/fleet-heartbeat.sh#L776),
[publication](../../scripts/fleet-heartbeat.sh#L878)); the gardener carries them
into the ledger row ([ledger producer](../../src/lib/host-resource-gardener.ts#L1306)).
Thus an archive mode annotation would establish selected mode, not successful
movement past the archive guards.

**Placement verdict: undetermined.** No row carries `fleet_devices` (0/105).
The archive, store, state and scratch device identities are all unknown; no
ledgered archive device can be compared to the other three here. The janitor's
rule refuses an archive device equal to state or scratch, holds a store sharing
the archive device, and also holds a store on scratch. Unreadable identities
fail closed ([destination guard](../../deploy/rmd-host-cleanup.sh#L3803),
[store guard](../../deploy/rmd-host-cleanup.sh#L3939)). The annotation probes the
archive destination or nearest existing ancestor and the active store root;
the store guard probes `projects`, so a separate mount there would still need
host verification. Device inequality alone would not prove the other guards
passed or verify the older store's placement.

**Execution verdict: unverified; digest verification stays host-only.** No Azure
pass in this extract carries `claude-fleet-archive`, so there is no latest archive
pass, entry count or byte count to cite. Zero observed archive phases is not a
receipt for a zero-entry archive pass, nor evidence that archive mode is off.
The 13 observed `claude-fleet-transcripts` phases total 5,699 entries and
570,290,176 bytes. The latest is the pass at 2026-12-27T12:23:41Z, with 375
entries and 98,344,960 bytes; it is a deletion-phase receipt, not an archive
receipt. Even a later archive tally would require host-side `MANIFEST` and copy
digest checks to verify archived content. The heartbeat reports the newest
completed pass at each beat, rather than an exhaustive pass history.

## Azure archive verification, 2026-12-18 21:10 UTC

**LIVE-ENVIRONMENT: Unknown.** The worker could read the checkout and its own
mount table. In that namespace, `/mnt/rmd`, `/mnt/scratch`, the default installed
script, and the default cleanup and audit logs were absent. The documented
`remudero` SSH alias did not resolve through the worker's name service, and the
worker had neither an SSH client nor an Azure CLI. No deployed script hash,
effective schedule or environment, or recent full-run log was available through
those surfaces. The archive switch, retention days, writer cgroups, most recent
archive outcome, and whether that run entered archive mode therefore remain
unknown. No host environment values were collected.

At checkout `c7c1a75278787792cce6eedc233fe1f5fdb8b097`, the installer defaults to
`/home/craigoleyagent/rmd-host-cleanup.sh` and `7 */6 * * *`. The generated row
passes worktree settings. The fleet archive switch and writer cgroups would have
to reach the script through other scheduler configuration. With no overrides,
`RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS` is `7` and
`RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT` and `RMD_CLEANUP_CLAUDE_WRITER_CGROUPS`
are empty. A positive retention value and an empty fleet archive root select the
fleet deletion branch. [Service user](../../deploy/install-host-units.sh#L183) ·
[Schedule and script path](../../deploy/install-host-units.sh#L2404) ·
[Generated cron row](../../deploy/install-host-units.sh#L2470) ·
[Script defaults](../../deploy/rmd-host-cleanup.sh#L292) ·
[Mode selection](../../deploy/rmd-host-cleanup.sh#L3819)

**LIVE-FILESYSTEM-IDENTITIES: Unknown for all four Azure paths.** The source
paths below identify what the host would need to resolve under its effective
configuration.

| Host path to resolve | Source default | Live mount source, type, and device ID |
| --- | --- | --- |
| State disk | `/mnt/rmd` | Unknown |
| Scratch disk | `/mnt/scratch` | Unknown |
| Active fleet transcript store | `$CLEAN_HOME/.claude/fleet-auth/claude/projects` | Unknown |
| Fleet archive destination | Unset | Unknown |

As a control, `findmnt -T .` returned the ext4 worktree bind mount from
`/dev/nvme1n1` (`259:7`), and `findmnt -T /` returned the worker's overlay root
(`0:41`). The live off-state-disk finding is **undetermined**. The janitor
compares device IDs for the destination (or its nearest existing ancestor),
state disk, and scratch disk, then checks the store's `projects` filesystem
against the destination. The per-home archive defaults to `/mnt/rmd/host/archive`
and has its own placement check. [Device ID lookup](../../deploy/rmd-host-cleanup.sh#L1886) ·
[Fleet root guard](../../deploy/rmd-host-cleanup.sh#L3640) ·
[Fleet store guard](../../deploy/rmd-host-cleanup.sh#L3784) ·
[Per-home default](../../deploy/rmd-host-cleanup.sh#L207)

**LIVE-ENABLEMENT-VERDICT: Scheduled enablement unknown. Successful execution unverified.**
The running configuration must supply a nonempty fleet archive root
and a positive retention value to select archive mode on a full pass. A refusal,
hold, or dry-run message can show that the archive path was evaluated. For a
completed move, correlate the full-run log and `claude-fleet-archive` tally with
the destination's `MANIFEST` and verify the archived file against its recorded
digest. The script writes `ARCHIVED` and logs `ARCHIVE` before attempting source
removal and can then record `RETAINED` and remove the copy. The hourly temp-only
pass and the separate per-home archive provide evidence about their own work.
[Fleet move and receipts](../../deploy/rmd-host-cleanup.sh#L3708) ·
[Temp-only adapter](../../deploy/rmd-tmp-sweep.sh#L14) ·
[Full-pass transcript calls](../../deploy/rmd-host-cleanup.sh#L4299)

## Azure ledger archive receipt, 2026-12-24

**Window and corpus.** Ledger rows stamped from 2026-12-10T08:57:06.877Z
(inclusive) to 2026-12-24T08:57:06.877Z (exclusive), step
`host_resource.janitor_pass`. The extraction read 1 live and 248 gzip sources,
left none unread, and returned 106 rows, all from host `azure`. Their pass times
(`janitor_ts`) run from 2026-12-10T12:16:03Z to 2026-12-24T04:03:04Z.

| Phase | Rows | Entries | Bytes |
| --- | --- | --- | --- |
| `claude-fleet-archive` | 0 | 0 | 0 |
| `claude-fleet-transcripts` | 17 | 7,463 | 834,043,904 |

**17 rows carry one of the two phases, all of them `claude-fleet-transcripts`.
No `claude-fleet-archive` row exists in the window**, so there is no latest
archive timestamp, entry count or byte count to give.

The latest `claude-fleet-transcripts` row is not an archive receipt. Its pass
time is 2026-12-23T12:34:44Z (ledgered 2026-12-23T12:56:30.897Z), with 496
entries and 81,735,680 bytes under
`/home/craigoleyagent/.claude/fleet-auth/claude/projects`.

**What this shows.** The heartbeat builds a phase from a `reclaimed` tally line
and skips a pass marked as a dry run
([scripts/fleet-heartbeat.sh:774](../../scripts/fleet-heartbeat.sh#L774)). In the
source at checkout `25a07f91f5162def3f62d42ba76c965c57422e1d`, the
`claude-fleet-transcripts` tally follows a successful `rm -f`, on the branch taken
only when the fleet archive root is empty
([deploy/rmd-host-cleanup.sh:3840](../../deploy/rmd-host-cleanup.sh#L3840),
[deploy/rmd-host-cleanup.sh:3863](../../deploy/rmd-host-cleanup.sh#L3863)).
Archive mode tallies `claude-fleet-archive` instead
([deploy/rmd-host-cleanup.sh:3755](../../deploy/rmd-host-cleanup.sh#L3755)).
If the deployed script matches that source, the 17 passes deleted fleet
transcripts and did not archive them. The deployed script was not inspected.

**What this does not show.** An absent archive phase is not evidence that archive
mode is disabled: a pass that moves nothing logs no tally, whether nothing was
idle or a guard held the store. So the
absent phase is not evidence of disabled archive mode, either for passes without
a fleet phase or for the present configuration.

The archive `MANIFEST` and its digests are host-only and unverified from the
ledger. A ledger row holds host, pass time, freed bytes, entry count and phase
totals, not file names or digests
([src/lib/host-resource-gardener.ts:1239](../../src/lib/host-resource-gardener.ts#L1239)).
Even a `claude-fleet-archive` row would not verify an archived copy.

The rows are also not a complete pass history. The heartbeat reports only the
newest completed result at each beat, so a pass superseded between beats may
never be ledgered. No row here carries more than five phases, below the
heartbeat's limit of eight
([scripts/fleet-heartbeat.sh:873](../../scripts/fleet-heartbeat.sh#L873)).

## Janitor entry points

The Azure root-disk janitor is `deploy/rmd-host-cleanup.sh` (W1-T4770), identified
at [deploy/rmd-host-cleanup.sh:2](../../deploy/rmd-host-cleanup.sh#L2).
Its scheduling authority is `deploy/install-host-units.sh`, not the janitor itself
([deploy/rmd-host-cleanup.sh:50](../../deploy/rmd-host-cleanup.sh#L50)).
The installer copies the script to `/home/${SERVICE_USER}/rmd-host-cleanup.sh` in
the default core host layout and defines `7 */6 * * *`
([deploy/install-host-units.sh:2404](../../deploy/install-host-units.sh#L2404),
[deploy/install-host-units.sh:2408](../../deploy/install-host-units.sh#L2408),
[deploy/install-host-units.sh:2532](../../deploy/install-host-units.sh#L2532)).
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
([deploy/install-host-units.sh:2470](../../deploy/install-host-units.sh#L2470)).

## Derived worktrees: W1-T13396

`RMD_CLEANUP_DERIVED_WORKTREES_ACT( ... )` defaults to report-only for unset,
empty or 0; 1 enables action. It covers linked root-disk worktrees discovered
through known checkouts and missed by configured-root/home-clone sweeps
([deploy/rmd-host-cleanup.sh:118](../../deploy/rmd-host-cleanup.sh#L118),
[deploy/rmd-host-cleanup.sh:340](../../deploy/rmd-host-cleanup.sh#L340),
[deploy/rmd-host-cleanup.sh:1670](../../deploy/rmd-host-cleanup.sh#L1670)).
The production installer propagates 1 into the cron line only when its own
environment supplies 1
([deploy/install-host-units.sh:2469](../../deploy/install-host-units.sh#L2469)).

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

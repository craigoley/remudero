# Git calls on the census snapshot path

The fix census snapshot replaces checkout Git reads for file discovery, historical text, and reader calibration. The report-only `rmd census-membership` command still reads the checkout directly.

Inventory at `f52a38c23bfff5e93c068772fa4d2c98dc01f4fe`. The fix harness captures Git state before handing the worktree to a worker. The precheck then combines that snapshot with live files.

`snapshotReaderContext(snapshot, root, child, options)` in [scripts/census-precheck.mjs](../../scripts/census-precheck.mjs) is a candidate replacement for one operation, the calibration key computed by `censusReaderContext`. It hashes the snapshot merge base, live bytes at `censusSnapshotPaths(snapshot)`, and the dependency, loader, runtime, command, environment, and snapshot-file inputs. Its callers at this revision are in [the calibration tests](../../test/census-reader-runtime-calibration.test.ts). Production snapshot runs use `censusSnapshotReaderContext` through `defaultReaderContext` and explicitly through `runSnapshotReaders`. That helper hashes every regular file under the census roots, excluding `node_modules`, along with the other runtime inputs. The digest can replace the four checkout reads **as a calibration key**. It cannot supply paths, refs, diffs, blobs, or a Git checkout to their consumers.

## Precheck controller

Sites are in [scripts/census-precheck.mjs](../../scripts/census-precheck.mjs) unless a row names another file. `gitOut` calls [scripts/lib/git.mjs](../../scripts/lib/git.mjs) and throws on nonzero status. The shared `git` helper is the actual `spawnSync("git", ["-C", cwd, ...args], …)` site. `main.readBase` calls the same helper directly and maps a nonzero status to a missing blob.

| Function and caller | Git subcommand | Snapshot disposition |
| --- | --- | --- |
| `main`, precheck CLI | `merge-base HEAD <base>` | Uses the captured `snapshot.mergeBase`. |
| `main`, precheck CLI | `diff --name-only --no-renames <mergeBase>` | Compares live text with `baseBlobs` across the union of `basePaths` and live snapshot paths. This is the snapshot's scoped file comparison, including new census files found on disk. |
| `main.readBase`, census evaluators | `show <mergeBase>:<path>` | Uses `baseBlobs[path]` with `null` for a missing entry. |
| `listMeasuredFiles` in [comment-load-ratchet.mjs](../../scripts/comment-load-ratchet.mjs), called by `main` for the count checks | `ls-files -- src scripts deploy .github/workflows bin hooks` | Uses live `censusSnapshotPaths` filtered to the measured roots. |
| `listCiRuleSuites`, called through the population callback to `censusParityViolations` | `ls-files -- test` | Snapshot mode skips this parity check. The captured tracked list can supply a test roster once the check is wired to it. The live path union also includes new files. |
| `runTaskImporterCount`, called by `main --counts-only` when added importers need measuring | `ls-files -z -- src scripts bin test` | Uses `censusSnapshotPaths`. `measureReachViaChild` starts Node and passes paths and text overlays, with no Git command in that child. |
| `mainSuitesSince`, called by `runTaskImporterCount` when checkout mode supplies `mainSince` | `diff --name-only --no-renames -z <mergeBase> <ref> -- test scripts/affected-reach-baseline.json` | Snapshot mode omits the main overlay. Reproducing it requires the main-side suite changes, including deletions. |
| `mainSuitesSince`, same caller, when paths moved | `cat-file --batch` for `<ref>:<path>` | `mainBlobs` has script baselines. The suite texts for the overlay require a main-side capture. |
| `censusReaderContext`, via `defaultReaderContext` in `runCensusSuitesViaChild` | `ls-files --others --exclude-standard -z` | The snapshot digest uses live census file bytes. The checkout key separately hashes the listed untracked paths and their bytes. |
| `censusReaderContext`, same caller | `rev-parse HEAD` | The snapshot digest covers the captured snapshot file when supplied. This serves key invalidation. |
| `censusReaderContext`, same caller | `ls-files --stage -z` | The snapshot digest follows the census files. Index modes, stages, and object IDs belong to the checkout key. |
| `censusReaderContext`, same caller | `diff --binary HEAD` | The snapshot digest follows live file bytes. The binary patch belongs to the checkout key. |

### Child processes

These three precheck `spawnSync` defaults launch Node. Git runs further down the checkout path.

| Precheck function and caller | Git site below the Node child | Snapshot disposition |
| --- | --- | --- |
| `listAdmittedCensusMembers`, via `main`'s `loadMembers` in admission and the checkout skip decision | `checkoutGit` executes the `ls-files` and `grep` calls listed below. | `main` passes `censusSnapshotListedPaths(snapshot)` as `snapshotPaths`. The child reads them from JSON on stdin and supplies `snapshotReaderGit` to discovery. |
| `measureViaChild`, via `evaluateInstrumentSurface` for an in-scope diff | [instrument-surface-census.mjs](../../scripts/lib/instrument-surface-census.mjs) CLI calls `liveTree` → `ls-files`. | `main` calls `measureTree` in process over live snapshot paths and contents. |
| `measureViaChild`, same caller | Instrument CLI calls `treeAt` → `ls-tree -r --name-only <mergeBase>`. | `measureTree` receives `basePaths`. |
| `measureViaChild`, same caller | Instrument CLI's `treeAt.readText` → `show <mergeBase>:<path>` as needed. | `measureTree` reads `baseBlobs` and uses the captured instrument declarations and exclusions. |
| `runWriteOnlyLedgerStepChild`, via `writeOnlyLedgerStepViolations` for an in-scope change with a baseline | [write-only-ledger-step-ratchet.mjs](../../scripts/write-only-ledger-step-ratchet.mjs) `main` → `ls-files -z -- src`. | Snapshot mode supplies no ratchet callback. The tracked list and live source files can supply the current scan. |
| `runWriteOnlyLedgerStepChild`, same caller | Ledger ratchet `main` → `merge-base <base> HEAD`. | A snapshot-aware check could use the captured comparison base. The checkout child is passed the controller's merge base as `--base` and resolves it again. |
| `runWriteOnlyLedgerStepChild`, same caller | Ledger ratchet `main` → `show <mergeBase>:<baseline>` and `rev-parse HEAD`. | The baseline text and captured head SHA are available for the ratchet's baseline comparison and first-landing logic. |
| `runWriteOnlyLedgerStepChild`, same caller, on first landing or for a refusal away from base | Ledger ratchet `main` calls `readTreeSources` → `ls-tree -r -z --name-only <mergeBase> -- src` and `cat-file --batch` for its source blobs. | The snapshot's `basePaths` and `baseBlobs` can supply the historical scan. |

`runCausedCensusSuites` is called by `main` in checkout mode after selecting joined suites. The following Git calls run only when the head suites fail and the controller needs a private merge-base checkout to check whether the failure is inherited.

| Call in `runCausedCensusSuites` | What its caller needs |
| --- | --- |
| `init --quiet` at the temporary base root | A real repository for the checkout-mode suite rerun. |
| `rev-parse --path-format=absolute --git-path objects` at the original root | The object directory for the temporary repository's alternates file. |
| `for-each-ref --format=%(objectname) %(refname)` at the original root | The refs copied into the temporary repository's `packed-refs`. The controller writes detached `HEAD` separately. |
| `-c core.sparseCheckout=false -c core.splitIndex=false read-tree <mergeBase>` | A complete index at the merge base, written to the temporary index through `GIT_INDEX_FILE`. |
| `--work-tree <baseRoot> checkout-index --all` | Materializes the private index using checkout semantics. |

Snapshot mode bypasses all five calls. `runSnapshotGitFree` and `runSnapshotReach` materialize frozen base blobs for their base reruns. This supplies file content, while suites whose questions require a real repository still need a Git-aware path. Static suites outside the `gitFree` roster and dedicated reach path are reported as unmeasured when selected. `runSnapshotReaders` runs structural readers with Git absent from `PATH` and reports failures attributable to missing Git as unmeasured. [The suite-level Git inventory](../forensics/census-precheck-git-free-gap.md) covers commands inside the selected suites.

## Source-text discovery and the membership verb

The default Git reader in [src/lib/source-text-readers.ts](../../src/lib/source-text-readers.ts) is `checkoutGit(repoRoot)`. It uses `execFileSync("git", …)` with the checkout as its cwd. The precheck admission child and the standalone membership command both call `discoverSourceTextReaders`.

| Function and caller | Git subcommand | Snapshot disposition |
| --- | --- | --- |
| `discoverSourceTextReaders` via `checkoutGit`, called by checkout admission and the membership verb | `ls-files --cached --others --exclude-standard` | Admission uses `snapshotReaderGit` with live-filtered `listedPaths` plus `censusSnapshotPaths`. The unfiltered tracked list preserves roots such as `docs/` for walk inference. Older snapshots fall back to the scoped census paths. |
| `discoverSourceTextReaders` via `checkoutGit`, same callers | `grep --untracked -lE <SOURCE_TEXT_READER_PROBE_ARGV pattern> -- 'test/*.test.ts'` | Admission uses `snapshotReaderGit` to scan the supplied test files line by line. It translates the probe's ERE and pathspec and refuses unsupported shapes. |
| `censusMembershipCommand` in [src/run-task.ts](../../src/run-task.ts), dispatched by the `census-membership` registry entry | `git -C <root> diff --name-only <base>...HEAD` | No snapshot is passed. This is a committed three-dot diff against the requested base, defaulting to `origin/main`. Snapshot live-file comparisons answer a different question. |
| `discoverCensusCandidates` in [src/lib/ci-parity.ts](../../src/lib/ci-parity.ts), through `censusMembershipCommand` → `censusSuiteMembershipFor` → `defaultPreflightSpawn` | `grep --untracked -lE 'ls-files\|readdirSync\|globSync' -- 'test/*.test.ts'` | The snapshot grep adapter can serve this argv shape given a matching test population and live text. The verb does not provide the adapter. Candidate discovery still has to recognize executable walks in each hit. |

The membership verb takes the two `checkoutGit` reads even when `--files` is supplied. That flag only changes output. The admission child already has a snapshot producer for its path list. The standalone verb has no equivalent input, and neither discovery probe can consume a calibration digest.

## Fix-rung snapshot lifecycle

In [src/cli/commands/fix.ts](../../src/cli/commands/fix.ts), the fix rung obtains `censusSnapshotPath` from `deps.writeFixCensusSnapshot` when the harness owns Git and the census applies. The run-task host supplies `writeFixCensusSnapshotAsync` through [run-task-verb.ts](../../src/cli/commands/run-task-verb.ts). After the worker returns, `checkRoundCensus` passes the path through `censusSnapshotForCheck`. This helper requests a fresh snapshot only when a path exists, the round is handling a merge conflict, and a writer is available. It keeps the original path if writing returns no path. The helper itself calls no Git subprocess.

Both writers in [src/run-task.ts](../../src/run-task.ts) use `writeFixCensusSnapshotSteps`. The default host runners in [src/lib/worktree-git.ts](../../src/lib/worktree-git.ts) run these Git commands against the pinned worktree. Before each command, `vetPinnedConfig` or `vetPinnedConfigAsync` runs `config --list --show-scope --null --no-includes` to vet the live repository config. That check needs the live config and falls outside calibration. The commands below produce snapshot data upstream of either calibration helper.

| Call in `writeFixCensusSnapshotSteps` | Produced data |
| --- | --- |
| `rev-parse HEAD` | `headSha` |
| `rev-parse origin/main` | `mainSha` |
| `rev-parse --git-path MERGE_HEAD` | The file to read to decide whether the worktree is merging the captured main tip. |
| `merge-base <headSha> <mainSha>` | `mergeBase` when the captured main tip is not the active merge head. Otherwise the writer uses `mainSha`. |
| `ls-files` | Unfiltered tracked `listedPaths` and filtered `headPaths`. |
| `ls-tree -r --name-only <mergeBase>` | Filtered `basePaths`. |
| `ls-tree -r --name-only <mainSha> -- scripts` | Main-side paths narrowed to script baselines. |
| `cat-file --batch-check` for each nonempty ref/path list | Object headers used to size its batch read. |
| `cat-file --batch` for each nonempty ref/path list | Frozen `baseBlobs` and `mainBlobs`. |

`checkFixCensusSnapshotAsync` passes the path in `RMD_CENSUS_SNAPSHOT` to the trusted controller. After the budget and precheck children, it can run [the affected reach suite](../../test/the-affected-suite-reach-ratchet.test.ts) with the same environment. The suite's `readCodeTree` uses `censusSnapshotPaths` in place of `ls-files -- src scripts bin test`. Its baseline comparison uses `mainBlobs` for both `ls-tree --name-only origin/main -- scripts/affected-reach-baseline.json` and `show origin/main:scripts/affected-reach-baseline.json`.

If the reach suite fails with a complete test summary, `fixCensusSnapshotSteps` calls `inheritedCensusContextSteps` in `src/run-task.ts`. The fix rung also calls those steps via `readInheritedCensusContextAsync` before an eligible round and when rechecking an inherited refusal for refresh. These are live validation reads on the host. A digest over the captured tree cannot check whether the live refs or index moved.

| Call in `inheritedCensusContextSteps` | What it validates |
| --- | --- |
| `rev-parse HEAD`, `rev-parse origin/main`, `merge-base <headSha> <mainSha>` | Current identity against the snapshot's captured identity. |
| `diff --name-only <mergeBase> <headSha> -- <reach-baseline>`, `diff HEAD -- <reach-baseline>`, `diff --cached HEAD -- <reach-baseline>` | Whether the branch, saved work, or index edits the reach baseline. |
| `show <mergeBase>:<reach-baseline>`, `show <mainSha>:<reach-baseline>` | The historical baseline contents used to recognize the inherited resolution migration. Equivalent texts are captured in `baseBlobs` and `mainBlobs` once identity is validated. |

## Census admission scan on 2026-12-27

Measured on a clean checkout of the locally pinned `origin/main` at
`5a95ba27cf79666c851eebef89bbd63dd64ca749` with Node v24.24.0. The implementation branch was one
commit behind. The controller's `listAdmittedCensusMembers` launches a fresh Node child under
`tsx` with a 120 s bound. The checkout run used real Git. For the snapshot run,
`censusSnapshotListedPaths` produced the child input from the clean tree's tracked list, and
`snapshotReaderGit` served the same probe in process. Both input lists contained 16,354 paths.
[Admission child and snapshot path producer](../../scripts/census-precheck.mjs)

### admission child phase timings

These are wall-clock seconds measured inside the actual admission child's code. A temporary
spawn wrapper added timers around the imports and a module load hook timed discovery in memory.
Each mode started with its own tsx cache. The per-hit row includes the test file read and
`sourceTextReaderOf`, with the separately timed nested `runtimeClosure` work subtracted.
The child totals include startup, path and hit normalization, result assembly, and output.
The snapshot column starts at the child and excludes the parent's path-list construction.
[Reader discovery and runtime closure](../../src/lib/source-text-readers.ts)

| Phase | Checkout (s) | Snapshot (s) |
| --- | ---: | ---: |
| tsx preload | 0.450 | 0.080 |
| Import admission table under tsx | 8.273 | 12.218 |
| Import reader module under tsx | <0.001 | <0.001 |
| `ls-files` or snapshot list response | 0.297 | 0.002 |
| Probe grep | 1.651 | 2.964 |
| Per-hit read and parse, excluding closure | 6.900 | 7.176 |
| `runtimeClosure` walks (9 calls) | 5.108 | 7.559 |
| Instrumented child, end to end | 24.050 | 30.968 |
| Uninstrumented child with the same tsx cache | 23.689 | 15.583 |

The uninstrumented reruns returned the same ordered member rows as their instrumented runs.
The elapsed-time differences include the effect of warming the tsx caches.

### probe hit count and kept reader count

Both probes hit the same 3,603 files. Discovery kept 1,294 readers, including 18 with a subject
declaration and no walk. The child admitted 340 census-shaped readers with nonempty walks and 8
static admission-table rows, for 348 member rows. The population controls found readers of both
`src/` and `test/` paths. The controller then removed trigger-listed members from the walk roster,
leaving 289 rows, of which 281 were structural readers.

### joined admitted members per merged diff

The sample is the ten most recent PRs landed on `main` through the measured SHA. GitHub confirmed
each merge and its landed SHA. Changed paths come from
`git diff --name-only --no-renames <landed-sha>^ <landed-sha>`. For each diff, the replay uses
the same roster from measured main, filters it through `withoutTriggerJoinedSuites`, and counts
each row for which any changed path starts with any walk. The last column also deduplicates by
test file, as the controller does when assembling the selected suites. This measures walk joins
before evaluating explicit triggers.
[Controller join](../../scripts/census-precheck.mjs)

| Merged PR | Changed paths | Static rows joined | Structural rows joined | All admitted rows joined | Distinct walk-joined suites |
| --- | ---: | ---: | ---: | ---: | ---: |
| [#24879](https://github.com/craigoley/remudero/pull/24879) | 1 | 8 | 64 | 72 | 67 |
| [#24849](https://github.com/craigoley/remudero/pull/24849) | 4 | 8 | 95 | 103 | 98 |
| [#24807](https://github.com/craigoley/remudero/pull/24807) | 8 | 8 | 87 | 95 | 90 |
| [#24878](https://github.com/craigoley/remudero/pull/24878) | 1 | 1 | 36 | 37 | 37 |
| [#24875](https://github.com/craigoley/remudero/pull/24875) | 2 | 8 | 87 | 95 | 90 |
| [#24873](https://github.com/craigoley/remudero/pull/24873) | 1 | 1 | 36 | 37 | 37 |
| [#24868](https://github.com/craigoley/remudero/pull/24868) | 2 | 8 | 92 | 100 | 95 |
| [#24844](https://github.com/craigoley/remudero/pull/24844) | 2 | 3 | 43 | 46 | 45 |
| [#24861](https://github.com/craigoley/remudero/pull/24861) | 7 | 8 | 93 | 101 | 96 |
| [#24867](https://github.com/craigoley/remudero/pull/24867) | 1 | 1 | 36 | 37 | 37 |

The 340 discovered structural admissions were 3.6–9.4 times the 36–95 structural readers
that joined a diff. That is 245–304 extra structural readers per diff, including 59
removed from walk matching by the trigger tables.

### dominant phase and narrowing

The instrumented children used 20% to 26% of the 120 s bound. Importing the table under tsx was the largest
individual phase in both runs. Reading and parsing hits plus walking their closures together
took 12.008 s in checkout mode and 14.735 s in snapshot mode, the largest block of work.
The probe itself took under 3 s in both modes. These runs establish where completed scans
spend time. Attribution of any historical timeout requires a phase trace from that run.

To target the import, make the child load the admitted projection of `CENSUS_POPULATION` and
the reader runtime policy without loading the full CI parity module graph. To target the reader
pass, use an admission-specific probe with the marker and Git arms of the existing pattern.
The admission filter requires a marker or a recognized Git walk, even when an ordinary read call
supplies a walk. A checkout replay that removed only the `readFile(Sync)?` arm from the probe cut
hits from 3,603 to 1,024, eliminating 2,579 candidate parses (72%). It returned the same ordered
348 admission rows, including their walk lists. The broader discovery call serves other consumers
that need ordinary readers, including the membership command.
[Admission table and reader policy](../../src/lib/ci-parity.ts)

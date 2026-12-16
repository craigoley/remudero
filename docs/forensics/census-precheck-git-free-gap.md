# Census precheck: the git-free snapshot measurement gap

The operator ruling is whether snapshot mode should materialize a Git repository for
Git-needing suites, or keep those suites explicitly deferred to CI. The current
`gitFree` flag records admission to a runner; its absence does not establish that
the suite's subject requires Git.

## Scope and evidence

Inspected the installed checkout on 2026-12-16 at local HEAD
`4c270ead1427003b1c7b65c7bd8085fe396a408d`; validation tools reported the
same locally stored `origin/main`. Remote freshness was not established.
This is a static classification,
not a claim that the suites passed without Git, a runtime calibration, or a
complete CI result. The measurement discipline in
`doctrine/investigation-discipline/a-zero-needs-a-positive-control.md` applies:
an unavailable observation is not a measured zero. The earlier
[runner calibration](../research/census-membership-calibration.md) records startup
failure, not a successful census run.

The dispatch supplied the task contract; no matching task record exists under
`tasks.d/` or `plan/tasks.d/` in this checkout. The requested report was absent
before this edit; the adjacent calibration report was readable as a positive
control. No source or test is changed by this report.

The authoritative population is the evaluated concatenation of
`PRECHECK_TRIGGERED_SUITES` and `PRECHECK_PATH_TRIGGERED_SUITES` in
`scripts/census-precheck.mjs:1632–1950`, including the three rows expanded by
`.map` at lines 1895–1904. Importing those arrays gives **50 rows, 18 with
`gitFree: true`, 32 without it**. This differs from the dispatch's historical
34-row premise. All 32 current undeclared rows appear below; no missing rows
are invented to reach 34.

`gitFreeCensusSuites` (lines 2506–2507) selects only explicit `true` flags.
`runSnapshotSuites` (lines 2649–2664) separates those suites, the special
`SNAPSHOT_REACH` suite, and the remaining suites. It emits
`git-free snapshot reader unavailable for ...` for the last group. Consequently,
**31 undeclared rows are deferred when selected; the 32nd, reach, already has
a snapshot execution path**. These counts concern registry membership, not how
many suites any particular diff selects or executes. Other admitted members and
snapshot controller readers are outside this two-array inventory.

## Classification of every undeclared row

**Needs git by design** means the existing suite tests Git behavior, index
semantics, or history comparisons that a filesystem walk cannot preserve.
**Git-free-able** means its invariant can be evaluated from snapshot files and
appropriate inventories; Git enumeration is replaceable, or no Git work is
apparent in the exercised path. It is a candidate classification, not permission
to add `gitFree: true`. Preserve controls, child behavior, and transitive
dependencies when qualifying a candidate.

Paths in the evidence column are repository-relative. Line numbers are inspection
anchors; the named helpers and tests identify the deciding behavior.

| # | Undeclared suite (`test/` relative) | Classification | Deciding evidence and preservation requirement |
| --- | --- | --- | --- |
| 1 | `ledger-rotation.test.ts` | git-free-able | Ledger fixtures exercise rotation and retained rows. The mutation test `W1-T964: removing the pinning fails the idempotency test` at lines 1128–1210 copies files and invokes a narrowed Node child; it does not create a Git repo. Qualify that child and its copied plan/helpers, not just the ledger unit cases. |
| 2 | `a-union-read-of-an-unretained-step-is-refused.test.ts` | git-free-able | Its final CLI proof at lines 278–289 calls the real union-retention census. `scripts/union-retention-census.mjs:111` uses `trackedSourceFiles` to enumerate source with `git ls-files`; the retention invariant operates on source text. Supply the same tracked source inventory to that production reader and its child. |
| 3 | `spend-is-counted-once-at-its-producer.test.ts` | git-free-able | Imports at lines 3–9 and the producer census use filesystem reads and recursive `readdirSync`; synthetic ledger rows drive spend projections. The broad `#src/run-task.js` import still needs loader qualification; it does not itself prove Git is a required subject. |
| 4 | `env-var-registry.test.ts` | git-free-able | `srcFiles` at lines 16–17 shells out only to enumerate `src/*.ts` and `src/**/*.ts`. Registry comparisons need those file texts, not commit history; preserve the tracked-file domain. |
| 5 | `error-subclass-census.test.ts` | needs git by design | Lines 41–45 invoke the host's `git grep -hoE` engine. The positive-control test at lines 62–73 initializes and stages a real class specifically to establish that engine's behavior. Replacing it with a JavaScript regex would change this proof. |
| 6 | `source-size-baseline-is-enforced.test.ts` | git-free-able | `runRatchet` at lines 46–53 explicitly invokes the filesystem-based legacy `--baseline` mode on private trees. The other checks read CI/config and run dependency-cruiser. Do not confuse this suite with the ratchet CLI's default mode, which compares Git bases. |
| 7 | `the-affected-suite-reach-ratchet.test.ts` | git-free-able (already adapted) | `readCodeTree` at lines 79–85 uses `censusSnapshotPaths` when `SNAPSHOT` exists; lines 119–126 read the historical ceiling from `mainBlobs` instead of `git show`. `runSnapshotSuites` explicitly routes it to `runSnapshotReach`, despite the absent flag. This row is not an unavailable-reader gap. |
| 8 | `node-24-runtime-compatibility.test.ts` | git-free-able | Lines 25, 76 and 157 use `git ls-files` for source/script/bin and test inventories. Reporter, Worker and environment invariants then inspect text or execute Node/shell probes. Snapshot inventories can replace enumeration while preserving the real runtime probes. |
| 9 | `host-capability-fixtures.test.ts` | git-free-able | `testCorpus` at lines 95–100 resolves the root and recursively lists tracked tests with Git. `auditHostCapability` classifies their text, including Git call syntax; it does not execute the audited fixture calls. Preserve recursive membership and declared exceptions. Admission is separately pinned as described below. |
| 10 | `no-test-drives-a-real-preflight-against-the-repository-root.test.ts` | git-free-able | `trackedTestFiles` at lines 91–94 obtains its corpus using `git ls-files test/*.ts`; `scan` checks call text and seam controls. The subject is absence of real nested preflight calls, not Git. Preserve Git's actual pathspec domain and the positive seam-count control. Its snapshot exclusion is explicitly pinned below. |
| 11 | `ci/gates/ci-friction-remedy-f8ac7f1fb15abc0b.test.ts` | needs git by design | Lines 39–45 run the clock-growth and clean-change tests from `test/a-census-this-branch-grows-is-refused-before-the-push.test.ts`. That file's `fixture` at lines 148–166 creates a bare remote, parent repo and linked worktree, commits, pushes and fetches. The actual fixture dependency smoke proof requires Git. |
| 12 | `ci/suites/the-affected-suite-graph-resolves-package-import-aliases.test.ts` | needs git by design | Lines 33 and 112 create `gitRepo` fixtures; lines 121–122 stage and commit the coverage-narrow fixture, and line 127 enumerates the real tree. The real coverage-narrow integration needs a repository even though graph calculations alone can consume file maps. |
| 13 | `rules/compress-src-lib-compaction-ts.test.ts` | needs git by design | Imports `compressionPinBase` at line 9. `test/helpers/compression-pin.ts:38–50` asks whether this pin was added relative to `merge-base origin/main HEAD`, or reads `HEAD` for an untracked pin, before comparing source. A current-tree-only scan loses the conditional historical proof. |
| 14 | `rules/compress-src-lib-status-ts-w1-t12285.test.ts` | needs git by design | Same `compressionPinBase` import at line 9 and history-dependent helper as row 13; token and emitted-JavaScript comparisons must retain the pin's correct base and activation condition. |
| 15 | `rules/compress-src-lib-inbox-ts-w1-t12324.test.ts` | needs git by design | Imports `compressionPinBase` at line 8; the same helper selects the historical inbox source and determines whether the pin applies. A fabricated one-commit repo would not preserve that decision. |
| 16 | `rules/private-improvement-worker-registration.test.ts` | git-free-able | Lines 18–43 import `console-parity-ratchet.mjs`, read the JSON baseline, and call `classifyVerbs`/`ratchetVerdict` on route arrays. No Git invocation is part of those assertions; retain the real baseline and module. |
| 17 | `coverage-session-blanking.test.ts` | needs git by design | Private repos are initialized at line 61 and staged through `gitAdd` at lines 65–66. The tests at lines 374–386 specifically distinguish tracked files from untracked scratch and require a named failure outside a Git repo. Replacing enumeration alone would erase these assertions. |
| 18 | `rules/the-root-scratch-ignore-stays-root-only.test.ts` | needs git by design | Lines 12–16 use a real fixture repo and `git check-ignore`; lines 48–49 force-add a scratch path and verify `ls-files`. The subject is Git ignore/index behavior, not a generic glob matcher. |
| 19 | `rules/trust-root-hidden-text-census.test.ts` | git-free-able | Lines 15–19 resolve the trust root and enumerate its tracked paths with `git ls-files -z`; lines 31–35 read and scan their text. Supply the trust-root inventory, including root files and hidden paths, rather than walking source-only roots. |
| 20 | `every-ci-census-is-asked-before-the-push.test.ts` | needs git by design | Lines 102–107 read the parity baseline from the real merge base; lines 136–143 construct and stage a Git fixture for rule-suite discovery. It also asserts the host-capability suite remains undeclared at lines 210–211. Both history and fixture integration must survive. |
| 21 | `rules/the-janitor-preserves-tracked-artifacts.test.ts` | needs git by design | Lines 20–32 build an index and clean committed fixture; shell controls at lines 50–56 exercise failed index reads and late tracking. Preservation of tracked artifacts under retirement is expressly about Git state. |
| 22 | `ci/a-rejected-census-measurement-retains-its-complete-capture.test.ts` | git-free-able | The inline `DRIVER` calls `runCensusSuitesViaChild` with an explicit `readContext`, a generated Node test, and private capture storage (lines 22–79); the producer at lines 90–116 inspects surviving receipts. No Git repo is its subject. Preserve actual child exit and retained-byte checks. |
| 23 | `ci/gates/an-incomplete-census-capture-survives-its-producer-exit.test.ts` | git-free-able | Its inline `DRIVER` invokes the census child over a generated fixture and tests timeout/capture custody; `producer` launches that driver at line 124. Qualify the real timeout/exit and filesystem fault paths, rather than substituting successful fixture receipts. |
| 24 | `baked-supervisor-inputs.test.ts` | needs git by design | Lines 65–74 create a real repo, record a build SHA, commit a changed baked module, and assert `checkImageDrift` returns the new SHA. Catalog/closure checks alone are file-based, but the full suite includes this Git drift proof. |
| 25 | `a-busy-primary-reaches-its-image-recycle.test.ts` | git-free-able | Lines 87–91 create placeholder `.git` directories and an explicit fake `git` executable; lines 126–137 render and execute the real launcher under those stubs. Git command spelling here belongs to the simulated launcher protocol; the fixture supplies its own implementation. Preserve Bash/tool availability and stub PATH precedence. |
| 26 | `acr-build-trigger.test.ts` | git-free-able | Imports at lines 2–6 and `workflowPath` at line 21 lead to baked-path catalog, YAML and ignore-file reads. Workflow strings naming GitHub or Git are inspected data, not calls to a Git executable. |
| 27 | `architecture-fitness.test.ts` | git-free-able | `testCorpus` at lines 17–22 and the script census at lines 501–502 use Git to obtain file inventories. Remaining proofs run dependency-cruiser, loader checks, and file fixtures. Preserve both test and script populations and the installed parser controls; absence of a direct Git call in one proof is insufficient qualification. |
| 28 | `orphan-sweep-names-the-third-party.test.ts` | git-free-able | Lines 44–48 use Git only to locate and recursively list the tracked tests. The census at lines 155–177 reads those files to compare real-sweep fixture declarations with lock use; it does not run all the fixtures it scans. |
| 29 | `the-mutant-loader-resolves-every-relative-import.test.ts` | git-free-able | Lines 27–31 enumerate tracked tests; later cases rewrite fixture imports and load a real copied module through `writeMutantModule`. Snapshot membership can replace the Git listing without replacing that executable loader proof. |
| 30 | `every-test-basename-is-unique.test.ts` | needs git by design | Lines 18–23 explicitly define the Git population as cached plus untracked, nonignored tests. Lines 26–43 independently walk the directory and assert equality with that population. Feeding both sides the same snapshot list would destroy the independent control. |
| 31 | `gardeners/the-memory-tuner-fixture-shares-a-clock-with-its-shell.test.ts` | git-free-able | Lines 9, 18 and 27 run three real shifted suites through `runSuiteShiftedMeasured` (`src/lib/gate-gardener.ts:657`). The beat fixture provides its own fake Git at `test/the-beat-publishes-each-daemons-memory-high.test.ts:84`; the other targets exercise memory/sweep fixtures. Qualification must include all three child suites and their private clock/TMPDIR behavior. |
| 32 | `sandbox-subject-generator.test.ts` | git-free-able | Lines 19–21 load the real learnings index; the cases call `generateSandboxTask` over that index and one explicit fallback fixture. `src/lib/wipe-test.ts` also contains Git-based reset machinery, but these generator calls do not exercise it. Include `learnings/`, not just census source roots. |

Totals: **12 needs git by design; 20 git-free-able, including the already
snapshot-aware reach suite**. Among the 31 currently deferred rows, this leaves
19 adaptation candidates and 12 requiring the Git-capable execution decision.

## The snapshot exclusions are reviewable pins

`test/a-fix-round-snapshot-check-runs-the-git-free-joined-suites.test.ts:96–108`
contains the named test
`W1-T9484: a joined suite that needs git stays NOT MEASURED and names itself, beside a measured git-free one`.
It selects
`test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts`, asserts
that `gitFreeCensusSuites()` excludes it, and requires status 2 plus the
unavailable-reader diagnostic. Thus adapting that scanner and adding its flag
also requires an explicit change to this pin; a flag-only edit contradicts it.
The title describes its current admission status, not proof that the scanner
intrinsically needs Git.

The host-capability pin is in a different file at this checkout:
`test/every-ci-census-is-asked-before-the-push.test.ts:210–211` asserts
`!precheck.gitFreeCensusSuites().includes("test/host-capability-fixtures.test.ts")`,
with the reason that tracked-test enumeration needs Git. It is not in the
snapshot test named above. A future snapshot-backed inventory would need to
replace that reason and pin visibly while preserving recursive tracked coverage.

The existing git-absent qualification test in the snapshot file at lines 115–149
provides useful controls: Git must really fail with ENOENT, a deliberately
Git-spawning test must fail, and the declared suite group must produce a test
summary without Git ENOENT. Those controls establish Git absence and observed
execution; they do not establish that all semantic assertions passed merely
because no Git error appeared.

## Pending operator ruling

Two execution policies need a ruling; this report does not select or implement
either one:

1. **Materialize a Git repository from the snapshot for Git-needing suites.**
   Provide a Git executable for real fixture repos and a faithful repository for
   suites reading the candidate's own index/history. A bare `git init` plus one
   seed commit is insufficient for `merge-base origin/main HEAD`, historical
   `git show`, tracked/untracked distinctions, ignore behavior, and compression
   pin activation. Preserve snapshot head/base/main provenance, subtraction of
   inherited failures, and errors when the required history is unavailable.
   Qualify this policy using real suites and both healthy and violating inputs.
2. **Keep Git-needing suites deferred to CI.** Retain named NOT MEASURED results
   for selected suites and identify CI as their measurement site. Do not turn
   unavailable into pass or describe a snapshot-only result as complete census
   coverage. Git-free-able candidates can be qualified separately, with visible
   pin changes and inventories matching each suite's existing domain.

For candidate adaptations, trace the data path from the snapshot producer to
each suite and each nested child. `censusSnapshotPaths` covers census roots;
`censusSnapshotListedPaths` can expose the wider producer inventory when
`listedPaths` is present (`scripts/census-precheck.mjs:112–132`). Root trust
files, workflows, `bin/`, docs and learnings cannot be assumed to exist in a
source-only inventory. Old snapshots without that field take the narrower
fallback. The production producer at `src/run-task.ts:10621–10626` obtains
`listedPaths` from real `git ls-files`, derives the narrower `headPaths`, and
reads `basePaths` from the merge-base tree. That producer does not encode a
separate untracked/ignored index state or an arbitrary Git history. A fixture
that injects an inventory without a production producer is not evidence that
the adaptation works.

The decision boundary is explicit: before claiming those twelve Git-dependent
rows measured locally, establish the materialized repository contract and
successful controlled executions. Until then their snapshot result remains
unmeasured, and CI remains the execution site. This document changes neither
the registry's admission flags nor the existing pins.

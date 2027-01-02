# Research same-head platform-aware test-selection shadows against a complete reference

The proposed comparison checks a frozen test selection against a full run of
the same source head on the same platform. Same-head results,
native-platform coverage, missed-failure rates and resource savings are
**UNKNOWN**. Source inspected at `a2cb521e482a6cc5cc0ef11fb728827e123ee8c8`.

## Same-head paired reference and applicability

The unit of comparison is one tested source head on one platform. Freeze the
candidate's exact suite list and reasons before revealing reference results.
Run the candidate subset and the full reference in separate, equivalent
environments in any subsequently authorized trial. A log-only shadow can
measure which reference failures the proposed list omits. It provides an
estimate of suite savings and leaves execution and resource savings unknown.
Both arms are research evidence alongside required CI.

- Pin the actual checked-out commit and tree for both arms. For a PR merge
  checkout, keep the merge SHA, PR head SHA, base SHA, changed paths and exact
  diff separately. A later main run is a different comparison, even when it
  follows the same PR.
- Pin OS and image, architecture, filesystem and mount capabilities, Node
  version and executable identity, loader, dependency lock and installed
  dependency identity, setup and reporter versions, fixture inputs and seeds,
  relevant environment, flags, retries, timeouts and concurrency. Use separate
  clean fixture and output directories with equivalent cache conditions.
  Record the shard plan and any difference in scheduling or instrumentation.
- Start from the physical suite paths at that tree and reconcile them with the
  full CI command and shard input lists. Include nested paths, new files and
  the full disposition of files routed to other CI jobs. List those jobs
  separately if they fall outside the coverage comparison. A routing rule is
  distinct from platform inapplicability. For a CI-wide claim, obtain matching
  evidence for those jobs too.
- Use the same reference population for both arms. Track each suite by
  repo-relative path and each case by suite, source location, parent path and
  occurrence within the run. Reconcile runner terminal events with the inventory
  and per-file and final summaries. Use a source-bound expected case inventory
  where available to identify omissions, including conditional discovery.
  If a file never starts and its case count is unavailable, keep its suite row
  and mark its case population unknown. Do the same for orphan or ambiguous
  case results. Keep retry attempts attached to the original identity.

Use two fields for each physical identity. The observed outcome records
executed pass, executed fail, error, cancelled, skip, todo or unknown.
The applicability field records applicable, evidenced not-applicable or
unknown. Retain raw outcomes and counts, then reconcile the reference into
executed pass, executed fail, error, cancelled, unknown and evidenced
not-applicable. An all-skipped file remains in the suite inventory with its case
dispositions. A file with passing and skipped cases retains both counts.
Keep candidate selection membership separate from candidate execution.
An intentionally omitted case keeps its reference disposition and has no
candidate execution outcome.

A skip qualifies as not-applicable only with the exact guard or reviewed
declaration at the tested head, the affected case identity and the observed
platform or capability that makes the guard apply. A Linux skip of a case
that requires APFS stays counted as a physical case and as a raw skip. When
the source and host evidence agree, count it as not-applicable on Linux.
Establish its applicability separately on macOS with the actual filesystem.
The Darwin guard in [the APFS seed clone test](../../test/dependency-seeds.test.ts#L279)
is evidence for the Linux disposition. Verify APFS independently for a native
capability claim. The [Linux thread tests](../../test/console-api/serve/thread-names-reach-the-os-on-linux.test.ts#L27)
and [macOS memory test](../../test/the-test-slot-pool-is-sized-by-measured-capacity.test.ts#L183)
show why selecting a file alone cannot prove case execution. Missing guards,
unexplained skips, todo outcomes without execution evidence and ambiguous
case identities remain unknown in the reconciliation.

### Current producers and consumers

| Path | Source and present evidence |
| --- | --- |
| Full coverage population | The `coverage-ratchet` matrix uses Ubuntu 26.04 and 24 shards. The coverage step feeds `--select-all` output to the Node runner for full shards and stages `ran-files.txt`. `listTestFiles` supplies the file inventory and `partitionProblems` checks ownership and ledger agreement for the full partition. A file list or successful partition check establishes input coverage. Terminal outcomes are required for case coverage. [CI matrix](../../.github/workflows/ci.yml#L2298), [coverage command](../../.github/workflows/ci.yml#L2671), [partition check](../../.github/workflows/ci.yml#L3052), [inventory](../../scripts/test-tier-manifest.mjs#L390), [partitionProblems](../../scripts/test-tier-manifest.mjs#L847) |
| Static selection | `readAffectedSuitesInput` supplies the checkout listings and package aliases. `buildAffectedSuitesGraph` follows module edges. `sourceFilesATestReads` adds source readers, and `selectAffectedSuites` also consumes recorded selector edges and explicit path rules. `changedSymbols` and `callerReachableSuites` supply the symbol-based narrow arm. [Selector](../../src/lib/affected-suites.ts#L1134), [module graph](../../src/lib/affected-suites.ts#L624), [selector edges](../../src/lib/affected-suites.ts#L686), [caller lookup](../../src/lib/ci-parity.ts#L3407) |
| Non-code paths and descriptors | The nightly read-map lane sets up `installReadMapFromEnv`. `installReadMap` and `patchFsForReadMap` track reads and listings, including descriptor lifetimes. Unresolved descriptor reads mark coverage unknown. `passingSuites` supplies the filter for retained records, then `readReadRecords` and `buildReadMap` produce the nightly map stamped with its SHA. Author preflight's `nightlyReadMap` and `authorReadMap` fetch and bind it to the diff base. `readMapProblem` and `readMapPathProblem` govern its use, and `readMapReaders` maps the changed paths to readers and listers. A passing-file map cannot supply the complete reference census. [Nightly read-map steps](../../.github/workflows/coverage-nightly.yml#L308), [descriptor recorder](../../test/setup/read-map.ts#L149), [builder](../../scripts/build-read-map.mjs#L31), [author preflight](../../scripts/preflight-author.mjs#L984), [selector map checks](../../src/lib/affected-suites.ts#L259) |
| Executed-code evidence | Nightly V8 reports feed `buildImpactMap` with the nightly SHA. CI chooses an available nightly artifact pinned across shards. The shadow CLI supplies it and the base to `readImpactArmInput` and `impactArmSelection`. The live short run calls `scripts/select-executed-suites.mjs:main` and `readExecutedSuites` for additions to the narrow list. These additions and the impact shadow are distinct computations. [Nightly builder invocation](../../.github/workflows/coverage-nightly.yml#L227), [CI artifact lookup](../../.github/workflows/ci.yml#L2515), [map builder](../../src/lib/test-impact-map.ts#L624), [impact arm](../../src/lib/test-impact-map.ts#L1086), [short-run additions](../../.github/workflows/ci.yml#L2646) |
| CI and optional shadows | `scripts/select-affected-suites.mjs:main` reads the workflow's changed files, diff and actual shard log. It calls `shadowRecord` and emits `AFFECTED-SUITES-SHADOW` after the test command with an advisory exit. The optional `qualifiedSymbolShadow` and `qualifiedShadowFailures` path requires `--qualified-symbol-shadow`. The current coverage call passes the optional impact map, and supplies neither the qualified flag nor a read map. [Coverage call](../../.github/workflows/ci.yml#L2719), [CLI](../../scripts/select-affected-suites.mjs#L51), [shadowRecord](../../src/lib/affected-suites.ts#L2713) |
| Collector | `selectorShadowGardenPass` reads hosted logs through `readCoverageShardLogsAsync` and calls `runSelectorShadowGardener`. `parseSelectorShadowLines` parses rows. `selectorShadowReading` checks the expected shard-record count and impact-field agreement, then tags narrowed coverage. `foldSelectorShadowObservations` excludes those narrowed observations from miss scoring. This completeness check is at the shard-record level. [Garden wiring](../../src/lib/garden-registry.ts#L1177), [row parser](../../src/lib/selector-shadow-gardener.ts#L192), [reading and fold](../../src/lib/selector-shadow-gardener.ts#L700) |
| Platform and corpus tools | `readMapPlatformReporter` emits raw Node event and runtime metadata when explicitly attached. `assessReadMapPlatformOutcomes` checks a supplied Linux x64 binding against a specific Node version, counts and declarations. `prepareReadMapCorpus` and `collectReadMapCorpus` bind a separate read-map observation to a clean checkout and its records. Their schemas provide useful checks for a future pair. The coverage command above uses other reporters, and the platform assessor's runtime check supplies no native macOS evidence. [Event reporter](../../scripts/lib/read-map-platform-reporter.mjs#L31), [assessor](../../scripts/lib/read-map-platform-outcomes.mjs#L33), [corpus preparation](../../scripts/lib/read-map-corpus.mjs#L59) |

On a push to main, the fast and slow lanes supply the full test run used by
the post-merge check. Nightly coverage separately runs its full instrumented
partition at the nightly SHA. Accept an archived run as the paired reference
only if it satisfies all pair bindings and outcome checks. In a hosted PR
coverage run, require every shard's `COVERAGE-SELECTION: all` marker and the
matching physical partition and terminal outcomes. [Fast lane](../../.github/workflows/ci.yml#L173),
[slow lane](../../.github/workflows/ci.yml#L1357),
[nightly coverage selection](../../.github/workflows/coverage-nightly.yml#L85),
[narrow-marker regression](../../test/gardeners/a-narrowed-coverage-run-is-not-shadow-evidence.test.ts#L28)

## Missed-failure and resource measurement contract

For each head, platform and named selector arm, publish the physical suite and
case totals, disposition counts, unknown populations, and selected, omitted and
fallback counts. Reconcile the totals against the inventory. Keep every enrolled
pair in the accounting, including incomplete pairs. Reserve a separate count
for pairs that qualify for a complete comparison.

| Measure | Calculation and evidence |
| --- | --- |
| Reference failures | Count distinct applicable failed suites and cases in the full reference. Report first-pass failures, retry recovery and persistent failures separately under the same retry policy. Show failing identities and excerpts. Keep infrastructure errors and cancellations visible. |
| Missed failures | Count distinct reference-failing suites absent from the frozen candidate list. Divide by the corresponding reference-failing suite count and report both integers. Report the case-level equivalent against the reference-failing case count. A selected suite with a missing or discrepant case outcome is an execution discrepancy. Track it separately from an omitted suite. |
| Missed edges | Count validated changed-path-to-failing-suite relationships missing from the candidate, over all independently validated applicable failing relationships in that cohort. Count each path and suite pair once per head and platform. Use an isolated change or paired cause check to establish an edge. Keep unattributed omissions visible at suite level without assigning every changed path as a cause. Report synthetic and historical results separately from held-out results. |
| Selection savings | Report omitted physical suite paths over reference suite paths. Show omitted applicable cases over known applicable cases, with the physical and unknown counts beside them. Report full fallbacks separately and include them in aggregate policy savings. |
| Time and memory | Record end-to-end wall time, time to first actionable failure, selector and map-read time, test and retry time, and total runner time across shards. Report runner peak memory over the process tree or job boundary, with the measurement method. For concurrent shards report the peak per runner and the peak concurrently observed total if available. |
| Storage and fallback | Measure allocated bytes at start, high-water mark and end in isolated output and fixture roots. Measure reclaimed bytes after cleanup in the same accounting boundary. Include coverage and retained or uploaded artifact bytes separately. Identify shared blocks and caches explicitly, especially on APFS. Compare paired deltas in seconds and bytes, and report the cost of a direct full run and of switching to full after paying selection or partial-run costs. |

A zero failure denominator yields no miss-rate estimate. Missing evidence,
unexplained skips, source or descriptor mismatch, partial results and
cancellations that leave outcomes unresolved make the pair's miss rate
**UNKNOWN**. Preserve any confirmed omissions as lower-bound observations.
Report missingness by platform and change class, along with complete-pair
counts, exact numerators and denominators, and uncertainty intervals.
Use the head as the resampling unit when estimating uncertainty across heads.
Also report the number of heads with any omission among heads with reference
failures. For zero misses on independent failure-bearing heads, use the
one-sided exact binomial upper bound for that head-level probability.
Keep the result unknown when the sample cannot support the independence
assumption or the required precision. A pooled Linux result cannot resolve
macOS uncertainty.

Keep run and attempt IDs, tested and base SHA, workflow and job IDs, runner and
fixture fingerprints, per-shard suite lists, outcome logs and artifact digests.
Record the producing SHA, artifact identity, schema, platform and validation
status of each selector map. An older map may be a deliberate candidate input.
Its provenance and admissibility must be established, and the reference must
still execute the tested head. Store the frozen selection and the reason for
each fallback with the evidence. Keep human labels `NULL` or `UNKNOWN` until
a human actually supplies them with provenance. Synthetic controls are
training-ineligible.

Retain historical omissions as observations. The source records W1-T10356's
`test/baked-supervisor-inputs.test.ts` miss in run 39573110596 and the current
path rule covering it. The existing view-owner recovery preserves a hosted
omission with a recovered retry and separate replay provenance. Neither
observation is a new held-out pair. [Recorded W1-T10356 edge](../../src/lib/affected-suites.ts#L1518),
[view-owner recovery](w1-t15798-selector-shadow-reproduction.md)

## Default-off promotion and fallback decision

Use the following falsifiers in any authorized evaluation. Freeze the held-out
heads before tuning and keep historical repairs and injected tests outside
that sample.

| Control | Required observation |
| --- | --- |
| Physical file and case controls | Reconcile disk paths, including a nested or newly added suite, with the full reference inventory. A changed test selects itself when selection applies. A known included failure and a guarded skip both appear in terminal data. Removing a suite from a shard input or dropping its terminal events leaves an unknown row or population even if the shard still emits a summary. |
| Missing edge and restoration | On a disposable synthetic pair, use a known failing suite reached through a module, helper or non-code read. Remove its reachability from the selector input while keeping the tested tree and full reference fixed. The omission must appear in the relevant arm. Restore the edge and recover the suite. If an independent route keeps it selected, the edge removal was not a valid omission control. |
| Mismatched evidence | Supply the wrong source or map binding, an unresolved descriptor or a descriptor record whose identity does not match its source. Expect an explicit refusal or fallback. Keep the unqualified arm's rate unknown. |
| Incomplete and stale evidence | Drop, duplicate or cancel a shard, retain a narrow marker, mix attempts, or substitute a terminal artifact from another source head or platform. Reject the complete-pair claim even if the row count matches. Test stale or unproven map ancestry separately from a stale reference head. A named map fallback remains measurable as a policy decision when the reference is valid. |

The existing `selectorShadowVerdict` reports readiness for review with
failure and run minimums. Current CI separately reads `RMD_AFFECTED_SUITE_LIVE`
and `REFRESH_DECISION`. The flag is set to `0` in the workflow, and
`scripts/refresh-short-run.mjs:decide` can still admit eligible PR short runs.
The aggregation job passes the PR head to `buildRecord`, which writes shard
file lists and head metadata without a platform field. `parseRefreshShortRunRecord`
and `runRefreshShortRunMisses` match the recorded PR head to a merge and
compare those file lists with subsequent main CI failures by main SHA.
The latter can set `refs/rmd-switch/affected-tests-off` after its red-spell
bound is exceeded. `decide` reads that ref and returns full. This is an
existing rollback signal across heads. The proposed same-head comparison
requires a separate promotion decision. [Readiness](../../src/lib/selector-shadow-gardener.ts#L814),
[coverage admission](../../.github/workflows/ci.yml#L2614),
[short-run producer](../../.github/workflows/ci.yml#L3186),
[artifact schema](../../scripts/refresh-short-run.mjs#L154),
[post-merge consumer](../../src/lib/refresh-short-run-misses.ts#L168),
[switch reader](../../scripts/refresh-short-run.mjs#L64)

Recommend default-off admission for any new selection policy. Prefer a full
reference when selection is unknown or when changes affect dependencies,
shared helpers, configuration, discovery, the test harness or fixtures with
uncertain reach. Before reviewing promotion, set risk and resource bounds
for each supported platform, a minimum failure-bearing sample, a maximum
reference gap in heads and elapsed time, and a rollback trigger. Measure the
periodic policy on the held-out stream using preselected full-reference
heads in each platform and change class. Include triggered full runs after
input changes or evidence loss. Report realized cadence, longest gap, time to
detect an omission and total fallback cost. A miss or unresolved bound keeps
the new policy off. Microsoft's VSTest guidance provides a precedent for safe
fallback, periodic full runs and paired validation within its supported
context. [Microsoft Test Impact Analysis](https://learn.microsoft.com/en-us/azure/devops/pipelines/test/test-impact-analysis?view=azure-devops)

Automatic promotion, narrower required testing and native workloads require
separate reviewed authority. Existing capacity limits, one-use grants, the
pilot gate, active work, reviews and serving remain governed by their current
controls. This report is a protocol for review.

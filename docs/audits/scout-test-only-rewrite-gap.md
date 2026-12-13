# Scout test-only rewrite gap: bounded diagnosis

The historical rewrite refusal is identified as `design-invariant-proof`; the current live
blocker is UNDECIDED because the fleet ledger and gardener state are UNREAD. The generic
gardener writes the symptom dynamically, although the scout's literal lookup cannot find it.
Neither fact establishes a need to widen W1-T9267, whose implementation has already merged.

This is one read-only diagnostic pass on 2026-12-13, at
`0f60b5e302743625379aafa107a73afff7675271`. Only this audit and the required generated docs
index are publication outputs. No task scope, plan record, source or ledger is changed.

## W1-T9267 RECORD

W1-T9267 is **absent from origin/main's task records** at the audited SHA. Its current
record status, origin and files list therefore cannot be quoted from main. In particular,
the historical single-test-file shape is not a current record read.

The read commands used instead of the prohibited worker git/gh commands were:

```text
github.fetch https://api.github.com/repos/craigoley/remudero/branches/main
github.fetch https://api.github.com/repos/craigoley/remudero/git/trees/0f60b5e302743625379aafa107a73afff7675271?recursive=1
github.fetch_file craigoley/remudero plan/tasks.yaml ref=main
```

Here `github.*` denotes the connected GitHub tool, not a repository CLI command. The branch
API returned the audited SHA; reading the worktree HEAD ref and cached origin/main ref as
files returned that same SHA (behind-count 0 at observation). The recursive tree was complete
(`truncated: false`, 14,871 entries). It contains neither this audit nor a W1-T9267 or
W1-T15249 shard. The monolith blob is `4f7b11c7c694a482e077db0e692abc5874cf6611`.

The content search also covered all 5,351 task files: the monolith and 5,350 YAML shards.
Local files were read with Node fs, their Git blob SHA-1 values calculated from
`blob <length>\0<bytes>`, and sorted `path:sha` inventories compared with the API tree using
a 32-bit FNV-1a checksum (both 2,918,399,554, same file count). Searching those contents with
`^\s*-?\s*id:\s*W1-T9267\s*$` found no record; W1-T15249 was also absent. The positive control,
the same search for W1-T13208, found
`plan/tasks.d/W1-T13208-a-scout-record-never-demands-a-fix-its-files-cannot-hold.yaml`.
The supplied task contract therefore governs this audit; it supplies no numbered source-line
citations to revalidate. Its named source symbols were read at this HEAD before editing.
All six acceptance grep proofs were absent on main because their target audit was absent.
An exact-task merged-PR search for W1-T15249 returned none; this is not an already-satisfied exit.

Historical context has a separate source. W1-T13208's rationale lists W1-T9267 among six
test-only drafts without an approximated literal writer. Its note describes historical
measurements, not today's task record. More decisively,
[PR #21260](https://github.com/craigoley/remudero/pull/21260) names the symptom
`scout.garden_filing_failed`, carries the exact `Remudero-Task: W1-T9267` trailer and has
`merged: true`, `merged_at: 2026-11-29T03:36:03Z`, merge SHA
`6b446651ad2cb829e7611b32ff100672c269db6d` in the PR API. Its changed-file API lists
`src/lib/scout-gardener.ts` and `test/scout-scout-garden-filing-failed.test.ts`.
That establishes a merged implementation, not the absent record's current fields.

## WRITER LOOKUP

The scout's W1-T10261 lookup is `scoutWriters`, called by `scoutShard` when symptom files are
empty. It reads tracked src/scripts files via `scoutSourceTexts`, scans string literals with
`countScoutStepLiterals`, ranks literal counts and returns at most three paths. It does not
evaluate template substitutions. I invoked this actual production lookup through `scoutShard`,
without supplying writer files, using the repository root and a non-persisted probe task id:

```js
scoutShard({ step: "scout.garden_filing_failed", older: 1, newer: 1,
  total: 2, files: [] }, "W1-T999999", [2], process.cwd())
```

Result: no refusal; files only
`test/gardeners/scout-scout-garden-filing-failed.test.ts`; first claim
`the code that writes scout.garden_filing_failed is located and named`.
`countScoutStepLiterals` over `src/lib/gardener.ts` returned **0** for that complete step.
The same production lookup on `scout.record_refused` returned `src/lib/scout-gardener.ts`
before its test and a fix claim. This positive control proves the lookup saw tracked source;
the zero means no literal match, not no runtime writer.

**Yes, src/lib/gardener.ts writes the symptom.** The deciding symbol is `gardenPassBody`:
its filing-failure catch calls:

```ts
deps.log(`${spec.name}.${refusal?.outcome === "repeat" ? "landing_repeat_skipped" : "garden_filing_failed"}`, { reason });
```

The production chain is `buildRegisteredGarden`'s `case "scout"` in `src/run-task.ts` →
`scoutGardenSpec` (`name: "scout"`) → `runGardenAsync` → `gardenPassBody` → `deps.log`.
`gardenRunCommand` supplies the concrete logger and `GARDEN-${name}-${nextLaneEpochMs()}`
run id, then calls `appendLedger` with `task_id: "DAEMON"`, `step`, and the payload.
Thus a real non-repeat filing failure produces `scout.garden_filing_failed` dynamically.
The catch logs a failure arising earlier; identifying its writer alone does not identify
the operation that prevented a rewrite.

## REWRITE GAP CAUSE

The table distinguishes code reachability from evidence that an operation actually blocked
a live pass. UNDECIDED never means an observed zero.

| Candidate | Disposition | Deciding symbols and evidence |
| --- | --- | --- |
| (a) Failed open-run listing | UNDECIDED live cause; IN as a possible stop | `openScoutRuns` awaits the paginated GitHub head listing; `requireScoutRuns` throws if it was not supplied. `scoutGardenSpec.inventoryAsync` obtains it before `scoutInventory`; `prepare` can obtain it again before batching. The production caller supplies no fake listing. A failed read stops this route; no live listing-failure rows were readable. |
| (b) Landing an edit to an existing record | IN historically; UNDECIDED for any current live stall | `scoutDraftRewrite` now adds the missing design invariant and calls both `machineShardFilingRefusal` and `machineShardLintRefusal`; the latter enables `requireDesignInvariantDeclaration`. W1-T13208 criterion 3's executable control demonstrates the original draft is refused by `design-invariant-proof` and the rewritten draft passes. `gardenPassBody` still runs the landing guard, merged-plan lint and `ws.land`, any of which can prevent landing. No live verdict identifies which one fired now. |
| (c) Refusal memory | UNDECIDED live cause; IN as a conditional mechanism | `gardenDraft` calls `gardenOffered`, comparing a saved refusal through `refusedActionBlob`. `attributeGardenRefusal` is the producer of that saved blob. For a matching shard path, it hashes the planning checkout's unchanged shard, so a refused workspace rewrite can remain excluded until those planning bytes change. But `gardenActionShard` matches `action.target` against shard basenames, and scout rewrite targets are symptom steps, not task ids; a scout shard ordinarily starts with `W1-T...`, so the saved path can be undefined and the blob can instead hash the action. The lone no-path action is explicitly retried; multiple unchanged actions can be dropped. Ordinary non-bisecting lone merged-lint refusals are not recorded. State and attribution rows are UNREAD, so a shard-byte deadlock cannot be asserted. |
| (d) Per-pass budget | OUT as a direct cap on existing rewrites | `scoutInventory` applies `budget` and `blocked` only to newly `selected` symptoms. `scoutDrafts` independently returns `rederive`; `candidates` prepends it to `selected`. W1-T13208 criterion 5 runs with `mergedLastDay: () => 0` and still counts a rewritable draft. Fresh filings may defer rewrites, but `prepareBatch`, `deferredDrafts` and `apply` give rewrites the next turn. W1-T9267 criteria 1 and 3 exercise both batches. This does not rule out other shared-driver holds. |
| (e) Refusal row and its reason | IN historically as a measurement defect; OUT as the current payload-key collision; UNDECIDED live reason counts | The current `prepareBatch` and fresh-filing branch emit `scout.record_refused` with `symptom_step` and `refused_task_id`, not overriding `step` or `task_id`. `scoutWrote` also excludes scout-origin rows from symptoms. W1-T13428 tests exercise the real ledger writer. Main's W1-T13285 record is blocked/retired, superseded by W1-T13428, rather than open as the older premise says. |

The historical lint finding is supported by
[merged PR #20266](https://github.com/craigoley/remudero/pull/20266), merge SHA
`ed6774df682d647ba90a4f1aa2caad15c84806bf`, merged 2026-11-22T16:26:26Z. Its recorded
decision names the missing design invariant as the cause of the plan lint refusals.
This audit reproduced the regression control, not that pass's original ledger observation.

A second historical failure is established by #21260 and its regression: mixing fresh
filings with existing-record rewrites in one landing failed with a separate plan destination;
an absent draft threw ENOENT. Current `prepareBatch`/`apply` separates batches, logs an absent
draft and continues peers. Both changes are in `scout-gardener.ts`. Neither establishes that
changing the shared gardener driver is today's remedy.

### Ledger query coverage and refusal counts

The policy explicitly denies reading `/home/node/Remudero/state`. No denied read, indirect
reader, escalation or substitute state store was attempted. No authorized fleet export was
provided. All three required archive forms are **UNREAD**, not absent or empty:

| Source | Files opened | Newest ledger timestamp |
| --- | --- | --- |
| `state/ledger.*.ndjson.gz` | UNREAD | UNREAD |
| `state/ledger.*.ndjson` | UNREAD | UNREAD |
| `state/ledger.ndjson` | UNREAD | UNREAD |

The bounded historical query would start at 2026-10-20T00:00:00Z and end at this audit's
observation. It must read the complete union through `rmd ledger-grep` on an authorized host,
with coverage per archive form and the newest parsed timestamp from that whole corpus.
The required counts are currently:

| Query | Selection and grouping | Count | Newest timestamp read |
| --- | --- | --- | --- |
| Refusals | `run_id` starts `GARDEN-scout-`; explicit `step == scout.record_refused`, plus legacy symptom-stepped rows with a refusal reason; group by run id and reason | UNREAD | UNREAD |
| Pass outcomes | Same run-id prefix; scorecards, filing/landing failures, attributed/dropped refusals and open-run read failures; join by run id | UNREAD | UNREAD |
| Rewrite landings | Rewrite task/path in scout landing evidence joined to a merged plan PR or record diff; never rely solely on a former PR-title substring | UNREAD | UNREAD |
| Known-rewrite control | Apply the identical rewrite selection to a draft independently known to have been rewritten, checking that task/path is returned | UNREAD | UNREAD |

The legacy refusal classification must retain raw step, task id and reason, because the old
payload overwrote the row identity. It must distinguish refusal-shaped reasons from ordinary
pass failures, not count every `GARDEN-scout-*` failure as a refused record. Missing reason
values belong in an explicit unknown bucket. W1-T13208's note reports 192 mis-stepped rows
in November 14–16 archives, but those are a prior author's observation, not counts obtained
in this pass and not a current per-run/per-reason census.

## POSITIVE CONTROL

**The live rewrite-query control could not run.** Its corpus and newest ledger timestamp
are UNREAD, so there is no measured absence of rewrites and no claim that an old archive
covers the requested window. Criteria (c)'s live counts and (d)'s ledger replay remain
unfulfilled pending an authorized export with corpus coverage and timestamps.

The available behavioral control is narrower: the unchanged W1-T13208 criterion 3 test
rewrites known fixture drafts W1-T99110 and W1-T99111 through `scoutGardenSpec.apply`, then
reads their task files and validates writer scope/investigation claims and lint acceptance.
It also proves the original located draft fails `design-invariant-proof`. This is a fixture
replay, **not** a live rewrite-history query. The source lookup control above likewise proves
only lookup coverage. Neither can stand in for the missing ledger control.

After verifying the three paths existed with `ls`, the single sequential test invocation was:

```sh
node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts test/gardeners/a-scout-record-never-demands-a-fix-its-files-cannot-hold.test.ts test/scout-scout-garden-filing-failed.test.ts test/a-scout-refusal-row-keeps-its-own-step-name.test.ts
```

The runner exited 0: tests 13, pass 13, fail 0, skipped 0. These are existing tests on the
audited SHA; they establish current behavior under their fixtures, not production frequency.

## SCOPE AMENDMENT DISPOSITION

**No files widening is established as a remedy for W1-T9267.** The record is absent on main,
its implementation merged in #21260, and the reproduced historical rewrite-lint repair is
already in `scout-gardener.ts`. `gardener.ts` is the runtime symptom writer and a possible
landing/refusal-memory stop, but no readable live evidence identifies it as the current blocker.

If authorized evidence locates the blocking operation in `gardenPassBody` or
`gardenDraft`/`gardenOffered`, the amendment to file for operator ratification is:
**“scout rewrite landing/refusal-memory scope amendment: add src/lib/gardener.ts and the
behavioral regression's computed test path to the applicable open repair task.”** It must name
the observed stopping symbol, run/refusal evidence, preservation claim and falsifier before
ratification under P63 and rule 15. Since W1-T9267 is already merged, first identify an open
repair task; do not silently amend an absent/closed record or revive it. This audit applies
no amendment, files no task and changes no scope.

## W1-T13208 DISPOSITION

Criterion 3 requires eligible test-only drafts to be rewritten through the path shown to fail.
The regression now demonstrates the historical `design-invariant-proof` repair and both
located-writer and investigation rewrites. It does not measure whether current fleet drafts
are reaching that path; the ledger-dependent part of this audit remains UNREAD.

Criterion 6 forbids a fix demand from one test file and preserves operator-ruled/open-run
drafts. Its test passed unchanged. Given W1-T9267's symptom and no supplied writer files,
today's actual scout lookup returns precisely the investigation claim, not a fix demand.
Historically W1-T13208 named W1-T9267 as that problematic test-only case; today there is no
W1-T9267 record on main to classify as a queued violation, and its merged implementation
changed source. A newly observed no-literal-writer symptom must therefore follow the
investigation path, whose builder names the dynamic writer before a fix task is scoped.
The writer's location alone does not authorize either a fix demand or automatic widening.

## Publication validation

All six task proof markers resolve with the executor's `grep -arn -- '<marker>' <audit>`
invocation. The docs index was regenerated and `npm run --silent docs-index:check` returned OK.
The installed `comment-load-signal` and `source-size-ratchet` commands both exited 0. They
are nonblocking signals at this HEAD; no baseline was changed. The source-size command could
not refresh FETCH_HEAD on the read-only shared Git metadata and used cached origin/main at
the audited SHA, independently confirmed by the GitHub branch API above. These commands
measure the committed range; the publication delta is documentation, not changed source.

The repository's `censusMembershipCommand` was called with the two publication paths
explicitly, since the harness has not committed them yet. It named the joined census
`test/the-knowledge-gardener-pins-its-own-retirement-golden.test.ts` and text readers
`test/docs-index.test.ts` and
`test/worker/a-harness-commit-that-changes-a-doc-carries-a-fresh-docs-index.test.ts`.
Those three verified paths were run in one subsequent TAP invocation: tests 40, pass 40,
fail 0, skipped 0, exit 0. The census also reported unmodelled candidates; this is not a
claim of complete census coverage or a full preflight. No disposable audit fixtures or
scratch files were created; test-owned fixtures were cleaned by their test contexts.

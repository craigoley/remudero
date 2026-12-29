# Why the adoption scan reports `listShardFiles` as caller-less

The scanner erases a reachable call when it reads regex quotes as string delimiters.

The cross-file call shipped in
`e7b91f2357` (#23724) and is present at the inspected HEAD
(`490f51ddd3`) and local `origin/main` (`441a15996c`, two commits ahead).
The revision that produced the persisted report is unknown.

## How the scanner loses the caller

`scanUnadoptedSymbols` in `src/lib/measurement-cadence.ts` uses
`reachableAdoptionSources` to follow resolved named imports starting at
`src/run-task.ts`. The import of `planTasksNaming` at line 1534 reaches
`src/lib/plan-text-scan.ts`. The default plan reads in
`overlapWarningLinesFor` (line 15838) and `declaredFilesForFiledIds`
(line 15897) call `planTasksNaming` with a plan path and the candidate paths
or filed IDs. That helper computes the shard directory from the plan path
and calls `...listShardFiles(shardDir)` at `src/lib/plan-text-scan.ts:26`.
Its named import resolves to the export in `src/lib/plan.ts:1182`.

For a function export, the scan requires a call to the imported name in a
reachable module's executable text. The matcher accepts the spread at this
call site. The failure happens earlier, when `stripAdoptionText(text, true)`
builds that executable text. The stripper treats the double quote in
`RECORD_ID`'s `["']` regex character class at line 10 as a string
delimiter. The second class closes that mistaken string, and its single
quote opens another. The resulting quote state leaves the real call line
entirely blank in the scanner's input.

On the HEAD corpus, the scanner emitted `symbol-no-caller` with reach
`own-file`. An in-memory control replaced both `["']` classes in
`RECORD_ID` with equivalent `[\x22\x27]` classes. The import still
resolved, the call survived the executable-text pass, and the finding
disappeared. A probe limited to this symbol reproduced both outcomes on
the local `origin/main` corpus.

RECOMMENDATION: fix-scan — Make executable-text extraction recognize regex literals because quotes in a regex character class currently erase a reachable call.

# W1-T15132 refused promise source label (recon, W1-T18689)

## Refused label from the run's ledger rows

refused label: UNKNOWN.

Rows read: the 133 rows naming run `W1-T15132-1798105514348` in `.rmd-evidence/W1-T18689.ledger.ndjson`. The steps that mention the refusal are
`report.followups` (09:51:54Z) and `fallback_push.cause` (10:14:37Z). Both quote the worker's prose reason
`promise source unavailable: Error: promise task source path is unavailable: <path>`. The text after `unavailable:` is the literal placeholder `<path>`.
No row carries a real path value, so the label cannot be read from the rows. No row of that run carries a `promise source unavailable` reason from the
live observer either (the run opened PR #23698, which added the path to the message, after the refusal had already been seen).

What the label is: `args.task.sourcePath` (`src/lib/review.ts:6630`). It is refused when it is set and does not match
`(^|[:/])plan/tasks(.yaml|.d/<file>.yaml)$` (`src/lib/review.ts:6617`). The refusal returns
`{ state: "unknown", reason: "promise source unavailable: Error: ..." }` (catch at `src/lib/review.ts:6665`).
An ops catalog blob label (`tasks.yaml`, `tasks.d/<file>`) has no `plan/` prefix, so it is refused by that match.

## Callers of observePromisedFollowUps

Only one caller exists in `src/` (also searched `scripts/` and `packages/`: none).

- caller of observePromisedFollowUps: `preparePromisedReviewDecision` (`src/lib/review.ts:6787`). It passes `task = { ...args.task }`, so `sourcePath` goes through unchanged.
  An unstripped ops label reaches it whenever its own caller passes one.
  - `preparePromisedReviewDecision` is called only from `runReview` in `src/cli/commands/review.ts:2491`, with the `task` argument of `runReview` (typed with `sourcePath?: string`, line 2100).
  - `runReview` callers that hand it a task:
    - `src/cli/commands/fix.ts:8508` (in-round review): reaches it STRIPPED. `withoutOpsCatalogSource` (W1-T13958, `fix.ts:2668`) runs at `fix.ts:8507` first and drops an ops label.
    - `src/cli/commands/fix.ts:4656` (pre-dispatch review) passes `opts.task` as is: NOT stripped here, so an ops label can reach the observer if `opts.task.sourcePath` holds one.
    - `src/cli/commands/fix.ts:5702` (body-coverage repair review) passes `repairTask` (`opts.task` with replaced acceptance): NOT stripped here, same.
    - `src/cli/commands/run-task-verb.ts` (`runReview` host seam, lines 241, 4543, 5042, 7956): the task comes from `findTaskInCatalogs` at line 4677, which can return an ops task whose `sourcePath` is the ops blob label; no `withoutOpsCatalogSource` call was found on that path. Not traced to the call site; treat as reachable.
    - `src/lib/sweep.ts` reaches review through `reviewCommand`, which builds its own task from the catalog lookup (`review.ts:4910`); not traced for a `sourcePath` value.

Verified by reading only; no tests were run. Anything marked "not traced" is not established.

# Promise-source reader: which callers can hand it an ops-catalog label

Read-only recon (W1-T19272). Line numbers are at the HEAD this note was cut from and drift.

## The reader and its refusal

`observePromisedFollowUps` (`src/lib/review.ts:6363`) is called only from `preparePromisedReviewDecision`
(`src/lib/review.ts:6596`).

- `taskPath` (`review.ts:6381`) accepts only a `sourcePath` that ends in `plan/tasks.yaml` or `plan/tasks.d/<file>.yaml`.
  An ops blob label (`tasks.yaml`, `tasks.d/<file>`) has no `plan/` prefix, so it does not match.
- `refused` (`review.ts:6398`) is set whenever `sourcePath` is defined and `taskPath` is not:
  `promise task source path is unavailable: <path>`. It is thrown at `review.ts:6416`.
  The pinned-plan recovery (`recover`, `review.ts:6384`) is never taken for `catalog: "ops"`.
- The unknown-reason catch (`review.ts:6472`) returns `state: "unknown"` with
  `promise source unavailable: at <step> reading <path>: <error>`.
- The consumer (`review.ts:7398-7412`) turns that into the verdict `promised follow-ups reported for harvest`,
  `met: false`, `proof_exec: "cannot_evaluate"`, `loadError` set.

So an ops label that reaches the reader unstripped makes that verdict cannot-evaluate.
An undefined `sourcePath` is not refused, and neither is `catalog: "ops"` alone.

## The guard

`withoutOpsCatalogSource` (`src/cli/commands/fix.ts:2745`) drops an ops blob label (`isOpsCatalogTask`, `fix.ts:2736`)
and keeps `catalog: "ops"`. A core `plan/...` path is kept.

It is applied at the three fix-lane review sites:

1. `fix.ts:4973`: pre-dispatch review (`task: withoutOpsCatalogSource(opts.task)`).
2. `fix.ts:6020`: body-coverage review (`task: withoutOpsCatalogSource(repairTask)`).
3. `fix.ts:8888`: in-round review (`reviewTask = withoutOpsCatalogSource(reviewTask)`).

## The remaining callers

### Sweep review job: guarded, because no label reaches it
- `src/lib/sweep.ts:37168` runs the job; `deps.postReview` (`sweep.ts:4596`) launches the review through
  `installedWorkHost?.spawnReview` (around `sweep.ts:4657`) keyed by `reviewKey`.
- The review is the `rmd review` command, which rebuilds the task from the catalog (next section) and never carries a `sourcePath`.
- The task built in `sweep.ts` (`fixRungTaskFor`, `sweep.ts:939-947`; `fixRungTaskAtHead`, `sweep.ts:1018-1040`) feeds the
  fix rung. `sweep.ts:6632` passes `runReview` into the fix deps, so those reviews go through the three `fix.ts` sites above.
- Verdict: guarded. The reader sees no ops label and the verdict is not cannot-evaluate for this reason.

### `rmd review` command task: guarded, because the task carries no `sourcePath`
- `runReview` is at `src/cli/commands/review.ts:2179`. Its `task` type allows `sourcePath` (`review.ts:2199`).
- The command builds that task at `review.ts:5442-5456` from `found.task` (`review.ts:5014-5027`) as
  `{ id, catalog, repo, acceptance, files, risk, budget_usd, declaredContract, ...taskNarrative }`. There is no `sourcePath` field.
- `review.ts:2606` passes it to `preparePromisedReviewDecision`. With `sourcePath` undefined, an ops task is not refused.
- Verdict: guarded by construction. No ops label reaches the reader and the verdict is not cannot-evaluate for this reason.

### run-task-verb host seam: UNGUARDED for the ordinary review
- `src/cli/commands/run-task-verb.ts:4638` takes `task` straight from `findTaskInCatalogs` (`lookup.task`).
  An ops task keeps its blob label there: `isOpsCatalogSourceLabel(task.sourcePath)` is tested at `run-task-verb.ts:2675` and `4633`.
- `run-task-verb.ts:7767` calls `runReviewFn({ ..., task: opts.sealedSubjectRecord === undefined ? task : { ...task, sealedRecord } })`.
  No `withoutOpsCatalogSource` is applied. The host's `runReview` type (`run-task-verb.ts:250-257`) names `sourcePath`.
- `review.ts` `runReview` hands `task` whole to `preparePromisedReviewDecision` (`review.ts:2606`), so the label reaches
  `observePromisedFollowUps`. It is refused (`review.ts:6398`) and the verdict is cannot-evaluate with `loadError`.
- `run-task-verb.ts:4157` forwards `host.runReview` into the fix deps. Fix-lane reviews that go through it are stripped by the
  `fix.ts` sites above. Only the direct call at `run-task-verb.ts:7767` is unguarded.
- Not run: this note is read-only recon and traced the data path by reading. No test drives an ops-labelled task through
  `run-task-verb.ts:7767`.

## Summary

| Caller | File:line | Ops label reaches the reader | Cannot-evaluate |
| --- | --- | --- | --- |
| fix-lane pre-dispatch / body-coverage / in-round | `fix.ts:4973`, `6020`, `8888` | no, stripped | no |
| sweep review job | `sweep.ts:4596`, `37168` | no, spawns `rmd review` | no |
| `rmd review` command task | `review.ts:5442-5456` | no, no `sourcePath` | no |
| run-task-verb host seam | `run-task-verb.ts:7767` | yes, unstripped | yes |

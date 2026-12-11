# The PR 21137 promise source: which input left it unavailable, and where the W1-T15163 record lives

Read-only finding for W1-T15687. Nothing in `src/` changed. Measured on 2026-12-11 against core
`origin/main` at `888a59add0` and the host ledger (`state/ledger.*.ndjson.gz`, 390 archives plus
`ledger.ndjson`; the PR 21137 rows sit in `ledger.2026-11-27T23-59-58-912Z.ndjson.gz`).

## The row, and a correction to the head

The task asks for the PR 21137 review row "at head f78ec281". No review row exists at that head.
`f78ec281c2f9b15a02bb2009e0364a33f8393c20` is the commit the fix round's worker made at
2026-11-27T20:40:32Z (`implement.harness_commit`, then `report.followups` and `fix.self_check`
`uncleared`). Its `report.followups` entry is the source of this task: "Locate the unavailable
promise source so criterion 4's promised follow-ups can be checked against it". The head moved on to
`f54f53ee` before any review ran at `f78ec281`.

The row that carries the unknown promise source is the review of the head BEFORE that commit:

- step `review.posted`, ts `2026-11-27T20:25:36.291Z`, run
  `work-fix-dispatch-W1-T15163-1795810838215-24bb`, lane `sweep-fix`, PR 21137,
  head `5b0ff4dded823547e8c0d05795793847b24d2bb7`, state `pending`, `cannotEvaluate: true`.
- `decision_verdict.promisedFollowUpObservation` is
  `{"state":"unknown","reason":"promise source unavailable: Error: promise task source path is unavailable"}`.
- The derived criterion "promised follow-ups reported for harvest" (the "criterion 4": the task
  record lists three acceptance criteria, this fourth one is added by the verdict builder) carries
  that same text as its `reason` with `met: false`.

The reason text, verbatim: `promise source unavailable: Error: promise task source path is unavailable`.

## The one exit of observePromisedFollowUps that produced it

`observePromisedFollowUps` (`src/lib/review.ts`, line 6473 at this head) returns `state: "unknown"`
from exactly these places. The reason text selects one:

| Reason text | Where | Fired here? |
| --- | --- | --- |
| `promise source requires the exact PR-head checkout` | `review.ts:6491`, no `headCheckoutDir` | no |
| `promise source unavailable: Error: promise task source path is unavailable` | `review.ts:6502`, thrown inside the `try` | YES |
| `promise source unavailable: Error: promise source is not the exact head/pinned origin/main` | `review.ts:6504` | no |
| `promise source unavailable: Error: promise ADR corpus exceeds ...` / `promise filing corpus exceeds ...` / `promise filing query escaped ...` | the corpus and filing bounds | no |
| `promise source unavailable: Error: promise source head changed during observation` | `review.ts:6531` | no |
| `promise source unavailable: Error: promise source read deadline expired` | `review.ts:6494`, the 45 second deadline | no |
| `promise source was not observed` | `review.ts:7464`, the verdict builder's fallback, when no observation reached it | no |

Exits that wrap in `promise source unavailable: ${String(error)}` all share the `catch` at
`review.ts:6537`; only the thrown message tells them apart, and this one is the throw at
`review.ts:6502`:

```
if (args.task.sourcePath !== undefined && taskPath === undefined) throw new Error("promise task source path is unavailable");
```

It fires when the task carries a `sourcePath` that does not match
`(?:^|[:/])(plan/tasks(?:\.yaml|\.d/[^/]+\.ya?ml))$` (`review.ts:6489`).

## The input

The input is the task's `sourcePath`: the ops-catalog blob label for the W1-T15163 shard, of the
shape `tasks.d/<file>.yaml`. `src/lib/ops-catalog-source.ts` (lines 620 to 627) labels every blob of
the private ops catalog `tasks.yaml` or `tasks.d/<name>`, and the plan loader copies that label into
`Task.sourcePath` (`src/lib/plan.ts:1005`). A label with no `plan/` prefix cannot match the regex,
so `taskPath` is `undefined` while `sourcePath` is defined, and the throw fires.

What the ledger proves and what it does not:

- Proved: the checkout existed. `review.reviewer.materialized` for head `5b0ff4dd` at 20:22:35Z
  records `node_modules: linked` and `origin_main: a85881ae06252a209095dd4048b1fd49970c513a`, so the
  `review.ts:6491` exit (no head checkout) did not fire, and the reason text differs from it. The
  W1-T233 unreported materialization reason is therefore NOT the source here.
- Proved: the call was the fix rung's pre-dispatch revalidation. The `fix.pre_dispatch_review` row
  at 20:25:39Z has no `site` field, which is the shape logged by `src/cli/commands/fix.ts` line 4133,
  after `deps.runReview({ ... task: opts.task ... })` at line 4125.
- Inferred, not recorded: the literal `sourcePath` value. The review record
  (`state/review-records/.../pr-21137/5b0ff4dd...json`) and the ledger row store no task source path.
  The inference rests on the task being an ops-catalog task (see below) and on that call site passing
  `opts.task` unchanged.

Why the existing guard did not cover it: W1-T13958 (#19907, merged 2026-11-20) added
`withoutOpsCatalogSource` (`fix.ts:2535`) and applied it at one site, the in-round review at
`fix.ts:7822`. The pre-dispatch review at `fix.ts:4125` still passes `opts.task` without it, on
origin/main as of `888a59add0`. `grep -n withoutOpsCatalogSource src/cli/commands/fix.ts` shows the
definition and the single use at 7822.

## Is the W1-T15163 plan record on origin/main

- Core `origin/main` (`craigoley/remudero`): NO. `git ls-tree -r origin/main --name-only` has no
  `plan/tasks.d/W1-T15163-*` entry, and `git grep -l W1-T15163 origin/main` lists only
  `src/lib/fix-progress-judge.ts`, `src/lib/sweep.ts`, `test/classify.test.ts` and
  `test/review/a-fix-progress-judge-whose-worker-fails-asks-another-provider.test.ts`. The merged
  code is there: commit `06f2e72d4b` (#21137), an ancestor of `origin/main`.
- Ops catalog `origin/main` (`craigoley/remudero-ops`): YES. It is filed in the shard
  `plan/tasks.d/W1-T15163-a-fix-progress-judge-whose-worker-fails-asks-another-provider.yaml`, added by
  commit `a5a654db0` ("plan: file w1-t15162, w1-t15163 and w1-t15164", ops PR #1193, 2026-11-27).
  That is why the core tree has no record and why the task's `sourcePath` is an ops blob label.

## Does its design field carry criterion 4's promises

NO. `promisedFollowUps` reads a task's `design` field only (`src/lib/promised-follow-ups.ts`, lines
83 to 85: `typeof record.design !== "string"` is skipped, otherwise `promisedList(record.design)`).
The W1-T15163 record has three acceptance entries and a `design` block; a case-insensitive search of
the whole record for `promis`, `harvest` and `follow` matches nothing. So even a readable source would
have yielded zero promised follow-ups for it. "Criterion 4" is the verdict builder's derived claim
(`review.ts:7466` and `7472`), not a record criterion, and it went unmet only because the observation
was unknown, not because a promise was missing.

## Not changed here

- `fix.ts:4125` and `fix.ts:5239` pass the unfiltered task to `runReview`. Applying
  `withoutOpsCatalogSource` there would close the same class at the two sites the W1-T13958 fix did
  not reach. That is a source change, outside this finding's one write.

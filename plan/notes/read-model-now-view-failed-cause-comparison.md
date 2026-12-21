# Historical now-view failure cause comparison

Cause comparison conclusion: Whether the two causes explain the original 25 October failures is unknown. The filing preserves their count, but the available ledger evidence starts in November. Among the 33,448 November failures, 3,254 match the reproduced strict foreign-dependency error, 0 match the malformed question-store error, 0 match both, and 30,194 are unmatched.

## The original 25 rows

The [original scout filing](https://github.com/craigoley/remudero/blob/c8c24a64ef0e4d11da7bdccceb60efebe9c84761/plan/tasks.d/W1-T9519-scout-read-model-now-view-failed.yaml#L19-L22)
records 10 failures in the older half of its trailing seven days and 15 in the
newer half. The [filing PR](https://github.com/craigoley/remudero/pull/11778)
opened on October 14, 2026. The [scout implementation at filing](https://github.com/craigoley/remudero/blob/c8c24a64ef0e4d11da7bdccceb60efebe9c84761/src/lib/scout-gardener.ts#L120-L141)
selects a closed interval from seven days before the scan through the scan time,
with the midpoint assigned to the newer half. The filing commit was created on
October 14 at `19:44:23Z`, after the scan. The commit timestamp bounds the scan
from above. The filing contains neither the scan timestamp nor the row payloads.

| October window | Rows recorded by the filing | Row payloads available | Cause disposition |
| --- | ---: | ---: | --- |
| Older half | 10 | 0 | Unknown for all 10 |
| Newer half | 15 | 0 | Unknown for all 15 |
| Total | 25 | 0 | Both cause counts, overlap, and unmatched count unknown |

Completion requires the original scout scan timestamp and a host export of
`read_model.now_view_failed` across that interval. Preserve each event's `ts`,
`run_id`, `instance` and verbatim `error`, plus the file counts and unread-source
summary for the live, plain and gzip ledgers. Reconcile the export to 10 older
and 15 newer rows before applying the two error comparisons below.

## November evidence and row accounting

The supplied host extract selects `read_model.now_view_failed` from
`2026-11-21T02:37:50.617Z` inclusive to `2026-12-21T02:37:50.617Z` exclusive.
Its summary reports one live source, zero plain rotations, 298 gzip rotations,
and zero unread archives. Parsing the extract yielded 30,194 selected rows and
30,194 distinct timestamps, agreeing with the summary's total and newest
timestamp. Every row has the same instance, run and exact error, and none
carries a `class` field.

The [earlier forensic inventory](../../docs/forensics/now-view-failed-episodes.md#complete-failure-row-inventory)
covers `2026-11-16T09:27:44.063Z` through `2026-12-16T09:27:44.063Z`, exclusive
of the end, and lists each failure with its timestamp and verbatim error key.
Its 30,194 `oleyarcade` timestamps match the extract one for one. Its additional 3,254
`ops` timestamps all precede the extract's start. The combined count includes
each row once. Counts below describe the observed November rows and count
repeated emissions as rows.

| Error key | Instance | Serve run | First and last row (UTC) | Rows | Disposition for every row |
| --- | --- | --- | --- | ---: | --- |
| E1 | `ops` | `SERVE-1795087886371` | `2026-11-19T12:08:36.043Z` to `2026-11-19T12:56:40.805Z` | 3,254 | Strict foreign-dependency plan parse |
| E2 | `oleyarcade` | `SERVE-1795478555130` | `2026-11-24T00:03:03.474Z` to `2026-11-24T02:04:51.468Z` | 30,194 | Unmatched by either cause |

#### E1

```text
task W1-T13722: depends_on unknown task 'W1-T10840'
```

#### E2

```text
cannot read plan file (/home/node/rmd-instances/oleyarcade/repos/oley-arcade/plan/tasks.yaml): Error: ENOENT: no such file or directory, stat '/home/node/rmd-instances/oleyarcade/repos/oley-arcade/plan/tasks.yaml'
```

## Comparison with the repairs

- **Strict foreign-dependency parse.** [PR #19696](https://github.com/craigoley/remudero/pull/19696)
  routes secondary now views through [`nowInstancePlan`](../../src/lib/now-view.ts#L860)
  and legacy status through [`instancePlanLoader`](../../src/lib/instance-gateway.ts#L144).
  Both allow a task belonging to another repository to retain dependencies absent
  from the instance plan. Own-repository tasks still resolve strictly.
  [W1-T13826 criteria 1–3](../../test/serve-reads-an-instance-plan-whose-other-repository-tasks-name-unseen-dependencies.test.ts#L24)
  recreate the `ops` case with the E1 task and dependency IDs, show the strict
  rejection, and verify both readers retain the foreign dependency while still
  rejecting an unresolved own-repository dependency. For other task or
  dependency IDs, verify the task's repository and the dependency's absence
  in that instance plan before assigning the error to this cause. The [scout repair branch](https://github.com/craigoley/remudero/blob/4d002893ea5f424598942dd77185466d1c49a7ca/src/lib/now-view.ts#L1178-L1185)
  also tried the target-aware reader after a strict shared-plan parse threw.
- **Malformed question store.** The [reader](../../src/lib/now-decisions.ts#L190)
  parses `plan/questions.ndjson` one line at a time. It accepts a syntactically
  valid JSON `null` and passes it on to [question projection](../../src/lib/now-decisions.ts#L99),
  which throws `Cannot read properties of null (reading 'question')`.
  The [question-store fix on the scout branch](https://github.com/craigoley/remudero/commit/3265c2949261422131b419ee59fea2306d75dfdc)
  validates the parsed records before projection and counts rejected entries.
  Its [regression fixture](https://github.com/craigoley/remudero/blob/4d002893ea5f424598942dd77185466d1c49a7ca/test/scout-read-model-now-view-failed.test.ts#L13-L72)
  supplies `null` and other invalid entries alongside valid questions. It
  asserts that the view keeps the open question, marks the source partial,
  and emits no failure. [PR #21139 closed without merging](https://github.com/craigoley/remudero/pull/21139#issuecomment-7240382557).
  On main, [PR #19873](https://github.com/craigoley/remudero/pull/19873) covers
  syntactically invalid JSON. Its [reader test](../../test/now-decisions.test.ts#L105)
  and [Inbox test](../../test/plan/an-answer-posted-through-the-console-releases-the-held-task.test.ts#L685)
  cover skipping a torn line and reporting a partial source with a lower-bound
  count. Both observed November errors arise in plan reading or validation.
- **Unmatched plan access error.** [`readMergedPlan`](../../src/lib/plan.ts#L1425)
  wraps a monolith read failure in the E2 message before YAML parsing or
  dependency validation. The error establishes that the plan path could not be
  found at that read. The records lack evidence about the underlying checkout
  or mount. [PR #20600](https://github.com/craigoley/remudero/pull/20600) adds
  failure classification, retry backoff, duplicate suppression and recovery
  logging. Its [regression coverage](../../test/serve-backs-off-an-instance-it-cannot-read.test.ts#L103)
  exercises unreadable-plan classification and retry behavior. The earlier
  inventory places both groups before that merge. The supplied extract selects
  only failures, so it cannot verify deployment or recovery.

# Historical now-view failure cause comparison

Cause comparison conclusion: The two repairs explain only part of the observed history. Of 33,448 distinct failure rows across the available evidence, 3,254 match the strict foreign-dependency parse failure and 30,194 are unmatched by either cause. The malformed question-store match count is zero and the overlap is zero. The specific 25-row population remains unidentified, so its counts and conclusion are unknown.

## Evidence and row accounting

The supplied host extract selects `read_model.now_view_failed` from
`2026-11-21T02:37:50.617Z` inclusive to `2026-12-21T02:37:50.617Z` exclusive.
Its summary reports one live source, zero plain rotations, 298 gzip rotations,
and zero unread archives. Parsing the extract yielded 30,194 selected rows and
30,194 distinct timestamps, agreeing with the summary's total and newest
timestamp. Every row has the same instance, run and exact error, and none
carries a `class` field.

The [earlier forensic inventory](../../docs/forensics/now-view-failed-episodes.md#complete-failure-row-inventory)
lists each row by timestamp with a key for its verbatim error. Its 30,194
`oleyarcade` timestamps match the extract one for one. Its additional 3,254
`ops` timestamps all precede the extract's start. The combined count includes
each row once. Neither source identifies a set of 25. Counts below describe
the observed rows and count repeated emissions as rows.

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
  rejecting an unresolved own-repository dependency.
- **Malformed question store.** [PR #8273](https://github.com/craigoley/remudero/pull/8273)
  introduced the tolerant [`plan/questions.ndjson` reader](../../src/lib/now-decisions.ts#L186).
  [PR #19873](https://github.com/craigoley/remudero/pull/19873) adds a skipped-line
  count and uses it to mark the now view's `task-questions` source partial.
  The [reader regression](../../test/now-decisions.test.ts#L105) verifies a torn
  line leaves the valid question readable. [W1-T13940 criterion 3](../../test/plan/an-answer-posted-through-the-console-releases-the-held-task.test.ts#L685)
  verifies a torn line leaves the view available with a partial source and a
  lower-bound Inbox count. The source reports `the question store has 1 malformed line(s)`
  for one skipped line. This is source status, and the observed errors record
  a dependency-validation failure or an unsuccessful `stat` of `plan/tasks.yaml`.
- **Unmatched plan access error.** [`readMergedPlan`](../../src/lib/plan.ts#L1413)
  wraps a monolith read failure in the E2 message before YAML parsing or
  dependency validation. The error establishes that the plan path could not be
  found at that read. The records lack evidence about the underlying checkout
  or mount. [PR #20600](https://github.com/craigoley/remudero/pull/20600) adds
  failure classification, retry backoff, duplicate suppression and recovery
  logging. Its [regression coverage](../../test/serve-backs-off-an-instance-it-cannot-read.test.ts#L95)
  exercises unreadable-plan classification and retry behavior. The earlier
  inventory places both groups before that merge. The supplied extract selects
  only failures, so it cannot verify deployment or recovery.

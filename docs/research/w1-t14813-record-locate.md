# W1-T14813 refusal-cluster acceptance record

The `craigoley/remudero-ops` catalog holds the authoritative W1-T14813 record and all six acceptance criteria.

The shard at catalog main commit `513852e280d1f9a4fc89a81e65f44714d83744e7` declares `- id: W1-T14813`. Its contents hash to Git blob `226fd4532dc67c9f3f8a7c0b6d41f6bece702bc7`, matching the commit's tree entry. [`plan/tasks.d/W1-T14813-a-refusal-reason-shared-across-tasks-escalates-once-as-a-harness-gap.yaml`](https://github.com/craigoley/remudero-ops/blob/513852e280d1f9a4fc89a81e65f44714d83744e7/plan/tasks.d/W1-T14813-a-refusal-reason-shared-across-tasks-escalates-once-as-a-harness-gap.yaml)

The W1-T14813 task record is absent from plan/ in the core checkout at `d7fdf5fd383caec574d9f2eebeb010817450f5fb`. The ID has no task declaration in `plan/tasks.yaml` or the shards under `plan/tasks.d/`. The occurrence under `plan/` is a reference in the criterion record census. [Core criterion record census](../../plan/notes/criterion-record-census.md)

## Acceptance criteria

The six claim and proof pairs below are verbatim and in catalog order.

```yaml
  acceptance:
    - claim: "Given verdict rows from at least three distinct tasks whose report excerpts the injected judge places in one cause it labels harness, the pass returns one cluster naming those task ids and the cause, and the cadence opens exactly one escalation for it through its existing escalate path; on origin/main no such pass exists"
      proof: "grep: W1-T14813 criterion 1 in test/fix-lane/a-refusal-reason-shared-across-tasks-escalates-once-as-a-harness-gap.test.ts"
    - claim: "A cause the judge labels task-specific, a cause spanning fewer distinct tasks than the derived bound, repeated rows of one task, and a cause already escalated in an open issue open no escalation; the bound starts at three distinct tasks and is derived from the window's own spread (never below three), not a fixed count"
      proof: "grep: W1-T14813 criterion 2 in test/fix-lane/a-refusal-reason-shared-across-tasks-escalates-once-as-a-harness-gap.test.ts"
    - claim: "invariant:analysis-only — the pass changes no dispatch, hold, verdict, plan record or W1-T4838 per-task refusal amendment; with the judge unavailable it records the reason on its ledger row and escalates nothing"
      proof: "grep: W1-T14813 criterion 3 in test/fix-lane/a-refusal-reason-shared-across-tasks-escalates-once-as-a-harness-gap.test.ts"
    - claim: "measurement-cadence runs the pass through clusterRefusalReasons once per cadence run and records one ledger row with the cluster counts"
      proof: "grep: clusterRefusalReasons( in src/lib/measurement-cadence.ts"
    - claim: "A hold older than its kind's derived bound is escalated once per kind: for refusal-amendment pointers (aged from the pointer's own stamp, both catalogs), independent blocks (dispatch.blocked_independent to dispatch.independent_block_released) and circuit breakers (dispatch.circuit_broken to dispatch.breaker_released or a streak reset), the bound is the p95 plus IQR of that kind's resolved durations, and a kind with fewer than three resolved holds uses the pooled resolved durations of every kind; the escalation names each overdue hold and its age; on origin/main no hold age is ever measured"
      proof: "grep: W1-T14813 criterion 5 in test/fix-lane/a-refusal-reason-shared-across-tasks-escalates-once-as-a-harness-gap.test.ts"
    - claim: "invariant:hold-age-is-analysis-only — measuring and escalating hold age releases, edits or re-dispatches nothing, a hold already escalated for the same ids is not escalated again, and no fixed day count appears anywhere in the bound"
      proof: "grep: W1-T14813 criterion 6 in test/fix-lane/a-refusal-reason-shared-across-tasks-escalates-once-as-a-harness-gap.test.ts"
```

## Test and implementation references

The refusal-cluster test file has titled proofs for criteria 1, 2, 3, 5, and 6. W1-T14813 criterion 4 has no titled proof in that file. Its catalog proof searches for the cadence call in `src/lib/measurement-cadence.ts`. [Refusal-cluster tests](../../test/fix-lane/a-refusal-reason-shared-across-tasks-escalates-once-as-a-harness-gap.test.ts) · [Measurement cadence](../../src/lib/measurement-cadence.ts)

`src/lib/refusal-clusters.ts` implements the harness-gap escalation convention. It opens an escalation for a judge-labeled harness cause that meets the distinct-task bound and has no matching open issue, and includes the task IDs and quoted report excerpts. MASTER-PLAN §5D covers dependency PRs, scanner alerts, and issues on managed repositories. It does not carry the refusal-cluster escalation convention. [Refusal-cluster implementation](../../src/lib/refusal-clusters.ts) · [MASTER-PLAN §5D](../../MASTER-PLAN.md#5d-fleet-operations--the-ongoing-response-loop)

# Triage relint-unavailable census

The seven-day replay contains **16 triage rows and one plan row**, all caused by deterministic plan validation errors. Moving the seven-day window from the scout run to the machine-filing judge drops one triage row at the older edge and adds two at the newer edge, taking the count from 15 to 16.

## RELINT-UNAVAILABLE-CENSUS

The census covers `2026-11-10T08:20:31.670Z` through `2026-11-17T08:20:31.670Z`, inclusive, for both steps. The end is the recorded ruling timestamp. The archived ruling row independently reports 16 triage occurrences and the same latest triage timestamp as the replay. [Recorded ruling](../../plan/tasks.d/W1-T13116-scout-triage-relint-plan-lint-unavailable.yaml)

The source is the December 15 daemon backup, `state-backup.2026-12-15T04-18-28-016Z`. The scan opened 44 gzip rotations dated November 9–18 UTC, 0 plain rotations and one live-file copy. The padded range covers both reads. Exact-step filtering and deduplication of identical decoded rows yield the counts below. As a coverage control, `run.start` rows in that scan span `2026-11-09T01:14:47.391Z` to `2026-11-18T23:58:06.375Z`. The triage step has 15 distinct reasons. Each reason below is copied verbatim after the count and class.

The repository's ledger-union reader independently reproduced the totals and the three edge rows from the December 14 backup with a lower read bound of `2026-11-09T00:00:00.000Z`. It opened 318 gzip rotations and the live-file copy, with zero plain rotations present, zero torn rows and no unread or excluded cold files.

### `triage.relint_plan_lint_unavailable`

```text
1  deterministic  task W1-T12127: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
1  deterministic  task W1-T12823: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
2  deterministic  task W1-T12829: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
1  deterministic  task W1-T12893: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
1  deterministic  task W1-T12894: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
1  deterministic  task W1-T12941: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
1  deterministic  /home/node/Remudero/worktrees/run-TRIAGE-automation-incident-template-signature-20261029-1794763947931/plan/tasks.d/W1-T12941-an-incident-signature-is-the-emitters-literal-template-never-scrubbed-text.yaml: task W1-T12941: acceptance[0]: 'claim' must be a non-empty string, got undefined
1  deterministic  plan is not valid YAML (/home/node/Remudero/worktrees/run-TRIAGE-automation-incident-template-signature-20261029-1794763947931/plan/tasks.d/W1-T12941-an-incident-signature-is-the-emitters-literal-template-never-scrubbed-text.yaml): YAMLParseError: Implicit keys need to be on a single line at line 44, column 7:
1  deterministic  task W1-T12947: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
1  deterministic  task W1-T13042: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
1  deterministic  task W1-T13049: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
1  deterministic  task W1-T13054: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
1  deterministic  /home/node/Remudero/worktrees/run-TRIAGE-automation-incident-template-signature-20261029-1794792664980/plan/tasks.d/W1-T13054-an-incident-signature-is-the-emitters-literal-template-never-scrubbed-text.yaml: task W1-T13054: acceptance[0]: 'claim' must be a non-empty string, got undefined
1  deterministic  task W1-T13146: invalid type 'feature' (must be recon|implement|diagnose|review|manual)
1  deterministic  task W1-T13152: invalid type 'feature' (must be recon|implement|diagnose|review|manual)
```

### `plan.relint_plan_lint_unavailable`

```text
1  deterministic  task W1-T12335: invalid status 'pending' (must be queued|recon|prompted|running|review|fixing|diagnosing|blocked|merged|done; status is decorative/initial-state only — real merge-state is derived from GitHub, never written back here)
```

## RECONCILIATION

**Cause: the seven-day window moved.** The scout ledger has a `scout.garden_sealed_landing` entry naming the filing's shard at `2026-11-16T03:55:49.370Z`, in run `GARDEN-scout-1794796341553` (archive `ledger.2026-11-16T17-33-10-303Z.ndjson.gz`). The epoch in that run ID corresponds to `2026-11-16T03:52:21.553Z`. Replaying the scout's seven-day counter at either end of that interval yields the same 15 rows and reproduces the filing's split of **2 older and 13 newer**. The exact inventory timestamp within the run is unrecorded. The judge's `machine_judge.mechanical_ruling` row at `2026-11-17T08:20:31.665Z` (archive `ledger.2026-11-17T19-58-23-462Z.ndjson.gz`) records **16** and last seen `2026-11-16T13:15:38.280Z`. The census uses the filing's recorded `judged_at`, five milliseconds after that row. Both recounts select only the exact triage step from the same deduplicated backup. [Scout filing and judge ruling](../../plan/tasks.d/W1-T13116-scout-triage-relint-plan-lint-unavailable.yaml), [scout counter](../../src/lib/scout-gardener.ts#L378), [judge counter](../../src/lib/mechanical-rulings.ts#L263)

| Window change | UTC timestamp | Run ID | Attempt | Reason identifies | Rotation |
| --- | --- | --- | ---: | --- | --- |
| Aged out | `2026-11-09T04:56:40.335Z` | `TRIAGE-evidence-coverage-escalation-summary-assignment-1794199828065` | 1 | `W1-T11832` | `ledger.2026-11-09T16-21-23-584Z.ndjson.gz` |
| Entered | `2026-11-16T10:17:13.188Z` | `TRIAGE-automation-operator-local-day-20261029-1794824124395` | 1 | `W1-T13146` | `ledger.2026-11-16T23-59-56-876Z.ndjson.gz` |
| Entered | `2026-11-16T13:15:38.280Z` | `TRIAGE-automation-skip-is-not-green-20261029-1794834813475` | 1 | `W1-T13152` | `ledger.2026-11-16T23-59-56-876Z.ndjson.gz` |

The other 14 triage rows are common to the two windows. The arithmetic is **15 − 1 + 2 = 16**. The plan lane's one row at `2026-11-11T20:46:55.866Z` belongs to both windows and sits outside both published triage counts.

## CLASSIFICATION

| Step | Deterministic | Infrastructure |
| --- | ---: | ---: |
| Triage | 16/16 (100%) | 0/16 (0%) |
| Plan | 1/1 (100%) | 0/1 (0%) |
| Combined | 17/17 (100%) | 0/17 (0%) |

Deterministic failures account for every row. Across both lanes, the child rejected 12 invalid statuses, two invalid task types, two missing acceptance claims and one malformed YAML shard. The relint callers pass their worktree paths to `lintPlanForReview`. After Git preparation, the child loads the proposed plan. On a load error it prints `### rmd lint-plan: <message>` and exits 2. The parent strips that prefix, returns `ran: false` and passes the message to the lane's ledger emitter. Checkout, merge-base, abort, spawn, signal, missing-exit-status and thrown-error reasons had zero occurrences in this window. [Triage emitter](../../src/run-task.ts#L35413), [plan emitter](../../src/run-task.ts#L36186), [lint helper and parser](../../src/run-task.ts#L19039), [child plan load](../../src/run-task.ts#L19181), [plan validation](../../src/lib/plan.ts#L795)

## RULING

Changing the emitted wording can improve future diagnostics. Preventing the observed failures requires correcting the generated plan shards before relint: use supported status and type values, provide non-empty acceptance claims and emit valid YAML. Spawn and Git repairs address infrastructure outcomes, which account for zero rows in this replay. W1-T11225 concerns the review lane's no-summary diagnostic. Every row here already carries the child's validation message, so a fix to the no-summary reason text would have reached zero of these rows. [Lint output parser](../../src/run-task.ts#L19099), [review diagnostics filing](https://github.com/craigoley/remudero/pull/16577)

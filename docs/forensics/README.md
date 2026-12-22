# Forensics

This directory holds the measured forensic detail compacted out of source-file comments. Every
page here is a verbatim archive of comment blocks removed from one source file, kept whole so no
incident, measurement or design argument is lost when the code's own comments are shortened. The
source file keeps a one-line `// Why:` pointer wherever that history mattered, and those pointers
cite the page here.

## Staged ledger reports

- [Daily stall ranking](daily-stall-ranking.md): recorded flow regressions ranked by count
  over the December 15–22, 2026 extraction window, with staged coverage and producer attribution.

## PR 20124 main repair

**Keep PR 20124 closed as redundant.** Main reverted `3a6fe5dd57cf` in `b17638178d`,
and the repair lane closed PR 20124 without merging on November 22, 2026.
[Revert #20136](https://github.com/craigoley/remudero/pull/20136) ·
[PR closure](https://github.com/craigoley/remudero/pull/20124#issuecomment-7074577318)

Compared with `origin/main` at `4a9f902e2cb2`, the only remaining candidate from the PR's
`3433470fc9` head is a typing fix in `test/a-paired-dispatch-trial-shares-one-grader.test.ts`.
The PR types the fixture as `WorkerResult` and casts its runtime receipt to
`WorkerResult["harnessContract"]`. That fix is absent from main. The revert removed
`harnessContract` from `WorkerResult`, so main's existing
`WorkerResult & { harnessContract: unknown }` fixture can carry the receipt and the PR's cast
would reference a missing property.

The revert also removed `buildWorkerHarnessContract`, so the PR's comment edit has no target.
Its other test edit moves the existing byte check into a separate test with a clearer message.
Main already enforces the same limits. The compression test's Babel count at the comparison
SHA is 104,854 comment bytes and 1,252 comment lines, below the strict bounds of 104,858 bytes
and 1,357 lines.

## sweep.escalation_triage.failed rows grouped by reason

Measured window: **2026-11-15T17:04:44.938Z inclusive to
2026-12-15T17:04:44.938Z exclusive**. The host-supplied ledger extract and coverage summary
for W1-T15122 contain **9 rows**, all with `task_id: DAEMON`. The extraction read 1 live
source, 0 plain archives and 362 gzip archives, with 0 unread archives reported. Its newest
matching row is **2026-12-08T07:20:10.700Z**. These are the supplied extraction's coverage
figures, not an independent read of the host ledger.

The requested **32-row trailing-window total is UNEXPLAINED**: the supplied window contains
9 rows, not 32. The groups below sum to **9 = 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1 + 1**.
The 23-row discrepancy has no supplied records to classify; it is not an additional group.
No counts from another window are substituted. The scout's current window is seven days
(`SCOUT_WINDOW_MS`, `src/lib/scout-gardener.ts:44`); `scoutSymptoms` at lines 377–405 counts
rows by step and truncates reason summaries to 200 characters. Such a summary cannot recover
the missing rows or their original reasons.

Each row below is a distinct recorded-reason group. None has a separate target field, so every
group retains **UNEXPLAINED target** status, including those whose reason contains a command
repository. A command repository identifies a failed read, not an issue number or task target.
The five pacing rows remain separate because their quota values differ; they are not folded
into a named target group. No row in this extract lacks a reason.

The following templates preserve the reason strings without repeating their common text.
Here `\n` denotes a recorded newline, including the final newline in network errors:

- `P(n)` = `GhPaceFloorStandDownError: gh call pacer stood down: core at n/15000, at or below the floor — refusing rather than spending what's left`
- `T` = `LoopBoundedChildTimeout: Command failed: gh api repos/craigoley/remudero/issues?labels=needs-human&state=open&per_page=100 --paginate\nstopped at its 60000ms loop-available budget`
- `N(detail)` = `Error: Command failed: gh api repos/craigoley/remudero-ops/issues?labels=needs-human&state=open&per_page=100 --paginate\ngh: in-process read failed to reach GitHub: detail\n`

| Recorded reason (template substitution) | Recorded target | Repository in reason | Count | Reason writer | Unit reproduction |
|---|---|---|---:|---|---|
| `P(1374)` | UNEXPLAINED: absent | Absent | 1 | reason writer: src/run-task.ts:32867 | reproducible: yes |
| `P(1481)` | UNEXPLAINED: absent | Absent | 1 | reason writer: src/run-task.ts:32867 | reproducible: yes |
| `P(1496)` | UNEXPLAINED: absent | Absent | 1 | reason writer: src/run-task.ts:32867 | reproducible: yes |
| `P(1501)` | UNEXPLAINED: absent | Absent | 1 | reason writer: src/run-task.ts:32867 | reproducible: yes |
| `P(1505)` | UNEXPLAINED: absent | Absent | 1 | reason writer: src/run-task.ts:32867 | reproducible: yes |
| `T` | UNEXPLAINED: absent | `craigoley/remudero`, issues read | 1 | reason writer: src/run-task.ts:32867 | reproducible: yes |
| `N(ECONNRESET Client network socket disconnected before secure TLS connection was established)` | UNEXPLAINED: absent | `craigoley/remudero-ops`, issues read | 1 | reason writer: src/run-task.ts:32867 | reproducible: yes |
| `N(UND_ERR_CONNECT_TIMEOUT Connect Timeout Error (attempted address: api.github.com:443, timeout: 10000ms))` | UNEXPLAINED: absent | `craigoley/remudero-ops`, issues read | 1 | reason writer: src/run-task.ts:32867 | reproducible: yes |
| `N(UND_ERR_SOCKET other side closed)` | UNEXPLAINED: absent | `craigoley/remudero-ops`, issues read | 1 | reason writer: src/run-task.ts:32867 | reproducible: yes |

The common writer is `sweepEscalationTriage`'s outer catch:
`log("sweep.escalation_triage.failed", { reason: String(err) })` at
`src/run-task.ts:32867` (checkout `b03bfbff9c38a5c973487e0b12c1c93c3639d47c`).
It copies an exception, rather than selecting one of these literal reasons, and adds no target.
Production reaches the issue read through `ghIssueGatewayAsync` (`src/lib/escalate.ts:2503`)
and `listRetirableEscalationIssuesAsync` (`src/lib/sweep.ts:39209`). The exception text comes
from `GhPaceFloorStandDownError` (`src/lib/github-transport.ts:750`),
`LoopBoundedChildTimeout` (`src/lib/loop-bounded-child.ts:27`), or the network-error wrapper
at `src/lib/github-http-read.ts:238`. The extract cannot establish which issue was being
triaged, or attribute the missing targets to a particular issue.

For **each** group, a unit test can reproduce exception propagation and the recorded reason
without a live GitHub read: supply `io.rows: []` and an `io.issues.listOpen` that rejects
with the corresponding exception, then assert the failed step, exact `String(err)` reason
and absent target. Use the real pacing and timeout constructors for their groups, including
each pacing quota value; use the recorded command-error message for each network group.
This tests the catch's observable output. It does not reproduce actual quota exhaustion,
a 60-second child expiry or a remote socket failure; those underlying incidents remain
unverified. A reproduction suite must cover all nine groups marked reproducible: yes.

## W1-T9267 follow-up: scout coverage before another build

Measured on main at `5135b794028a44cd654864abdb8be6c983cefe0a`, confirmed through the
GitHub branch API on December 15, 2026. The inspected index, five scout shards,
W1-T13208 shard and three writer/rewrite source files match that main tree's blob hashes.
All five acceptance markers for this section were absent from the index before this edit.
Neither W1-T15131 nor W1-T9267 occurs as an id in the 5,351 local task files;
W1-T13208 resolves as a positive control. The supplied W1-T15131 contract governs this section.

### Follow-up identity and ledger limits

Run **W1-T9267-1795522820076 cannot be recovered from the supplied ledger extract**.
Its 141 rows contain no matching run id, but selection covers only the five steps below,
not scout runs or `scout.garden_filing_failed`. This is not evidence that the run never
existed. The host ledger is outside this worker's read authority; no full-ledger absence
is claimed. [Merged PR #21260](https://github.com/craigoley/remudero/pull/21260), whose API
reports `merged: true` and the exact W1-T9267 trailer, independently identifies that task's
symptom as **scout.garden_filing_failed**. It merged November 29, 2026. Its head was
`run-W1-T9267-1795915127670`, so it does not recover the earlier follow-up run.
The existing [bounded diagnosis](../audits/scout-test-only-rewrite-gap.md) supplies further
historical context, not missing run rows.

The re-counted extract window is **2026-11-15T18:35:53.349Z inclusive to
2026-12-15T18:35:53.349Z exclusive**. Every parsed row falls inside it. The supplied coverage
summary reports 1 live file, 0 plain archives and 370 gzip archives read, with 0 unread
archives; newest selected row: **2026-12-15T16:45:24.551Z**. This is host-supplied coverage,
not a second read of the host ledger. The counts below sum to **141**, a positive control
for the selected-step corpus, not for the excluded follow-up run.

### Existing records and current-window rows

Statuses and retirements below are current shard fields. Merge evidence is separately
verified from PR APIs with exact task trailers and run branches; a blocked shard can still
have a merged implementation. All five titles name different ledger steps: **no two of
these records name the same step**, and none names `scout.garden_filing_failed`.

| Record | Shard status; API merge evidence | Ledger step | Literal writer at this HEAD | Retirement in shard | Window rows; newest row |
| --- | --- | --- | --- | --- | --- |
| W1-T13107 | merged; [#20631](https://github.com/craigoley/remudero/pull/20631), merged November 24 | `auto_triage.repair_snapshot_unavailable` | `src/cli/commands/daemon.ts:2513` | none | 76; December 15, 16:45:24.551Z |
| W1-T9271 | merged; [#18838](https://github.com/craigoley/remudero/pull/18838), merged November 16 | `gate.garden_filing_failed` | none; dynamic writer below | none | 21; December 13, 03:30:36.769Z |
| W1-T9269 | blocked; no merge inferred from status | `test.garden_filing_failed` | none; dynamic writer below | retired October 27 under rule 2, historical seven-day absence | 7; November 21, 01:18:50.891Z |
| W1-T12439 | blocked; [#20429](https://github.com/craigoley/remudero/pull/20429), merged November 23 | `redesign.garden_filing_failed` | none; dynamic writer below | retired November 23 under rule 1, already shipped or declined | 13; November 24, 08:26:49.881Z |
| W1-T12445 | merged; [#20443](https://github.com/craigoley/remudero/pull/20443), merged November 23 | `knowledge.garden_filing_failed` | none; dynamic writer below | none | 24; November 28, 02:17:25.325Z |

The old writer citations at daemon.ts:2478 and gardener.ts:1712 have drifted. The literal
auto-triage writer is now at **2513**. The four gardener steps have no complete literal
writer: `gardenPassBody` at **src/lib/gardener.ts:1796** constructs the step from
`spec.name` and the non-repeat `garden_filing_failed` suffix. Production garden specs
supply the names `gate`, `test`, `redesign`, `knowledge` and `scout`; the shared catch can
therefore write each runtime step, including the follow-up's scout symptom. Failure to
find a full literal does not mean no writer exists.

The 76 auto-triage rows split into 62 stale generations, 13 unpublished generations and
1 open-PR read error. The 65 gardener rows split into 62 unopened landing-PR reasons
(gate 19, test 7, redesign 13, knowledge 23), 2 gate admission refusals and 1 knowledge
fetch timeout. These reason groups do not establish one common cause. In particular,
W1-T9269's historical retirement absence is not a zero in this later window.

### What merged proves, and the re-derivation gap

A merged scout record's symptom acceptance is only a **test-title grep**. W1-T13107 also
has a symptom-still-recorded invariant, likewise proved by a test-title grep. Those checks
locate declarations; they do not execute tests or measure live recurrence. Thus **merged
means built, not that its rows stopped**. All four API-confirmed merged implementations
above have selected rows dated after their merges. That warrants preserving their distinct
dispositions, not inferring that the original cause or fix was identical in each case.

**W1-T13208's historical re-derivation gap is closed in main's implementation and regression
control; fleet-wide completion remains unverified.** `scoutDraftRewrite` at
`src/lib/scout-gardener.ts:259` now adds the design invariant before checking both filing
and lint refusal. `prepareBatch` at line 625 rechecks drafts, and `apply` at line 700
separates fresh filings from rewrites, deferring the latter rather than combining plan
destinations. Its six existing criterion tests passed unchanged here: **6 tests, 6 pass,
0 fail**. Criterion 3 first proves the old draft fails `design-invariant-proof`, then
rewrites both a located-writer draft and a no-writer investigation through `apply` and
checks lint acceptance. Criterion 6 preserves operator-ruled and open-run drafts.
These are behavioral fixture controls, not proof that every live draft was rewritten.
The supplied extract excludes scout refusal and landing history, so the fleet measurement
left open by the bounded diagnosis remains open; continued rows alone cannot reopen the
already-repaired code gap or authorize wider build scope.

### Commit identity and disposition

**2d704acba is the merge of W1-T13107.** The API for
[#20631](https://github.com/craigoley/remudero/pull/20631) reports `merged: true`,
`merge_commit_sha: 2d704acba8d71e0a45099009cfd8c705d53cb0f2`, head
`run-W1-T13107-1795498591404`, and exact trailer `Remudero-Task: W1-T13107`.
This verifies the link independently of whether tracked prose mentions the abbreviated SHA.

VERDICT: build nothing new; preserve the five distinct coverage records and their retirements. W1-T9267 already merged, its earlier run is unrecovered, and this window supplies no scout-specific cause that justifies another build or extending an open record.

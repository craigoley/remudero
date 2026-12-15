# Forensics

This directory holds the measured forensic detail compacted out of source-file comments. Every
page here is a verbatim archive of comment blocks removed from one source file, kept whole so no
incident, measurement or design argument is lost when the code's own comments are shortened. The
source file keeps a one-line `// Why:` pointer wherever that history mattered, and those pointers
cite the page here.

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

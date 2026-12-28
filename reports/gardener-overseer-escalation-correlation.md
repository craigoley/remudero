# Correlate gardener overseer escalations with their failure rows and preceding passes

Escalation rows read: **6** (five failure escalations and one silence escalation). The five failure episodes contain **20 distinct failed passes** in the extract.

## Evidence and matching

The supplied NDJSON contains 56,280 rows in the window from 2026-12-14 08:22:30.579 UTC (inclusive) to 2026-12-28 08:22:30.579 UTC (exclusive). The newest selected row is at 2026-12-28 08:22:25.808 UTC. The extraction summary records one live file, 295 gzip archives, and zero unread archives. `L` denotes a physical line of the extract. All dates and times below are UTC in December 2026.

Passes are ordered by timestamp because the extract interleaves records from different sources. Each producer/completion pair below joins the producer's `gardener_origin.passId` to the completion's `garden.pass.passId`. Each pair counts once. A preceding pass is the latest visible successful completion before the failure streak. An in-pass scorecard on a failed filing does not establish a success. The overseer's [name mapping and event grouping](../src/lib/gardener-overseer.ts#L156) map `selector-shadow` to `flake_incident` and keep `queue_judge` and `queue-judge` separate.

The overseer reads a rolling [14-day window](../src/lib/gardener-overseer.ts#L58), so the extract starts partway through each escalation's lookback. Its step filter also excludes `garden.due_failed`, `selector-shadow.report`, and the overseer's notice and heal rows. The available evidence supports the pass correlations below. The exact notice and heal sequence, the set of events seen by each historical overseer run, and inputs such as the silence decision's state-file timestamp are unavailable.

## Escalations

### #4189 · `flake_incident` · L566 · Dec 14 15:19:09.969

- Recorded as `failure`, with `last_error: garden.pass exited 1`.
- **preceding pass:** Unavailable. The extract contains neither a successful `selector-shadow` completion nor a `flake_incident` success row before this escalation, and the filter omits `selector-shadow.report`.
- Three `selector-shadow.gardener_failed` rows report `selector shadow: inconsistent impact evidence across shards`. Producer/completion lines were L78/L84, L302/L306, and L535/L538. The corresponding exit-1 completions occurred at 08:58:32.954, 10:25:23.783, and 14:40:38.404.

### #4550 · `queue_judge` · L4828 · Dec 16 13:55:11.910

- Recorded as `silence`, with `last_error: null`. No failed pass for `queue_judge` is identified in the extract before this escalation.
- **preceding pass:** The last visible activity under `queue_judge` was the Dec 14 18:25:24.179 `queue_judge.scorecard` at L694, about 43 hours 30 minutes earlier. It shares a pass ID with the successful `queue-judge` completion at L696 (18:25:25.853). There is no registry completion spelled `queue_judge` before the escalation.
- The later successful `queue-judge` completion at L3722 (Dec 16 10:06:56.191) has a different pass ID and is grouped under the hyphenated name. The exact cadence, state-file timestamp, and resulting silence interval used by the overseer are unavailable.

### #5319 · `backlog` · L20968 · Dec 20 12:52:33.974

- Recorded as `failure`, with `last_error: heap_exhausted: garden backlog exceeded its 2048 MB heap cap (SIGABRT)`.
- **preceding pass:** Dec 20 02:42:35.592, successful `garden.pass` at L20185 (exit 0), joined to `backlog.scorecard` at L20184.
- One `backlog.gardener_failed` row reported an incomplete ledger union and listed two unread archives. Its exit-1 completion at 04:39:16.757 is L20550, paired with producer L20549.
- Seven subsequent `garden.pass` rows carry the heap-cap error and retained Node.js out-of-memory diagnostics. In timestamp order they are L19217 (06:39:26.695), L19302 (07:12:44.397), L19335 (07:24:16.227), L19541 (08:11:37.644), L20642 (09:28:44.298), L20796 (10:53:16.703), and L20806 (11:07:06.025). These rows carry the failure directly. There is no linked gardener failure row for any of the seven.

### #5337 · `ci-friction` · L21817 · Dec 20 13:47:00.072

- Recorded as `failure`, with `last_error: garden.pass exited 1`.
- **preceding pass:** Dec 20 10:55:57.334, successful `garden.pass` at L20800 (exit 0).
- Three `ci-friction.garden_filing_failed` rows report `drafted record failed lint (block:sizing, warn:proof-dialect)`. Producer/completion lines were L20813/L20815, L20906/L20908, and L20977/L20980. The exit-1 completions occurred at 11:14:59.951, 12:00:52.786, and 12:56:31.193. The third pass also has a filing-escalation row at L20978 for #3844, linked to the same pass.

### #5466 · `ci-friction` · L23685 · Dec 21 04:25:39.697

- Recorded as `failure`, with `last_error: garden.pass exited 1`.
- **preceding pass:** Dec 21 00:11:03.623, successful `garden.pass` at L22962 (exit 0). This success separates the two visible `ci-friction` streaks.
- Three `ci-friction.garden_filing_failed` rows again report `drafted record failed lint (block:sizing, warn:proof-dialect)`. Producer/completion lines were L23168/L23170, L23411/L23413, and L23517/L23520. The exit-1 completions occurred at 01:46:16.969, 02:58:20.202, and 03:46:51.080. The third pass also has a filing-escalation row at L23518 for #3844, linked to the same pass.

### #7537 · `fix-lane` · L39749 · Dec 25 07:26:39.031

- Recorded as `failure`, with `last_error: garden.pass exited 1`.
- **preceding pass:** Dec 23 20:51:50.709, successful `garden.pass` at L32843 (exit 0), joined to `fix-lane.scorecard` at L32842.
- Three `fix-lane.gardener_failed` rows describe distinct GitHub read failures:

  | Producer / completion | Completion (UTC) | Failure evidence |
  | --- | --- | --- |
  | L36233 / L36234 | Dec 24 14:11:30.409 | The `gh api` check-runs request reported `net/http: TLS handshake timeout`. |
  | L37445 / L37446 | Dec 24 21:46:09.396 | The transport refused `gh api graphql` with `token_expired`. The error records that no request was sent. |
  | L39601 / L39602 | Dec 25 06:19:31.232 | The `gh api` check-runs process was stopped by `SIGTERM` at its 60,000 ms loop-available budget. |

## Failure and silence producers

Source references are from checkout `105380bc3d`. The rows identify the observed errors. Source identifies the matching production paths where the available evidence supports them.

| Observed reason | Producing step or function: production trace | Unknown |
| --- | --- | --- |
| `garden.pass exited 1` | The registry's [`startGardenOffLoop`](../src/lib/garden-registry.ts#L650) records the pass outcome. The overseer's [`judgeHealth`](../src/lib/gardener-overseer.ts#L486) can produce this fallback from the latest failure row, and [`runGardenerOverseer`](../src/lib/gardener-overseer.ts#L1049) stores its `last_error` on escalation. The four historical escalation rows carry this generic text, while their joined failures contain distinct reasons. | Why the historical overseer persisted the generic text despite the detailed stderr in the extract. The reviewed checkout can use a retained `GardenPassError` line when it has one. |
| Inconsistent selector impact evidence | [`selectorShadowReading`](../src/lib/selector-shadow-gardener.ts#L700) rejects shard records that disagree on impact size, fallback, or distance. The [live gardener](../src/lib/selector-shadow-gardener.ts#L1867) calls this reader. The matching `selector-shadow.gardener_failed` rows and child stderr carry the same error. | Which workflow run, shards, or fields disagreed. |
| `queue_judge` silence | [`judgeHealth`](../src/lib/gardener-overseer.ts#L503) checks elapsed time against observed cadence when silence checking is enabled, using the newer of the last grouped event and the state timestamp. [The queue judge](../src/lib/queue-judge-gardener.ts#L1320) emits `queue_judge.scorecard` on a pass that asked the judge. | The historical cadence and state timestamp, and why there were no later underscore-named events in the extract before escalation. |
| Incomplete backlog ledger union | [`readBacklogLedgerRecords`](../src/lib/backlog-gardener.ts#L183) rejects an incomplete union and reports unread sources. The [backlog inventory's ledger reader](../src/lib/backlog-gardener.ts#L492) calls it. The [registered garden wrapper](../src/run-task.ts#L27175) logs the exception as `backlog.gardener_failed`. | Why the historical pass could not read the two archives. The extraction summary measures a separate read. |
| Backlog 2,048 MB heap cap | Node.js emitted the out-of-memory diagnostics. [`childGardenPassSpawn`](../src/lib/garden-registry.ts#L1013) reports `heap_exhausted` when a signaled child has emitted heap-exhaustion output. [`startGardenOffLoop`](../src/lib/garden-registry.ts#L650) writes that error and signal to `garden.pass`. | Which backlog phase or allocation exhausted the heap. The earlier incomplete read does not identify that allocation. |
| CI-friction draft lint | The [`ciFrictionGardenSpec` draft path](../src/lib/ci-friction-gardener.ts#L3130) calls [`ciFrictionRecordVerdict`](../src/lib/ci-friction-gardener.ts#L2512), which parses the draft, runs the machine shard lint, and rejects any blocking finding. Here `sizing` blocked each draft and `proof-dialect` was a warning. The [filing failure handler](../src/lib/gardener.ts#L1833) records that reason in `ci-friction.garden_filing_failed`. | The exact draft content behind each refusal. |
| Fix-lane check-runs TLS timeout | The command in `fix-lane.gardener_failed` matches the uncached check-runs read in [`readFixLaneEvidence`](../src/lib/fix-lane-gardener.ts#L418), which the [production inventory](../src/lib/fix-lane-gardener.ts#L1094) calls. The `gh` process reported the handshake timeout. The registered garden wrapper logs the propagated error. | The cause of the failed handshake. |
| Fix-lane expired App token | [`GhTokenExpiredRefusal`](../src/lib/github-transport.ts#L228) produces the recorded wording. The transport has async and sync pre-send guard paths that can emit it. The registered garden wrapper logs the refusal as `fix-lane.gardener_failed`. | The exact GraphQL caller, guard branch, and why the token remained expired. |
| Fix-lane check-runs 60-second budget | The command again matches [`readFixLaneEvidence`](../src/lib/fix-lane-gardener.ts#L418). The [GitHub transport](../src/lib/github-transport.ts#L32) sets a default 60,000 ms call budget. [`LoopBoundedChildTimeout`](../src/lib/loop-bounded-child.ts#L28) produces the matching budget error when the runner stops a child. The registered garden wrapper logs the propagated error. | What held up this particular request. |

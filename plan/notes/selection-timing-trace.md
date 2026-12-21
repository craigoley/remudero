# Dispatch selection timing trace

Verified at `0947db4f81da3ae8355b889ff3ea253a7ac67fc2`. The original
line references below resolve at `4afe967157eaa189bff052696446cead98a574de`.

## Row assembly and field shape

`dispatchSelectionTiming` in `src/lib/daemon.ts` is the only assembler of
`dispatch.selection_timing`. Both sites call its best-effort
[`write()`](../../src/lib/daemon.ts#L2903). The CLI
[ledger sink](../../src/cli/commands/daemon.ts#L1741) flattens the payload
alongside `run_id`, `task_id: "DAEMON"`, `step`, and `lane: "daemon"`.
src/lib/drain.ts emits no dispatch.selection_timing row. It supplies the
shared selector and live-state prefetch that the daemon instruments.

| Field | Shape and meaning |
| --- | --- |
| `site` | `"tick"` or `"lane-refill"` |
| `total_ms` | Number, elapsed milliseconds from timing initialization to the sample inside `write()`, before the ledger append |
| `candidates_examined` | Number assigned from `plan.tasks.length` in [`finish()`](../../src/lib/daemon.ts#L2895). It counts all plan tasks, including merged or declined tasks. The count starts at zero and stays there if no positive-limit `selectionInputs` walk finishes. |
| `probe_ms` | `Record<string, number>`, accumulated milliseconds by probe name, copied at write time. `selector_unattributed` records the residual for a completed selector walk. |
| `refresh_merged_phases` | Optional [`ProjectPlanPhases`](../../src/lib/status.ts#L4332). `ledger_credit_reads`, `credited_merged`, `open`, and `github_reads` each contain `{ ms: number, records: number }`. |
| `tick_read_stages_ms` | Optional `Record<string, number>` of read-stage durations |

The original writer at `src/lib/daemon.ts:2440–2511` wrote the first four
fields. The current writer includes each optional field when its measurement
is available. The [tick read worker](../../src/lib/tick-read-worker.ts#L353)
records stage laps and [collects projection phases](../../src/lib/tick-read-worker.ts#L396).
The [refresher](../../src/run-task.ts#L28846) forwards the projection phases,
and the CLI [captures the phase and stage data](../../src/cli/commands/daemon.ts#L2810)
for the daemon to consume after a timed refresh.

The tick opens its timer at [10476](../../src/lib/daemon.ts#L10476), opens
`selectionInputs` at [10957](../../src/lib/daemon.ts#L10957), and writes at
[11030](../../src/lib/daemon.ts#L11030) after the selection and overlap
handling. The write is outside the selection branch, so a forced-next tick
that reaches it also emits a row, with `candidates_examined` at zero. The
original locations were `8894`, `9278`, and `9349`.

Lane refill opens its timer in [`decideRefill()`](../../src/lib/daemon.ts#L11609)
and brackets `runnableCandidates()` with `selectionInputs` and `finish()`
at [11740–11760](../../src/lib/daemon.ts#L11740). Its early holds write at
[11616](../../src/lib/daemon.ts#L11616), [11626](../../src/lib/daemon.ts#L11626),
and [11691](../../src/lib/daemon.ts#L11691). Its conclusion writes at
[11824](../../src/lib/daemon.ts#L11824), [11848](../../src/lib/daemon.ts#L11848),
or [11858](../../src/lib/daemon.ts#L11858). The original timer opened at
`9814` and wrote at `9819`, `9859`, `9940`, or `9954`.

## Four proposed phase boundaries

The harvest did not list the four phases. These are recommended boundaries
based on the two call paths and the shared writer.

| Phase | Basis | Current `probe_ms` coverage |
| --- | --- | --- |
| Tick's initial projection read | At the original src/lib/daemon.ts:8250, `refreshMerged` (or its async counterpart) runs before the timer starts at src/lib/daemon.ts:8894. At this checkout the read is at [9772](../../src/lib/daemon.ts#L9772), still before [10476](../../src/lib/daemon.ts#L10476). It sits inside [`daemon.tick_phases.ms_to_admission`](../../src/lib/daemon.ts#L10088) and outside both selection `total_ms` and `probe_ms`. | Initial refresh is unprobed. A separate, conditional tick catalog reselection has a [`refreshMerged` probe](../../src/lib/daemon.ts#L10709). |
| Selector walk | Both sites call `runnableCandidates()` between [`selectionInputs` and `finish()`](../../src/lib/daemon.ts#L2858). | Named probes include `isMerged`, `readPrecondition`, `readCachedLiveState`, and inline `guard_*` entries. [`packDisjointFirst()`](../../src/lib/drain.ts#L1008) is unprobed and contributes to `selector_unattributed`. The later daemon overlap partition has its own `partitionByFileOverlap` probe. |
| Refill projection read | The original src/lib/daemon.ts:9991 probes the sync `refreshMerged`. The current refill probes both [async and sync reads](../../src/lib/daemon.ts#L11911) inside the timer, so the tick and refill disagree on coverage of their initial projection reads. | `refreshMerged` when a read runs. The CLI's [refill reader](../../src/cli/commands/daemon.ts#L2834) can satisfy it from a published projection, and a restored projection can bypass the probe. |
| Row write and clock | [`write()`](../../src/lib/daemon.ts#L2903) samples elapsed time, copies the probe map, and calls the sink. | The write itself is unprobed. `total_ms` ends at the elapsed sample. |

`total_ms` uses [`selectionTimingClock`](../../src/lib/daemon.ts#L5634)
from `deps.selectionTimingNow` (W1-T13286). `daemon.tick_phases` uses
[`daemonClock`](../../src/lib/daemon.ts#L6325) from `deps.now` and a
[tick-start sample](../../src/lib/daemon.ts#L9508). To align the timelines,
state the offset between their start points and account for any difference
between the injected clocks. The four boundaries describe where to extend
the shared row. They do not form an additive breakdown of `total_ms`.

## Promise settlement and the write snapshot

Yes, an individual `readLiveState` can settle after `write()` on either
path. The daemon [probes the batch and each individual read](../../src/lib/daemon.ts#L10672).
The tick [awaits the batch](../../src/lib/daemon.ts#L10751), and refill
[chains it before the decision and write](../../src/lib/daemon.ts#L11809).
Inside that batch, [`prefetchLiveStates()`](../../src/lib/drain.ts#L1745)
races each PR read against a 15-second deadline. The batch can finish on that
deadline while the read is pending. The CLI wires
[`daemonLiveStateReader`](../../src/cli/commands/daemon.ts#L2968), which
[awaits the GitHub REST transport](../../src/cli/commands/daemon.ts#L872).
That transport [allows 60 seconds for a direct call](../../src/lib/github-transport.ts#L32).

At the original src/lib/daemon.ts:2462 and current
[2844](../../src/lib/daemon.ts#L2844), a Promise probe charges its time on
fulfillment or rejection. Any individual duration charged after `write()`
is absent from that row's copied `probe_ms`. The batch duration can still
appear under `prefetchLiveStates`, and `readLiveState` can contain time
from other PR reads that settled before the snapshot.

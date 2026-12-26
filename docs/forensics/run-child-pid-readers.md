# Run-child pid readers: which ones trust a bare pid

This page inventories the readers that act on a pid taken from a run child, or from a ledger row that records one.
Each reader is classified as a **decision** (the pid changes what the code does next), an **identity write** (the pid is
stored as the child's identity) or **log-only** (the pid is only written into a row). Each is measured against
[ADR 0007](../adr/0007-build-runs-outlive-the-daemon.md) section A.4: a child is identified by pid, start ticks
(`/proc/<pid>/stat` field 22) and container generation, never by pid alone.

Scope: readers whose pid comes from a run child, a ratify gateway child, or a ledger or claim row. Every
`defaultIsPidAlive(process.pid)`-style self-check and every lock whose holder carries a `startedAt` through
`isHolderStale` is out of the bare-pid class. They are noted at the end.

## Ledger evidence

Counted only from the rows extracted for this task (window 2026-11-26T15:00:44Z to 2026-12-26T15:00:44Z, 1686 rows):

| Step | Rows | Rows with a numeric `pid` | Rows with `pid: null` | Rows with start ticks or generation |
| --- | --- | --- | --- | --- |
| `retro.overrun` | 20 | 0 | 20 | 0 |
| `retro.duration` | 33 | 0 | 33 | 0 |
| `ratify.cli_started` | 1633 | 1633 (1554 distinct values, 51 hosts) | 0 | 0 |

Finding: in this window the retro rows carry no pid at all, and every `ratify.cli_started` row carries a bare numeric pid
with no start ticks and no container generation. The only pid that reaches the ledger and is later read back is the
ratify gateway's.

## Readers

| Reader | File and symbol | Verdict | Start ticks / generation read? | Departure from ADR 0007 A.4 |
| --- | --- | --- | --- | --- |
| `retroDurationWatch` | `src/lib/daemon.ts` `retroDurationWatch` (called at the adopted-child, spawned-child and trigger sites) | log-only | No | It copies `child.pid` into the `retro.duration` and `retro.overrun` rows and nothing reads it back (no `src/` reader of either step). It records a bare pid, so any later reader of those rows would inherit the gap. In the window all 53 rows hold `pid: null`, because the trigger path passes no pid. |
| Handoff liveness check | `src/lib/fleet-lane.ts` `settleHandoffs`: `isPidAlive(Number(started.pid))` on the `ratify.cli_started` row | decision | No | A live answer keeps the handoff "in flight" and skips settling it. A reused pid, or a pid from a previous container boot where the namespace restarts at 1, reads as alive and the handoff is never settled. The row has no start ticks or generation to compare, so the check is pid only. It also ignores `host`. |
| `reviewOwnerOrphaned` | `src/lib/review.ts` `reviewOwnerOrphaned`: `defaultIsPidAlive(claim.ownerPid)` | decision | No | It checks the host and a silence window first. A foreign host is never orphaned. For its own pid it uses the in-process live-run set. Otherwise it is a bare `kill(pid, 0)` and never reads `ownerStartedAt`. A reused pid keeps an orphaned claim "alive". Its sibling `assessPendingReviewOwner` in the same file passes `ownerStartedAt` to `isHolderStale` and so meets the rule. |
| `ratify.cli_started` writer | `src/lib/panel-graph.ts` (spawn handoff, `record("ratify.cli_started", { pid: child.pid, ... })`) | identity-write | No | It stores the bare pid as the child's identity. It adds no start ticks and no container generation, so every reader above can only ask "is this pid alive". |
| Plan operation correlation | `src/lib/product-plan-operation.ts` `correlateLedger` and `processAlive` (used for `ratify.cli_started` pid) | decision | No | `processAlive` is a bare `kill(pid, 0)`. The `correlateLedger` comment says the pid is a liveness hint, never the correlation key, and the correlation is by operation id. Still, the "live" or "failed" verdict at the end of the operation record rests on a bare pid. |
| In-flight run listing | `src/lib/report-commands.ts` `liveInflightRuns` (read by `rmd peek` and the run-task report paths) | decision | No | The pid comes from the lock a run writes at `src/cli/commands/run-task-verb.ts` (`acquireInflightLock`). The lock records `host` and `startedAt`, but this reader passes only `info.pid` to a bare `isPidAlive`, with no host check and no `startedAt` comparison. A reused pid lists a dead run as live. No container generation or start ticks are read. |
| In-flight run listing with host check | `src/lib/report-commands.ts` (the probe function that fills `live` and `unverifiable`, calling `isPidAlive(info.pid)`) | decision | No | It checks the host first, and a foreign host is named unverifiable, not live. For its own host it is a bare `isPidAlive(info.pid)` and ignores `startedAt`. A reused pid on this host reads as live. |
| Measurement-cadence child | `src/lib/measurement-cadence.ts` `measurementCadenceChildAlive` | decision | No | ADR 0007 A.4 names this reader as the one that does not survive pid reuse. It is still a bare `kill(pid, 0)` (an EPERM answer counts as alive). |
| Admission owner | `src/lib/benchmark-aa-readiness.ts` `ownerProvablyDead` | decision | No | It checks the host, then bare `kill(pid, 0)`. It treats only ESRCH as dead. It is conservative in the "alive" direction, so reuse delays a reclaim and does not cause a wrong one. |
| Parked-PR claim holder | `src/lib/parked-pr-remedy.ts` `holderAlive` | decision | No | A claim file's pid and a bare `kill(pid, 0)`. The claim holder is a remedy process, not a run child. It is listed because the pid comes from a stored row. Reuse keeps a dead claim held. |
| gh pace lock | `src/lib/gh-read-broker.ts` `pidAlive` | decision | No | Bare `kill(pid, 0)` on a lock holder's pid. It is bounded by a stale-age fallback (`GH_PACE_LOCK_STALE_MS`). It is not a run child. |

## Readers that already meet the rule, or only partly

- `isHolderStale` (`src/lib/fs-race-safe.ts`) is the precedent. It checks the host, the boot time against `startedAt` and
  then the pid, and compares the live start time to `held.startedAt`. It uses a start time, not field-22 ticks, and no
  container generation beyond the host and boot rungs. Callers that pass `startedAt` get it: `inflight-lock.ts`,
  `worker-home.ts`, `status.ts` and `worker.ts` (`worktreeLockIsPidAlive`).
- `defaultProbe` in `src/lib/host-memory-ledger.ts` reads `/proc/<pid>/stat` and returns the start ticks. It is the
  ADR's other precedent and the only reader in this list that reads field 22.
- Other callers of `isHolderStale` that pass no `startedAt` fall back to the pid-only rung 2 and carry the same gap as the
  rows above. They read a lock a run writes itself, not a ledger row. They were not individually measured in this pass.

## Summary

- **log-only:** `retroDurationWatch` (retro rows).
- **identity-write:** the `ratify.cli_started` writer in `panel-graph.ts`.
- **decision:** the handoff check in `fleet-lane.ts`, `reviewOwnerOrphaned`, the two `report-commands.ts` in-flight listings, the plan-operation check, the
  measurement-cadence check and the three lock or claim probes.
- None of the bare-pid readers reads start ticks or a container generation. The one write they depend on
  (`ratify.cli_started`) does not record either, so a fix has to start at the writer.

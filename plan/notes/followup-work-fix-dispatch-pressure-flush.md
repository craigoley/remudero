# Trace production lifetime-pressure signals into the target-job reservation flush

Source trace at `6e06710244`. The two-tick sequence below follows the
production wiring. Whether it has occurred on the live fleet remains unverified.

## From the ledger to the pending tasks

**Production path:** The Core daemon's selection pass queues a pressured task by ID, and a later target-job reservation tick can start detached judgment of that task.

1. The implement runner writes `run.start` with the task ID to the ledger.
   The daemon can also write `daemon.spawn_infra_blocked` for a task. The CLI
   opens the configured ledger and loads audited lifetime history at boot.
   `breakerGateFor` overlays the current live snapshot on that history and
   signals when the effective attributable count exceeds one. When the tally
   is unavailable, it applies the live-only attributable count. A new
   selection pass invalidates the gate's cached snapshot.
   [Implement ledger writer](../../src/cli/commands/run-task-verb.ts#L4508)
   · [Run start](../../src/cli/commands/run-task-verb.ts#L5203)
   · [Capacity receipt](../../src/lib/daemon.ts#L12466)
   · [CLI wiring](../../src/cli/commands/daemon.ts#L2114)
   · [Predicate](../../src/run-task.ts#L25024)
   · [Attribution](../../src/lib/status.ts#L1835)
2. The CLI supplies that predicate as `isLifetimeCapExceeded` and installs
   `productionLifetimePressureHook` as the daemon's batch consumer. During
   eligibility checking, after the indeterminate and circuit-breaker guards,
   a positive predicate invokes both selection callbacks. The first writes
   `dispatch.lifetime_pressure`. The second stores the selected plan's
   `Task` in `lifetimePressureTasks`, keyed by task ID. This happens before
   the open-PR check, so a task skipped for an open PR can leave pending
   pressure. The signal itself allows eligibility checking to continue.
   [Production dependencies](../../src/cli/commands/daemon.ts#L3018)
   · [Eligibility order](../../src/lib/drain.ts#L935)
   · [Selection callbacks](../../src/lib/daemon.ts#L10839)
3. The pending map belongs to the daemon invocation. An empty expedite-only
   tick paces without flushing, so its entries survive to the next tick.
   Repeated signals replace the pending entry for the same ID. A flush removes
   entries it starts judging, keeps any requeued ID pending while its earlier
   judgment runs, and releases that ID from the in-progress set on settlement.
   A decided restart can report unstarted IDs for the successor and
   clear the map. The successor can select from ledger evidence again.
   [Map and flush wrapper](../../src/lib/daemon.ts#L6016)
   · [Expedite-only exit](../../src/lib/daemon.ts#L11035)
   · [Detached batch](../../src/lib/daemon.ts#L5349)
   · [Restart settlement](../../src/lib/daemon.ts#L12336)

## What the reservation tick consumes

Core wires `daemonTargetJobPort` and the native target-job runner. A repo-scoped
product-build kick written by `requestKick`, or an admitted foreign job
recovered from the durable store, can supply the pending job. With no forced
Core kick or expedite-only hold, the daemon compares unsettled children
against shared lane and WIP capacity. When the capacity is positive and
already occupied, it defers the job for `no free lane` and subtracts one
reserved lane from Core's room for that tick. At zero selection budget,
`runnableCandidates` returns before evaluating any candidate. Once the tick
reaches the reservation branch with an empty dispatch set, it calls
`flushLifetimePressure` before sleeping and continuing the loop.
[Product-build kick](../../src/lib/product-build.ts#L466)
· [Marker writer](../../src/lib/fleet-control.ts#L1170)
· [Pending job reader](../../src/cli/commands/daemon.ts#L666)
· [Core-only wiring](../../src/cli/commands/daemon.ts#L3225)
· [Reservation decision](../../src/lib/daemon.ts#L10549)
· [Core budget](../../src/lib/daemon.ts#L10913)
· [Zero-budget selector](../../src/lib/drain.ts#L1000)
· [Reservation flush](../../src/lib/daemon.ts#L11073)

The flush passes the queued Core tasks to the installed hook and returns
without waiting for judgment. The hook reads the current active plan through
its thunk when invoked and `routeAdaptiveLifetimePressure` recounts
attributable attempts using the live ledger. A zero live count takes the
`dispatch.lifetime_pressure.infra_only` path and skips judgment for that task.
For example, the archive-backed selection signal can be positive when all
attributable starts have rotated out of the live file. Starting the hook
establishes delivery of the pending task. A judge call or proposal depends on
the route's evidence and verdict handling.
[Installed hook](../../src/run-task.ts#L37990)
· [Live recount and judgment route](../../src/run-task.ts#L37895)

## Production reachability and regression evidence

**Reachability ruling:** The reservation flush can invoke the production hook when an earlier selection pass leaves pressure pending.

A WIP-only hold can open an expedite pass through `canExpeditePastWip` when
the plan declares expedited work, the ledger permits another expedited start,
and the other governors allow the pass. With selection room, a task with
repeated attributable starts can signal before the real GitHub-backed
open-PR guard skips it. If that pass ends empty, the pending entry survives.
A later ordinary tick can see a foreign job and an occupied positive shared
budget and start the batch from the reservation flush, even with zero new
Core selection. The job supplies the capacity trigger and the earlier Core
selection supplies the task and its pressure.
[WIP-only exception](../../src/lib/daemon.ts#L10351)
· [Expedite history guard](../../src/lib/drain.ts#L2610)
· [GitHub-backed open PR check](../../src/cli/commands/daemon.ts#L1982)

The reservation regression calls `runDaemon` with a set-membership predicate
and a deferred judge. It also supplies adopted children, open PRs, queue
readings, and a target job that appears after tick one. It shows that the
reservation tick starts the earlier batch without an idle flush or a new
pressure signal, then keeps pacing without starting a second judgment for
those IDs. Its evidence covers the daemon's queue and pacing behavior.
The production ledger predicate, durable job read, and live-ledger judgment
route are established separately by the source trace above.
[Fixture wiring](../../test/daemon/lifetime-pressure-judging-never-holds-the-daemon-loop.test.ts#L34)
· [Reservation assertions](../../test/daemon/lifetime-pressure-judging-never-holds-the-daemon-loop.test.ts#L96)

Retain the existing handoff. It preserves selection as the producer,
coalesces by task ID across ticks, and keeps judgment off the reservation
tick's wait path. A fresh pressure scan on reservation would bypass the
zero-budget selector's short circuit. Carrying the sensor's count into the
judge as its verdict evidence would change the live recount, including the
archive-only case above.

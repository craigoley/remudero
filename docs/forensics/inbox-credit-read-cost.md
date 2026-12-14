# Measure the synchronous merge-credit read that an unmerged ops-ask dependency triggers

An unmerged candidate took 481.3 ms on the first Inbox-style read of 24 rotations. Credit in the newest archive reduced that median to 46.9 ms.

## Fixture and wall-clock results

Measured at `02edc5ffbfd0c04b4e87662b92a5f814f45e9bc4` with Node v24.23.0 on Linux x86-64
(AMD EPYC 9V45, ext4). The private fixture held 24 timestamped `ledger.*.ndjson.gz` rotations
and one `ledger.ndjson` live file. Each archive held about 4 MiB of NDJSON, sized from
`LEDGER_ROTATION_CEILING_BYTES`. Together the archives held 100,666,439 bytes before gzip and
2,209,194 bytes on disk. The live file held 1,048,684 bytes. The 24-rotation count comes from
`STATUS_BOARD_MIN_ROTATIONS`, the board union's floor. The credit reader has no rotation cap
when `maxRotations` is omitted. [Ledger rotation sizing](../../src/lib/ledger.ts#L651)
[Board floor and credit reader](../../src/lib/status.ts#L936)

Fixture rows contained timestamps, run IDs and a 192-byte detail string, with one non-merge
verdict per 100 generated rows. The live file held neither candidate's credit. The newest
archive held a `verdict.merged` for the early-credited candidate and the oldest held a
`verdict.merged` for a separate control ID. The unmerged candidate had no row anywhere.
Every call asserted the expected `filesRead`, candidate membership and completion state.
The unmerged scan found the oldest control, returned `complete: false` and reported
`budgetExhausted: false`. The early-credited scan returned `complete: true` before reaching
that control.

`performance.now()` bracketed each synchronous `readMergeCreditedTaskIds(path, { candidates: [id] })`
call after fixture creation and module load. Each mode and candidate had five fresh-process first
reads and ten immediate repeats per process. Candidate order alternated across trials. Inbox mode
preloaded the live rows and passed `readLive: () => liveRows` as Inbox does. The default mode timed
the reader's own live-file read too. “First” means the process's rotation memo was empty. The OS
page cache was left as-is.

| Live input | Candidate | Fixture rotations | Rotations consulted | filesRead | First read median (range), ms | Repeat median (range), ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Reader loads live file | Unmerged | 24 | 24 | 25 | 645.6 (362.6–1,026.3) | 9.850 (3.175–166.604) |
| Reader loads live file | Early-credited | 24 | 1 | 2 | 75.4 (30.3–200.5) | 5.412 (3.459–189.682) |
| Inbox reuses live rows | Unmerged | 24 | 24 | 25 | 481.3 (353.5–708.4) | 1.134 (0.417–12.021) |
| Inbox reuses live rows | Early-credited | 24 | 1 | 2 | 46.9 (17.7–66.0) | 1.726 (0.339–64.102) |

`filesRead` counts the live input and consulted archives even when the live rows are supplied
by the caller or a rotation is served from the memo. With an empty memo, the unmerged reader
synchronously reads and decompresses every archive in the fixture. Repeats on this fixed fixture
can reuse all the parsed rotation credit records. The samples measure the reader call alone.
[Synchronous union accounting](../../src/lib/ledger-union.ts#L1988)

## Caller and thread trace

In `inboxFingerprint`, `projectInboxPlan` returns the combined public and ops referent plan.
Then `opsDeclineLapseFlags` takes declined, unratified `verify-human:<id>` proposals for tasks
absent from the public plan. It resolves each task and its dependency IDs against the combined
plan and batches the distinct dependencies into one uncapped credit scan with the already-read
live rows. The flags enter the fingerprint before classification memo reuse or proposal slicing.
The separate `classifyAllProposals` path for Inbox writes also calls `projectInboxPlan`.
Its path goes directly to `prepareInboxPass`, with no call to `opsDeclineLapseFlags`.
[Inbox projection and lapse flags](../../src/lib/panel-graph.ts#L2220)
[Write classification](../../src/lib/panel-graph.ts#L2365)
[Read fingerprint](../../src/lib/panel-graph.ts#L2450)

| Entry path | Where the synchronous work runs |
| --- | --- |
| Production Inbox refresh for core and instance Inboxes | **Read-model slow-lane worker.** `coreUnits` and `instanceInboxUnit` supply `inboxReferentPlan` from the ops catalog bridge and call `refreshInboxClassification` → `classifyAllProposalsSliced` → `inboxFingerprint`. This is the worker in `read-model-slow-lane.ts`. [Catalog and refresh](../../src/lib/read-model-slow-lane.ts#L112) · [Core Inbox unit](../../src/lib/read-model-slow-lane.ts#L209) · [Worker startup](../../src/lib/read-model-slow-lane.ts#L590) |
| Serve Inbox routes and local classification | **Serve event loop** for local calls to `classifyAllProposalsMemo` or `classifyAllProposalsSliced`, including the live-read branch of `inboxRead`. These reach the same fingerprint, and the scan requires combined referents. Production route wiring serves the persisted slow-lane classification and supplies no catalog-backed referent plan to the local reader. The Inbox build worker can load that persisted result and build lanes and pages from it. [Production dependencies](../../src/run-task.ts#L32326) · [Serve wiring](../../src/lib/serve.ts#L3341) · [Read routing](../../src/lib/panel-graph.ts#L3716) · [Inbox build worker](../../src/lib/inbox-view.ts#L510) |
| Daemon tick's open-PR read | **Tick read worker** on the normal path. `createTickReadProducer` passes its plan and projected merged resolver to `buildOpenPrViewsAsync` → `openPrViewSteps` → `corroboratedIneligibility`. That helper asks the callback for credit on unmet dependencies. The callback calls the synchronous reader for nonempty IDs with the default live-file read. The daemon's read-plane inline fallback runs this same code on the **daemon event loop**. [Tick producer](../../src/lib/tick-read-worker.ts#L420) · [Credit callback](../../src/lib/tick-read-worker.ts#L2820) · [Corroboration](../../src/lib/sweep.ts#L1017) · [Daemon wiring](../../src/cli/commands/daemon.ts#L2025) · [Inline fallback](../../src/lib/read-plane.ts#L581) |
| Daemon sweep reads that derive their own open-PR views | **Daemon event loop.** The full sweep on a tick-read miss, the light sweep's own read or refill, and their act-time `buildRereadPrAtAct` calls supply the plan and merged resolver to the same open-PR view builder. The async builder still runs the synchronous corroboration callback inline. [Full-sweep read](../../src/cli/commands/sweep.ts#L1244) · [Light-sweep read](../../src/cli/commands/sweep.ts#L1555) · [Full act-time read](../../src/cli/commands/sweep.ts#L1327) · [Light act-time read](../../src/cli/commands/sweep.ts#L1659) |

**ruling:** Move the reachable event-loop credit scans off-loop. On this fixture a first
unmerged read took 481.3 ms even with the live rows ready, and 645.6 ms when the reader
loaded them itself. That is enough contiguous work to delay other callbacks for hundreds
of milliseconds on a cold rotation memo. Production Inbox refresh already runs on its
slow-lane worker. The daemon's inline and sweep-owned corroboration reads are the paths
that still need isolation.

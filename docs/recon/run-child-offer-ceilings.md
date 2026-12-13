# Run-child offer paths and ceilings

The shadow probe takes a public-plan snapshot, and a detached run can receive verified ops-catalog blobs on fd 3.

## last-good record

**Admitted plan.** The daemon's `runOne` creates an `AdmittedPlanSlot` for the shadow
probe and wraps the in-process run's `planSnapshot` seam with `tapPlanSnapshot`. The tap
offers the result of the daemon's coalesced public-plan sync. The slot is single-settlement
(the source calls this “the first offer wins”). In the implementation each offer attaches
a promise handler, so the first result to settle wins if offers overlap, and a rejection
can settle the slot to `undefined`. With `allowStale`, a failed fetch can still yield the
plan at the locally available `origin/main`. The slot has no saved predecessor of its own.
`startRunChildProbe` waits for the slot, then `writePlanSnapshot` writes or reuses
`<stateRoot>/plan-snapshots/<planSha>.json`, keyed by the SHA-256 of the serialized task list.
The probe reads the file named by the run spec's `planSnapshotPath`. For a detached build,
`runInChildWhenOn` hands the coalesced sync directly to `spawnRunChild`, which writes the
same kind of snapshot for `planSnapshotHandOver`. A shadow review probe supplies an empty
task list directly. [Daemon wiring](../../src/cli/commands/daemon.ts) ·
[Public-plan sync and detached launch](../../src/run-task.ts) ·
[Slot and snapshot writer](../../src/lib/run-child.ts) · [Child reader](../../src/run-child-main.ts)

**Ops-catalog blob offer.** When the task ID is absent from the public plan supplied to
`spawnRunChild`, `keptOpsCatalogBlobsForChild` reads the process-default API's
`newestOkBinding`. A successful full ops-catalog read, including one by the daemon's
dispatch source, records the repository ID, accepted blob SHAs and task IDs there and
keeps the verified blobs by repository ID and SHA. If that newest binding contains the
task, the helper frames the available blobs. The parent marks the spec
`opsCatalogBlobsOffered`, creates the pipe, then `offerOpsCatalogBlobs` writes the
payload and ends fd 3. The child reads it before loading the run path.
`acceptOfferedOpsCatalogBlobs` warms the child's own default API cache with verified
blobs. Detached fix and review launches supply empty public task lists to the same
spawn path and still need a matching binding for their task ID. The shadow probe
receives no fd 3 offer. [Daemon wiring](../../src/cli/commands/daemon.ts) ·
[Parent spawn and sender](../../src/lib/run-child.ts) ·
[Binding producer and decoder](../../src/lib/ops-catalog-source.ts) ·
[Child pipe reader](../../src/run-child-main.ts)

**Ops lookup and disk recovery.** After a public miss, `findTaskInCatalogs` can use
the offered bytes by repository ID and SHA during its normal live ops read. That
read still resolves the repository, ref, commit and trees and checks the closing ref.
For a named blob it can use verified memory, disk or GitHub bytes. If the live read
is refused, `lastGoodLookup` can rebuild the plan from the accepted binding and
timestamp that `readSnapshot` persists at
`<stateDir>/cache/ops-catalog-last-good/<encoded-lowercase-repository>.json`, plus
the verified files under `<stateDir>/cache/ops-blobs/<repositoryId>/`. A fallback
task miss remains unreadable. The fd 3 sender reads only the in-memory binding.
Disk recovery alone leaves that binding unpopulated. [Task lookup](../../src/lib/task-lookup.ts) ·
[Live read and recovery](../../src/lib/ops-catalog-source.ts)

## ceiling enforcement

| Ceiling | Admitted-plan path | fd 3 ops-catalog path |
| --- | --- | --- |
| Snapshot bytes, task count and age | The slot and snapshot writer and reader enforce none. They hand over the full task list. The reader checks that the JSON has a tasks array. | The sender requires a public-plan miss and a matching task in the newest accepted binding. It enforces no binding age limit or fixed entry count. |
| Public-plan Git subprocess bounds | The sync that produces the input enforces `PLAN_SYNC_GIT_TIMEOUT_MS` (300 seconds) and a 64 MiB default output buffer per Git call. The slot and snapshot file impose no aggregate byte ceiling. | The detached build uses the same bounded sync to establish the public-plan miss. The bounds govern Git subprocesses, while the pipe has its own limits. |
| Time waiting for an offer | `startRunChildProbe` enforces `PROBE_PLAN_WAIT_MS` (60 seconds by default) and skips if the plan does not arrive. The slot itself has no timer. The detached build's direct await has no separate plan-wait timer. | `readOfferedOpsCatalogBlobs` enforces `RUN_CHILD_OPS_OFFER_WAIT_MS` (5 seconds) for fd 3 to reach end of stream. A timeout, error or early close discards the offer and lookup proceeds normally. The sender sets no pipe timer. |
| Whole offer bytes | No fd 3 byte ceiling applies to a plan snapshot. | `OPS_CATALOG_MAX_OFFER_BYTES` (8 MiB, including the JSON header and newline) is enforced by the parent helper after framing, the streaming reader as it accumulates bytes, and the decoder before parsing. `offerOpsCatalogBlobs` writes the already-checked payload without rechecking size. There is no independent header, blob-size or blob-count ceiling. |
| stderr | The shadow probe retains up to 8,192 decoded string code units after each stderr chunk and reports a tail of up to 4,096 via `STDERR_TAIL_BYTES`. The detached snapshot consumer uses the same file bound as other detached runs. | `awaitRunChild` checks `stderr.log` at startup and during status checks, including watch events and the 2-second fallback poll. `boundStderrLog` truncates the file to zero when it exceeds `RUN_CHILD_STDERR_MAX_BYTES` (1 MiB). This applies with or without an offer, including after adoption. The file can exceed the threshold between checks. A loss report reads up to 4,096 bytes of tail. |
| Probe runtime and retained directories | `runProbe` sends SIGKILL at `PROBE_TIMEOUT_MS` (180 seconds by default). Probe cleanup keeps the newest 16 terminal probe directories. When it prunes snapshots, it keeps the newest snapshot and those still referenced by nonterminal runs. | The detached child has no corresponding probe runtime timeout. Settlement prunes snapshots on the same rule and keeps the newest 64 terminal directories for the matching `run-` or `work-` prefix. |
| Detached-work capability check | Before a shadow review probe launches, the capability subprocess enforces a 180-second timeout and a 4,096-byte output buffer. This check does not run for a build probe. | The same capability check runs before a detached review, fix or retro launch. It does not bound the fd 3 transfer or the detached work's runtime. |

The slot's single settlement is an ordering rule. It enforces no payload ceiling itself.
The fd 3 decoder also verifies header shape and exact framing, then checks each blob's
Git SHA-1 and strict UTF-8 before keeping it. A framing failure drops the entire offer.
A failed blob check drops that blob. [Plan sync runner](../../src/lib/tick-read-worker.ts) ·
[Parent bounds](../../src/lib/run-child.ts) · [Child receiver](../../src/run-child-main.ts) ·
[Offer framing and verification](../../src/lib/ops-catalog-source.ts)

The ops-catalog lookups reached after handoff have their own ceilings:

| Ceiling | Enforcement after handoff |
| --- | --- |
| Live aggregate catalog bytes | `readBlob` and `checkBytes` count both cached and fetched bytes toward `floor((0.75 × V8 heap limit − used heap) / 14.26)`, with zero for nonpositive or nonfinite headroom. The successful read that populated the parent's binding passed this check. The fd 3 transfer does not recompute it. The child's live lookup checks it again even when every blob came from the offer. |
| Uncached blob GETs and complete trees | The live read checks estimated uncached blob GETs against the installation allowance when available and refuses truncated GitHub trees. The fd 3 transfer itself makes no GitHub reads and enforces neither check. The detached child's installation-budget setup also bounds waits for an installation reset using the daemon's handed-over wait limit, with a 60-second default. |
| Disk record and blob bytes | `readLastGoodOpsCatalogSnapshot` enforces the heap-derived bound on the binding record and on each blob file individually. It tallies bytes during reconstruction without an aggregate check. It makes no GitHub requests and has no age cutoff. The daemon dispatch feed's 120-second freshness threshold can mark a served snapshot as last-good while continuing to serve it. Neither offer path applies this threshold. |

[Live catalog and disk bounds](../../src/lib/ops-catalog-source.ts) ·
[Feed freshness](../../src/cli/commands/daemon.ts) ·
[Installation wait policy](../../src/lib/installation-budget-start.ts)

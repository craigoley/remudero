# Plan task move: offer path and ceilings

The mover selects from pinned Git catalogs; last-good recovery and run-child blob offers belong to the related ops-catalog reader, with different enforcement boundaries.

This is a static source trace, not a measurement of live state, heap headroom, GitHub allowance,
or the contents of a private catalog. Source symbols below identify the implementation inspected.

## last-good record

The move entry point is the `move-task` handler in [run-task.ts](../../src/run-task.ts), which calls
`movePlanTask` with its ledger port. The daemon reaches the same verb through `planTaskMovePorts`
in [plan-task-move-janitor.ts](../../src/lib/plan-task-move-janitor.ts): it resolves and fetches both
repository heads, then supplies their roots, repository names and pinned commits to the child CLI.

In [plan-task-move.ts](../../src/lib/plan-task-move.ts), `movePlanTask` reads refs, both pinned
catalogs, ownership and mover history. It waits for open mover PRs and converges pending moves
before selecting new copies. Only the new-copy branch calls `selectPlanTaskMigration`, passing
`ports.bounds` and `batchFits(o, publicRefs, ports.bodyLimit)`.

In [plan-task-migration.ts](../../src/lib/plan-task-migration.ts), `selectPlanTaskMigration` reads
both catalogs again through `catalog`, which uses local Git objects at the supplied commits and
the strict plan revision store. Selection checks ownership, merge credits, dependencies, source
stability, prospective catalog heap cost and the supplied receipt fit predicate. It returns the
batch's original YAML and source identities to the mover.

**Neither `movePlanTask` nor `selectPlanTaskMigration` reads a last-good record or calls the blob
offer functions.** The direct move trace ends at pinned Git reads, not at a persisted snapshot.
The related reader's recovery record is:

`<stateDir>/cache/ops-catalog-last-good/<encodeURIComponent(repository.toLowerCase())>.json`

Its producer and consumer are in [ops-catalog-source.ts](../../src/lib/ops-catalog-source.ts):

1. `readSnapshot` writes a successful full read's binding through `writeLastGoodBinding`.
   The version-1 JSON contains `repository`, `acceptedAt` and `binding`. The binding identifies
   `repositoryId`, branch `ref`, `commit`, `tasksYamlBlob`, `shardTreeSha` and `shardBlobs`.
   The writer uses an owner-only temporary file and rename. Blob bytes live separately at
   `<stateDir>/cache/ops-blobs/<repositoryId>/<blobSha>`.
2. The daemon creates `createOpsCatalogShadowSource` in
   [daemon.ts](../../src/cli/commands/daemon.ts). On refresh refusal, `lastGoodOr` uses its
   in-memory accepted snapshot first, otherwise `readLastGoodOpsCatalogSnapshot` reads the
   record via `opsCatalogLastGoodFile` and `readLastGoodRecord`. State resolves from
   `opts.stateDir`, otherwise the instance state directory for the shared default API.
3. Recovery validates the record, repository and binding, reads and verifies every named cached
   blob, then strictly parses the reconstructed plan. It returns snapshot age and counts, or
   a closed `none` reason. The source serves recovery as `ok` with `lastGood` refusal/age metadata;
   it does not turn missing recovery into an empty catalog.
4. A successful API read's `adopt` separately populates the process-local `newestOkBinding` and
   verified blob cache. In [run-child.ts](../../src/lib/run-child.ts), the production spawn path
   offers `keptOpsCatalogBlobsForChild(input.taskId)` only when the public plan lacks the task.
   That function requires the newest accepted binding to contain the task, frames cached blobs,
   and returns a payload for fd 3. `run-child-main.ts` receives it before loading the run path;
   `acceptOfferedOpsCatalogBlobs` verifies and caches its bytes. Subsequent reads still establish
   repository/ref/tree identity through GitHub. A missing or refused offer uses normal reads.

Disk recovery does **not** populate `newestOkBinding`: restoring a last-good plan alone does not
create an offer. The memory offer and the disk record share accepted-catalog provenance, but the
offer does not read that JSON file. The janitor also consults catalog availability before applying
a new copy; this status gate does not replace the mover's pinned catalog reads.

## ceiling enforcement

“Enforced” below names the stage that actually applies the check. A ceiling inherited by a related
reader is not automatically a check in move selection.

| Ceiling or bound | Enforcement and boundary |
| --- | --- |
| Pinned catalog input: `MAX_CATALOG_BYTES = 48 * 1024 * 1024` | **Enforced by `catalog`.** Each catalog's declared total is checked before payload reads and actual cumulative bytes afterward; an override blob is checked separately. Oversize becomes `catalog_unreadable`. It is not a fixed shard-count cap. |
| Prospective ops catalog heap | **Enforced for new-copy selection.** `judgeOpsBatch` includes existing catalog bytes plus all selected originals and their `moved_from` lines, then calls `opsCatalogBoundRefusal`. The limit is `floor((0.75 * heap_size_limit - used_heap_size) / 14.26)`, or zero without positive finite headroom. A later group that exceeds it ends the batch; an oversized first group makes selection unknown. Production defaults read V8 heap statistics; the CLI does not supply a fake bound. |
| GitHub PR body: `GITHUB_PULL_REQUEST_BODY_LIMIT = 65_536` | **Partially enforced.** `movePlanTask` supplies `batchFits` against `ports.bodyLimit` (undefined in the production CLI, so the constant applies). It sizes both COPY and REMOVE receipt bodies using JavaScript string `.length`, not UTF-8 bytes. `selectPlanTaskMigration` invokes it only when `batch.length > 0`: the first group is admitted without this check. Convergence REMOVE, ROLLBACK and RESTORE steps bypass selection and have no explicit `batchFits` check. GitHub's own rejection remains external enforcement; there is no final local body-length guard before PR creation. |
| Batch task count, fixed shard count, individual shard size or daily growth | **No separate fixed ceiling enforced.** A dependency group can contain multiple records. Byte, heap and receipt constraints apply as described above; “no count cap” does not mean unlimited input bytes. |
| GraphQL page/search size | **Mixed.** `GRAPHQL_PAGE = 100` is pagination for open PRs and their files, which `wholeOpen` follows to completion, not an overall open-PR cap. Recent merged evidence is the latest 100. Per-task merge-credit and mover searches request 100 and require complete results (`issueCount === nodes.length`, no next page, at most 100), otherwise selection is unknown. This is an evidence ceiling, not a batch-count ceiling. |
| Rate-limit retries | **No finite retry-count or total-wait ceiling in `withRateLimitBackoff`.** It retries rate refusals with Retry-After or exponentially doubled transport-floor waits. Non-rate failures throw. The janitor's child timeout can still bound the overall invocation. |
| Mover concurrency and progress | **Enforced by the daemon, janitor and mover.** `startPlanTaskMoveTick` in [lib/daemon.ts](../../src/lib/daemon.ts) uses `detachedActionInFlight(PLAN_TASK_MOVE_ACTION)` to allow only one tick. The janitor waits until its previous step lands or closes, and the verb waits for open mover PRs. Each invocation takes at most one write step. These serialize progress rather than limit batch size. |
| Janitor child execution | **Enforced by `planTaskMovePorts`.** `PLAN_TASK_MOVE_CHILD_TIMEOUT_MS` is 30 minutes with SIGKILL, and `maxBuffer` is 16 MiB. These bound the spawned verb, including preview/observation invocations, not a direct CLI call's lifetime. |
| Git execution/output | **Different runners.** Janitor head reads use `gitReservationRunnerAsync` with a 10-minute default timeout and 64 MiB buffer. Mover/selection use `defaultGitRunnerAsync`, with a default 64 MiB buffer and no timeout; blob batches override the buffer with their calculated framing-plus-payload size when sizes are known. The reservation timeout is not inherited by those mover Git reads. |
| Fresh API catalog cumulative heap bytes | **Enforced by `readBlob` / `checkBytes`.** Cached and fetched bytes both accumulate against the heap-derived bound above. Encoded fetched blobs are screened before decoding. This is the reader-side analogue of the prospective-copy check, not a fresh API read performed by the mover. |
| Uncached blob GET budget | **Conditionally enforced by the API reader's `checkBlobReads`.** Required uncached blobs are checked against `githubInstallationBudget().allowance()` when known; an undefined allowance skips the check. Cache hits avoid GETs. `judgeOpsBatch` calls the heap-only `opsCatalogBoundRefusal`, so move selection does **not** enforce this budget ceiling. |
| Parent/child offer payload | **Enforced at both ends:** `OPS_CATALOG_MAX_OFFER_BYTES = 8 * 1024 * 1024` includes the JSON header, newline and blob bytes. The parent constructs the payload before checking its length, so this is not a preallocation heap guard. The child bounds streamed bytes and acceptance checks the payload again. Oversize suppresses/discards the offer, not the catalog. No independent blob-count or shard-size ceiling exists in this protocol. |
| Offer wait | **Enforced by `readOfferedOpsCatalogBlobs` in [run-child-main.ts](../../src/run-child-main.ts).** `RUN_CHILD_OPS_OFFER_WAIT_MS = 5_000`; late, errored, closed-before-end or oversized streams resolve without a payload. The child continues through normal catalog reads. |
| Offer integrity | **Enforced, though not a numeric ceiling.** Header shape, safe nonnegative declared lengths, exact aggregate framing length, Git blob SHA-1 and strict UTF-8 are checked. Bad framing keeps nothing; individual invalid blobs are dropped. Offered bytes do not constitute an accepted catalog binding. |
| Last-good record and cached blob size | **Enforced per file.** `readLastGoodRecord` refuses a non-file or record larger than the current heap byte bound before reading it; it uses a non-following descriptor. `readBlobFile` checks each cached blob's size against that same bound before reading, then verifies SHA-1 and strict UTF-8. Missing/unusable blobs prevent recovery. |
| Last-good aggregate reconstruction heap | **Not enforced cumulatively.** `readLastGoodOpsCatalogSnapshot` adds each blob's size to `bytes` for returned counts but never compares the running total to `heapBytes`. Per-file checks do not provide the aggregate guarantee of fresh `checkBytes` reads or `judgeOpsBatch`. |
| Last-good age / feed freshness | **No recovery age-expiry ceiling.** Recovery computes age but does not reject old snapshots. The daemon feed refreshes every 45 seconds and has a 120-second freshness threshold; an older successful snapshot remains served with last-good metadata. The threshold is not a hard ban on using a recovered catalog. |
| Move-stall duration | **Observation only.** `observeStalledMoves` uses 24 hours until five completed durations exist, then their 90th percentile. Crossing the bound records `plan_move.stalled`; it does not block or cancel the move. |

The main gaps are therefore distinct: receipt sizing is conditional rather than a universal
pre-write guard; move selection inherits the heap calculation but not the API blob budget; and
last-good recovery checks individual files without enforcing their aggregate byte total. This
note changes no runtime behavior.

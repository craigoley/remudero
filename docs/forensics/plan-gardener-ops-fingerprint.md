# Plan gardener: detecting ops-only changes

The plan gardener reads both catalogs, but its cheap due check observes only public-plan and credit-store mtimes.

This is a report-only investigation of the installed checkout. It changes no runtime behavior,
configuration, cadence, or tests. Source references below name the symbols as well as the inspected
line ranges; the proposed signal and verification cases are future implementation work.

## Current due-check path

1. The plan case in `src/run-task.ts:28275–28308` creates `productionPlanGardenOps`, passes its
   `read` through a promise shared by the editing pass and daily census, and constructs
   `planGardenSpec`. The local `gardenPass` wrapper at `28235–28242` connects `due` to
   `gardenPassDue` and execution to `runGardenAsync`. The shared ops promise is cleared after
   execution in `finally`; it is not an independent change monitor.
2. `gardenPassDue` in `src/lib/gardener.ts:1434–1446` reads gardener state, considers waiting
   effects, filing retry time, pending PR signals and waiting work, then compares
   `state.lastCheap` with `spec.cheapFingerprint()`, subject to the inventory failure hold.
   Thus the ordinary idle path can answer false without reading either catalog's inventory.
3. `planGardenSpec` in `src/lib/plan-gardener.ts:534–556` supplies `planCheapFingerprint`.
   That function at `458–462` concatenates three mtimes: the resolved public plan monolith,
   its sibling `tasks.d` directory, and `<stateDir>/merge-credit.json`. Missing paths contribute
   zero. It does not inspect ops state, ops refs, or `plan-destination.json`. A directory mtime
   is also not a digest of its existing children's contents.
4. `gardenPassBody` in `src/lib/gardener.ts:1541–1589` independently repeats the cheap check
   before calling `inventoryAsync`. Changing only the outer `due` result would therefore be
   insufficient. PR judging and release clocks have exceptions; those do not establish an
   ops-change detection guarantee.
5. Once admitted, `planGardenSpec.inventoryAsync` awaits `opsSeam.read()` and the reservation
   namespace read, then calls `planInventory`. The inventory combines public and ops tasks,
   public shard reads, credit-store reads and public main trailer history
   (`src/lib/plan-gardener.ts`, `planInventory`, `139–153`).

An operator or an ops landing can commit an edit to an existing ops record while all three public
mtimes remain unchanged. There is no data path from that commit to the cheap string. A later public
change or other due condition can incidentally admit work, but the ops edit itself supplies no wake
signal. Enabling or changing the destination has the same missing cheap input.

There is a second filter. `planGardenSpec.fingerprint` at line 556 is total task count plus ordered
open task IDs. `gardenPassBody` at `1623–1627` can accept that as unchanged and return before
candidate evaluation. Editing a queued ops task's title or dependencies can preserve both count
and IDs. Any future wake mechanism must carry the accepted ops revision through this filter too;
a successful inventory read alone does not prove that the gardener reconsidered the edit.

### What the production ops read costs and knows

`productionPlanGardenOps.read` in `src/lib/plan-gardener.ts:685–721` resolves the destination on
each call. `planDestinationRepository` in `src/lib/plan-destination.ts:64–104` reads the host's
`plan-destination.json`; absence is `off`, malformed or unreadable configuration is `unreadable`,
and valid configuration produces owner, repository and checkout path. Existing records remain
readable even when `kinds` is empty. No host configuration or private record bytes were read for
this report.

The production read calls `readOpsCatalogSnapshotAsync`, checks for duplicate public IDs, ensures
the ops checkout holds the API pin, reads each editable record's bytes with pinned `git show`,
and reads pinned trailer history. The reservation seam additionally lists `refs/rmd-id/*`.
It is substantially more work than a revision probe, even when blob caching avoids downloads.

`readOpsCatalogSnapshotAsync` and its internal `read`/`adopt` functions
(`src/lib/ops-catalog-source.ts:658–744,831–837`) validate repository identity, discover the default
branch, pin its ref, traverse exact-path commit/trees and verified blobs, parse the plan, and
recheck the branch. Moving refs trigger convergence logic. Its binding contains repository ID,
ref, commit and catalog object identities. The default API at `258–285` forces fresh mutable
reads through the paced transport. Object caches reduce transfer; a catalog read still walks
and validates the catalog.

Configured failures become `PlanOpsRead.unavailable`, not an empty ops catalog. `planInventory`
then omits `known`, so it cannot label an unobserved dependency unknown. Checkout failure is
unavailable; trailer-history failure retains the catalog but supplies no completion evidence.
The plan gardener does not directly use the shadow source's last-good fallback.

The daily `planStateAgreementGarden` census (`src/lib/plan-gardener.ts:467–531`) has a separate due
check and may read ops once a day. The combined wrapper can therefore run the census while the
editing pass returns at its unchanged cheap gate. A census observation does not invalidate
`lastCheap` or the editing pass's full fingerprint.

## Candidate signals

Costs are structural read counts, not measured latency. Freshness refers to the actual producer;
neither a cached value nor a tracking ref is inherently current with GitHub.

| Signal | Read cost | Freshness and producer | Unavailable-state behavior |
| --- | --- | --- | --- |
| Ops working-tree mtimes | A few local stats | Kernel stats reflect local writes; production fetches need not update the working tree | Missing checkout must be unknown; zero would falsely imply no change |
| Local ops tracking-ref SHA | Ref-file resolution, including packed refs; no catalog blobs | Fetch producer advances `origin/main`; without a guaranteed fetch cadence it can remain stale indefinitely | Missing, unsupported or unreadable refs are unknown; preserve last accepted revision |
| Existing daemon/shadow snapshot identity | One retained-state lookup if explicitly supplied | `createOpsCatalogShadowSource.refresh` revalidates a kept binding with one ref GET, otherwise reads a snapshot; its caller determines refresh cadence | Last-good `ok` may carry a refused refresh and snapshot age; do not mistake it for fresh confirmation |
| Fresh remote branch commit | Metadata/default-branch lookup plus one mutable ref GET per probe; no catalog trees/blobs | GitHub ref is the producer, using the fresh paced API; detects all branch commits, including unrelated ones | Auth, transport and malformed responses are unknown, never `off` or an unchanged confirmation |
| Catalog subtree/blob identity | Commit and exact-path tree reads after the ref probe | Filters unrelated commits, but needs more API work; must include both monolith and shards | Partial tree reads cannot establish equality |
| Clock bucket alone | One clock read; full inventory once per bucket | Bounds eventual rereads while the scheduler runs, but unchanged catalogs still incur periodic inventory | Continues retries on the clock; must retain unavailable versus empty semantics |
| Full inventory every tick | Catalog traversal/parsing, pinned record reads and history | Fresh at the accepted pin | Existing unavailable handling applies, at repeated inventory cost |

The shadow source (`src/lib/ops-catalog-source.ts:888–955`) demonstrates ref-only revalidation,
but its output is not currently a cheap input to this plan spec. Wiring its symbol into a caller
without delivering a refreshed revision to both gates would not solve the problem.

## Recommendation and bound

Recommend a paced asynchronous remote-ref probe feeding a small retained signal, with a proposed
five-minute minimum probe interval. This is a design recommendation, not a new installed default
or a measured service-level promise. Use whole-branch commit identity first: the extra inventory
on an unrelated ops commit is an explicit tradeoff for avoiding subtree traversal in the idle path.

The production path must be explicit: resolve the existing destination configuration; discover
and validate repository identity/default branch with the existing API semantics; read that branch
through the fresh paced transport; publish the confirmed identity to the plan pass's cheap input.
Because `GardenSpec.cheapFingerprint` is synchronous, network work belongs in the asynchronous
plan wrapper before the outer due check, not inside `planCheapFingerprint`. Preserve the signal
across separate gardener processes, or have the parent explicitly pass it to the child; a
test-injected revision with no production producer is insufficient. Refresh configuration at the
probe cadence, including destination removal, replacement and unreadability.

Separate the latest observed identity from the last inventory identity successfully consumed.
A change must remain due until an inventory accepts that revision or a newer one. Carry the
accepted inventory's ops identity into the full fingerprint too, so same-count, same-ID record
edits reach candidates. Use the inventory's accepted pin, not a probe's earlier SHA, for editing
and landing guards. Do not bypass the generic pending-PR, filing-retry or inventory-failure holds.

Proposed bounds and outcomes:

- One probe in flight per destination and at most one new probe per five minutes, including
  failures. Coalesce duplicate due calls; reuse confirmed unchanged identity without inventory.
  A stable healthy catalog should incur no full inventory read after its initial accepted pass.
- In healthy steady operation, an ops commit is noticed by the first eligible probe, within
  five minutes plus scheduler delay, transport pacing and request duration. Candidate evaluation
  additionally waits for existing holds. There is no finite freshness guarantee during outages,
  stopped scheduling, or persistent holds.
- Keep explicit `off`, confirmed identity and unavailable outcomes. Unavailable probes retain
  the last accepted identity without confirming it fresh; record a sanitized reason and age,
  retry on the bounded cadence, and avoid a full read that starts with the same failed API.
  Independently due public work must still run with ops unavailable and `known` omitted.
- If a probe sees a change but inventory fails or reports unavailable, do not acknowledge that
  revision as consumed. Retry at the paced cadence, preserving existing generic failure holds.
  A later successful confirmation/read must wake work even after restart. No task inventory or
  private repository identifier should enter public diagnostics.

## Verification plan

These are falsifiable tests for a future runtime change; they were not implemented or claimed as
passing by this investigation. Use isolated repositories, destination configuration, private
temporary state and a controllable clock. Never run a live drain as a proof.

1. Establish a positive control: initial production-wired plan pass accepts public and ops
   catalogs. Count remote ref requests, snapshot reads, pinned record reads and candidate calls.
   Keep the daily census already satisfied and exclude pending PR/effect/retry exceptions so
   they cannot be the accidental wake source.
2. Advance several ticks inside five minutes without changes. Assert zero additional probes
   and inventory reads. Cross the probe deadline with the remote SHA unchanged: exactly one
   probe, no catalog tree/blob traversal, record/history read or candidate call. Repeat across
   process reconstruction to verify retained state, rather than a closure-only cache.
3. Through the same destination/configuration and production wrapper, advance ops main with a
   real commit editing one queued record's dependencies to an abandoned task. Keep public
   plan/credit mtimes, task count and ordered open IDs identical. After the next eligible
   probe, assert inventory reads the new pin and candidates include the affected retirement.
   This case defeats both the cheap and full-fingerprint omissions. Assert the landed inputs
   retain that accepted pin. Also test an added record as a simpler positive control.
4. Change ops main between probe and inventory. Assert the consumed revision and landing pin
   come from the accepted snapshot. Repeat due checks concurrently and verify one in-flight
   probe. An unrelated ops commit may cause one inventory read, followed by idle reuse.
5. Exercise destination absent, malformed, changed and removed; API auth/transport failure;
   unreadable checkout; and a changed ref followed by a refused inventory. Assert unavailable
   never becomes empty/off, last-good age does not reset on failure, retries remain bounded,
   and recovery reconsiders the unconsumed edit. Run independently due public work during the
   outage and assert unknown-dependency retirement remains suppressed.
6. Preserve pending PR judgments, filing backoff, inventory failure holds and daily census
   behavior using the existing gardener suites, including
   `test/gardeners/the-plan-gardener-tends-the-ops-catalog.test.ts`. Test the actual producer
   path as well as injected seams; a test that directly calls `inventoryAsync` skips the defect.
7. Remove the future signal wiring and rerun the same-count ops-only case: it must fail to
   reach the new retirement. Restore the wiring and require it to pass. Separately remove
   full-fingerprint revision sensitivity: the same case must fail after inventory. These
   counterchecks establish that both parts carry the claimed behavior.

For this report, validation is limited to checking source traces, the three required section
proofs, docs-index regeneration/check, and applicable repository ratchets/census checks. No
runtime fix, wakeup timing measurement, or live ops availability result is claimed.

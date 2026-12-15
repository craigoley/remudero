# Daily npm CPU attribution across core, console and ops

Measurement status: partial evidence. Host review reports 105 proof-install outcome rows;
the row inventory, repository split and npm CPU measurements remain unavailable here.

## Window

- UTC start, inclusive: **2026-12-14T00:00:00Z**.
- UTC end, exclusive: **2026-12-15T00:00:00Z**.
- Duration: **24 hours (86,400 seconds)**.
- Repository scope: **core, console and ops**, including workers and reviews.

This is the previous complete UTC calendar day relative to the session date, not a claim
that the ledger covers that day. The checkout has no `state/` directory: `ls -ld state`
returned `No such file or directory`. Session permissions deny reading the host's live
state. That restriction was not bypassed. No production ledger export or dependency-seed
observation was supplied. The host reviewer does report **105 `review.proof_install` rows
on December 14**, with `checkout`, `install` and `seed_key`. This is supplied aggregate
evidence, not a count independently reproduced in this session. The underlying rows were
not included in the handoff. Production evidence exists; the access restriction concerns
this session's ability to inspect it. Oldest/newest row timestamps, archive coverage and
repository coverage therefore could not be checked. Unavailable quantities are
**unmeasured**, not zero.

The host-side task record is absent from the checkout. Upstream completion and acceptance
proofs were not checked against `origin/main`; this report makes no already-satisfied claim.

## npm invocations

An exhaustive list of npm `install` and `ci` invocations is **unmeasured**. These are missing
coverage entries, not synthetic invocation rows.

The supplied count of **105 proof-install outcome rows** is not 105 npm invocations:
`install=reused` means a dependency tree was reused without a fresh install. The handoff
does not give the rows' timestamps, checkout paths, seed keys or individual outcomes, so
it cannot supply an invocation-by-invocation inventory or the three-repository split.
It would be incorrect to discard these known rows or to fabricate their contents.

| Repository | Invocation count | Run or review identifier | Lockfile SHA-256 | Reuse outcome |
| --- | --- | --- | --- | --- |
| core | Unmeasured | Unavailable | Unavailable | Unmeasured |
| console | Unmeasured | Unavailable | Unavailable | Unmeasured |
| ops | Unmeasured | Unavailable | Unavailable | Unmeasured |

Production source inspection identifies relevant evidence without establishing daily counts:

- `provisionDependencyTree` in `src/lib/worker.ts` emits `deps.reused` or `deps.installed`
  with `package`, `hash` and `node_modules`; the install producer also emits `duration_ms`.
  `defaultInstallDependencies` executes the install. Reuse avoids an install and must not
  be counted as an npm invocation.
- `recordProofInstall` in `src/lib/review.ts` emits `review.proof_install` with `checkout`,
  `install`, `seed_key`, `seed_store`, `ok`, `reason` and `wall_ms`. Its `run_id` is the
  shared literal `review-proof-install`, not an individual review identifier.
  `afterSeedPrime` maps the seed result's `installed` flag to `fresh` or `reused`;
  `npmCiRecord` records direct or fallback attempts as `npm-ci`. A prime returning
  `present` becomes `none`. These producers do not establish universal command coverage.
- `dependencySeedIdentity` in `src/lib/dependency-seeds.ts` hashes manifests, lockfile,
  runtime, npm configuration and policy together. Its generation key is not the SHA-256
  of the lockfile alone. Historical lockfile bytes or an explicit digest are needed;
  the current checkout's lockfile cannot substitute for historical inputs.

## CPU attribution

| Repository | npm CPU seconds | CPU assigned to individual runs | CPU assigned to individual reviews |
| --- | --- | --- | --- |
| core | Unmeasured | Unmeasured | Unmeasured |
| console | Unmeasured | Unmeasured | Unmeasured |
| ops | Unmeasured | Unmeasured | Unmeasured |

No raw production rows were accessible in this session for attribution. The inspected install producers record wall
durations (`duration_ms` and `wall_ms`), which cannot be converted to CPU seconds. A run's
total CPU cannot be charged entirely to npm. Attribution requires CPU scoped to an npm
process or install attempt and linked to a run or review. The generic proof-install run
identifier needs additional evidence to resolve an individual review.

## Unattributed share

**Unattributed npm CPU: unmeasured (percentage unavailable).** Neither total npm CPU nor
the portion attributable to individual runs/reviews is available. Reporting 0% or 100%
would invent a measurement.

For a measured positive denominator, calculate
`100 × (total npm CPU seconds − attributable npm CPU seconds) / total npm CPU seconds`.
Missing CPU measurements are a separate coverage gap; they cannot be silently excluded
while presenting the result as the share of all npm CPU. A measured zero denominator
would make the percentage undefined.

## Lockfile reuse

The dated `review.proof_install` ledger rows are the primary evidence for daily review
reuse. The host reviewer reports 105 such rows in this window and identifies `fresh`
and `reused` outcomes. Per-repository counts **are derivable from those rows** once their
checkout paths and outcomes are supplied. The aggregate 105 alone does not determine
any repository's count or the fresh/reused split; it is not assigned to a repository below.

| Repository | Reused count | Full-install count |
| --- | --- | --- |
| core | Unmeasured | Unmeasured |
| console | Unmeasured | Unmeasured |
| ops | Unmeasured | Unmeasured |

For a complete ledger export, retain each row's UTC timestamp, `run_id`, `checkout`,
`install`, `seed_key`, `ok`, `reason` and `wall_ms`. Resolve the repository from the
checkout's owning repository, retaining an explicit unresolved bucket when that mapping
cannot be established. Group the dated rows by repository and count `install=reused`
as reused and `install=fresh` as full installs. Report `npm-ci` attempts separately,
including their success status, and keep `none` separate from both reuse and installs.
Reconcile all outcome buckets, including unresolved repositories, to the extracted row
count; use the reviewer's 105 as a cross-check rather than a replacement for extraction.
Join worker `deps.reused` and `deps.installed` events separately without counting the
same install twice. A repeated seed key represents dependency identity, not event identity.

`registerConsumer` in `src/lib/dependency-seeds.ts` writes a registration keyed by checkout
path, containing `provisioning.method` and `provisioning.installed`. It carries no event
timestamp or individual run/review ID and overwrites that checkout's registration.
`observeDependencySeedReuse` reports retained registrations and fresh-install generations,
not a 24-hour event history. Workspace registrations can share one generation install;
registration counts cannot be equated with invocation counts. This limitation of the
retained registry does **not** apply to the timestamped proof-install ledger outcomes.

## Unmeasured fields

| Field | Reason |
| --- | --- |
| Corpus file counts for live, plain and gzip forms | No local state or authorized production export; host state access is denied. |
| Corpus timestamps, positive controls and full-window coverage | No production rows to verify each repository was observed through the window end. |
| Unread, malformed, duplicate or cold-excluded rows | The production ledger union could not be opened. |
| Every install/ci invocation, arguments, timestamp and completion status | Host review reports 105 proof-install outcome rows, but supplies no row inventory; reuse outcomes are not npm invocations. |
| Individual run/review ID and repository per invocation | No production rows or checkout-to-review mapping; proof-install ID is shared. |
| Historical lockfile SHA-256 per invocation | No historical bytes or explicit digest; seed identity hashes additional inputs. |
| npm CPU seconds, attributed CPU and unattributed CPU per repository and total | No process-scoped CPU evidence; wall durations cannot substitute. |
| Unattributed npm CPU percentage | Both numerator and denominator are unmeasured. |
| Daily reused/full-install counts and reuse percentage per repository | Dated proof-install outcomes exist in the host ledger; their checkout/outcome values are not supplied to this session. Retained seed registrations alone cannot replace them. |

Completion requires an authorized host-side export preserving the complete ledger union for
this window across all three repositories, source coverage and positive controls, plus
available seed outcomes, historical lockfile digests and npm-scoped CPU measurements.
The existing `openLedgerUnion` in `src/lib/ledger-union.ts` supports live and rotated sources
and reports unread/malformed/cold exclusions through callbacks. Its `since` filter supplies
the lower bound; rows still need an exclusive end-time filter. `auditLedgerUnion` deliberately
excludes the live file, so using it alone would not establish complete coverage. Fields still
absent from the export must remain explicitly unmeasured.

## Follow-ups

- research: Invocation inventory and run/review attribution are an evidence-availability class;
  `test/ledger-union.test.ts` and `test/ledger/a-union-stream-answers-a-stored-rotation-unopened.test.ts`
  cover reader behavior, but no test supplies this window's host rows, so no inventory can be
  reconstructed here.
- research: CPU attribution and its percentage are a missing process-metric class;
  `test/review/dependency-seeds-provisioning.test.ts` covers seed outcomes, but no existing test
  provides per-invocation npm CPU for this window.
- research: Repository reuse counts are a dated-outcome extraction class;
  `test/review/a-base-proof-tree-reuses-an-install-keyed-by-its-lockfile-instead-of-npm-ci.test.ts`
  covers reuse behavior, but no existing test supplies the unavailable dated rows and checkout
  mapping.

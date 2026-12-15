# Run-child scope grounding for W1-T15005

The ops catalog already includes `src/lib/run-child.ts`, and the post-admission review guard has merged.

## Declared scope

W1-T15005's `files:` list lives in `remudero-ops/plan/tasks.d/W1-T15005-the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.yaml`. The record is on the ops repository's `origin/main` at `af5eb9d54` and already lists `src/lib/run-child.ts`. Ops PR #1385 added the path on November 28, 2026, in merge commit `f3ba37dde`. The core repository's `origin/main` at `2762ecba43` has no W1-T15005 plan record. [Ops task record](https://github.com/craigoley/remudero-ops/blob/af5eb9d54d82c0025af9eb851d78cf84fc8dc9c9/plan/tasks.d/W1-T15005-the-fix-lane-waits-while-a-review-of-the-head-is-in-flight.yaml) · [Ops PR #1385](https://github.com/craigoley/remudero-ops/pull/1385)

## Guard at the cited head

The post-admission review guard is absent at PR #21047's historical head `9d859cda`. That commit changed `src/lib/sweep.ts` and its sweep test to deduplicate review deferrals. At that revision, `spawnRunChild` in `src/lib/run-child.ts` checked the fleet hold after acquiring a memory reservation and then continued toward writing the run spec without rechecking for an in-flight review. The PR discussion records the review failure at that head. The original saved worker patch could not be verified from the available artifacts. [Historical commit](https://github.com/craigoley/remudero/commit/9d859cda17a74474e85f7a27f8352470a1a1b8aa) · [Historical launcher](https://github.com/craigoley/remudero/blob/9d859cda17a74474e85f7a27f8352470a1a1b8aa/src/lib/run-child.ts#L995-L1028) · [Review evidence](https://github.com/craigoley/remudero/pull/21047#issuecomment-7238025575)

The guard appears in `48d8f64c50`, which edits `src/lib/run-child.ts`. Commit `d3c59d2f61` wires the callback through the detached-work host in the same file. Both changes landed through PR #21047's November 29 merge, `bf0099b7f7`, an ancestor of the inspected core `origin/main`. [Guard commit](https://github.com/craigoley/remudero/commit/48d8f64c50) · [Host wiring commit](https://github.com/craigoley/remudero/commit/d3c59d2f61) · [Core PR #21047](https://github.com/craigoley/remudero/pull/21047)

## Admission risk and recommendation

The daemon installs `createDetachedWorkHost`. For a hosted fix, the sweep passes `spawnFix` a callback that reads the live review claim for the PR's exact head. The host forwards it to `spawnRunChild`. After memory admission and before writing the run spec or spawning, the launcher calls it for `fix-dispatch` work. A live claim releases the memory reservation and returns `review-in-flight` to the sweep for deferral. The shared launcher also handles build and other detached children. [Daemon host installation](../../src/run-task.ts) · [Fix dispatch and review lookup](../../src/lib/sweep.ts) · [Child launcher](../../src/lib/run-child.ts) · [ADR 0007](../adr/0007-build-runs-outlive-the-daemon.md)

Widening scope into this shared admission path permits changes that can let a fix start after a review claims the same head during its memory wait. The fix can then push a new head before the review posts. An overbroad guard can also withhold unrelated children or leave a memory reservation charged on a deferral. This finding recommends **retire** for the original scope-addition request. The catalog already grants the path, and core main already contains the guard and its wiring.

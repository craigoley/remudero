# Compare plan and criteria history against the named refs

Compared refs: origin/main and c7c1a75278

| Snapshot | Commit read from this checkout |
| --- | --- |
| Older main checkout | `c7c1a75278787792cce6eedc233fe1f5fdb8b097` |
| Comparison point | `938afb1118dd19e4fe2cc4afa1dc3f04d17efcde` |
| Local `origin/main` snapshot | `b1b9b520d9ae8b021b55a76094200c0867f36772` |

The merge bases of `938afb1118` with the older checkout and with
`origin/main` are `c7c1a75278` and `938afb1118`, respectively. The older
checkout is 44 commits behind the comparison point. The comparison point is
461 commits behind the measured `origin/main`. The report worktree was four
commits behind that snapshot, with identical trees in the paths counted below.

## Plan and criteria changes

The counts cover `MASTER-PLAN.md`, `plan/`, the acceptance-author workflow
and script, `doctrine/writing-proofs-and-acceptance-criteria/`,
`src/lib/main-repair-acceptance.ts`, and `criteria.yaml` fixtures under
`test/`. They count paths with a net difference between the endpoints.

| Range | Changed paths | Relevant commits |
| --- | --- | --- |
| `c7c1a75278..938afb1118` | 9. `MASTER-PLAN.md`, four proposals, two feedback records, one note, and one task shard. | `8e5c70061e` (#22829) refreshed the master plan and proposals P52, P78, P88, and P93. `c253449685` (#22807) updated the CI judge and feedback summary cost records. `c65feff46c` (#22827) added `plan/notes/w1-t13862-rebuild-credit-seam.md`. `3bfb1d7213` (#22830) appended measurement and design notes to the W1-T13904 shard. |
| `938afb1118..b1b9b520d9` | 47. `MASTER-PLAN.md`, 44 paths under `plan/`, `scripts/acceptance-author-gate.mjs`, and `test/fixtures/golden-verdicts/knowledge-retire/criteria.yaml`. | `170858bb55` (#22983) was the latest master-plan edit in the range. `91736cbad2` (#23330) was the latest plan edit. `c2ec7add01` (#23092) corrected the W1-T10332 design wording about signals and timeout errors. `45f7ba7d9e` (#23095) changed acceptance-author scope resolution. `664dfdfaa4` (#23296) updated the golden fixture's retirement subject and proof. |
| `c7c1a75278..b1b9b520d9` | 53. The two ranges share three changed paths. | The shared paths are listed in the rebase assessment below. |

P78's edit recorded examples of stale or unresolved proofs. The older range
has zero net changes to the counted acceptance-author paths, doctrine, main
repair acceptance module, or criteria fixtures. The newer range also changed
`plan/tasks.yaml` and the W1-T10976 shard. The acceptance-author workflow,
doctrine, and main-repair acceptance module have identical endpoint content
across all three snapshots.

## Assessment: rebase conflict and landed-work findings

Moving from the older checkout through `938afb1118` to the measured
`origin/main` follows a single ancestry line. Both historical commits are
already in that history. Commit `938afb1118` itself (#22838) refreshed only
`test/fixtures/review-replay/sample.ndjson`, which main refreshed again,
most recently in `5bf55b5ba9` (#23318).

A separate patch based on either older snapshot could conflict if it edits
the same lines as upstream. Intersecting the new-side lines of the first
range with the old-side lines of the second range in zero-context diffs
shows 539 shared lines in
`plan/feedback/evidence-coverage-ci-judge-cost.yaml` and 316 in
`plan/feedback/evidence-coverage-feedback-summary-cost.yaml`.
`MASTER-PLAN.md` changed in both ranges, with zero shared lines by that
measure. A patch based on `938afb1118` that touches the gate script or the
golden criteria fixture would also overlap later edits at the file level.
The intended patch's head or diff would be needed to assess a specific
conflict.

Two related changes are present in the measured main tree. `45f7ba7d9e`
made the acceptance author gate judge ops commit trailers by their declared
files. `4dc7120123` (#23128) made the task linter refuse unguarded unit-test
invariants at filing and reject guard-only source tasks. P78 still reads
`status: open`, and its recorded `non-regression` grep has no match in
`src/lib/review.ts` at that snapshot. One incident P78 cites did land
separately. `5c7ea460bb` (#22954) carries the W1-T17161 dependency fix, and
`2706e196b2` (#23076) records that outcome in
`plan/recon/W1-T17161-dependency-alerts.md`.

The comparison identifies landed changes in the relevant area. The available
description gives no commit, branch, PR, or patch for the intended follow-up,
so its exact equivalence to those changes is unverified.

## Reproduce the comparison

Substitute the other endpoint pairs from the table to repeat the path
comparison. Use `git log --oneline <older>..<newer> --` with the same path
arguments to show the commits that touched those paths.

```sh
git rev-list --left-right --count c7c1a75278...938afb1118
git rev-list --left-right --count 938afb1118...b1b9b520d9
git diff --name-status 938afb1118 b1b9b520d9 -- MASTER-PLAN.md plan/ \
  .github/workflows/acceptance-author-gate.yml scripts/acceptance-author-gate.mjs \
  doctrine/writing-proofs-and-acceptance-criteria/ src/lib/main-repair-acceptance.ts \
  ':(glob)test/**/criteria.yaml'
```

# W1-T16641 authoritative task record

Authoritative record: `craigoley/remudero-ops`, in the pinned task shard below.

Inspected source: the existing local ops checkout at
`/home/node/Remudero/repos/remudero-ops`, cached `origin/main` commit
`d0b431a9b4bda1f00a7488535a2e4bfadf249170`, read with `git show` on
December 23, 2026.

Record path:
`plan/tasks.d/W1-T16641-map-where-satellite-plan-reads-resolve-against-the-core-catalog-and-reco.yaml`

Record blob: `f09165d2211017358bbb8d460e6f26a21a5140d6`.
The pinned file declares `- id: W1-T16641` on its first line. The catalog's
`CLAUDE.md`, inspected before the records and again at this commit, identifies
its `plan/` as the home of task contracts. This establishes the source of the
contract independently of implementation history.

## Documentation scope

Title (verbatim):

> Map where satellite plan reads resolve against the core catalog and record the map in docs

The acceptance criteria below capture the documentation scope: a map in
`docs/satellite-core-catalog-map.md` covering core-catalog resolution and its
plan read caller, review-side satellite detection, the dependency-edge test,
and the worker's node_modules source outside the plan-read path. Only the
record's title and acceptance criteria are reproduced here; other contract
fields remain private. The scope is taken from the record, not inferred from
implementation or P25 history.

Acceptance criteria (verbatim):

```yaml
  acceptance:
    - claim: The map names the core-catalog resolution function codeCatalogHolds and the plan read path that calls it
      proof: "grep: \\bcodeCatalogHolds\\b in docs/satellite-core-catalog-map.md"
    - claim: The map names the review-side satellite target detection so a reader can see where the satellite branch is chosen
      proof: "grep: \\bsatelliteTarget\\b in docs/satellite-core-catalog-map.md"
    - claim: The map cites the merged test that pins the satellite core-record dependency edge
      proof: "grep: a-satellite-plans-core-records-resolve-their-dependencies-in-the-core-catalog in docs/satellite-core-catalog-map.md"
    - claim: The map names the worker-side satellite node_modules source as outside the plan-read path
      proof: "grep: \\bsatelliteNodeModulesSource\\b in docs/satellite-core-catalog-map.md"
```

The YAML spelling, including doubled backslashes in proof strings, is preserved
from the source rather than normalized or repaired.

## Verification and limits

The source was retrieved directly using the immutable ref and exact path above;
`git rev-parse <ref>:<path>` returned the recorded blob. The same catalog
snapshot also contained the separate W1-T18257 declaration as an access control
check for the intended catalog.

Before this report was written, its path was absent from public cached
`origin/main` (`60441660f9fb9981906a1905b2c2684753309349`), so neither of this
task's report proofs passed there. The checkout HEAD was
`0aab23463f60754ecc4b30101460eb04e0091f56`, one commit behind that cached ref.
The existing `docs/satellite-core-catalog-map.md` was present on that ref,
providing a positive control for the public docs tree read.

Public commit `19ecc55fb5ce264b781d4b0222e783ecd7927935` was separately inspected:
it carries `Remudero-Task: W1-T16641` and adds the map and its docs-index entry.
That history corroborates an implementation artifact; it does not supply the
authoritative contract or establish GitHub API merge state.

The record, title and acceptance criteria are confirmed at the pinned ops
snapshot. Live remote freshness and API-confirmed PR merge state were not
verified; this report makes no claim about either or about later catalog edits.

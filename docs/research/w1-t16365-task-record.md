# W1-T16365 task-record retrieval

W1-T16365 authoritative task record: `craigoley/remudero-ops`,
`plan/tasks.d/w1-t16365-selector-shadow-miss.yaml`, at commit
`b50c6ee4f5664a9066cc49ae166829e2300d81d8`.
The [pinned catalog record](https://github.com/craigoley/remudero-ops/blob/b50c6ee4f5664a9066cc49ae166829e2300d81d8/plan/tasks.d/w1-t16365-selector-shadow-miss.yaml)
is in the private ops repository; access requires repository permission.
Retrieval succeeded from the sibling checkout with:

```sh
git -C /home/node/Remudero/repos/remudero-ops show b50c6ee4f5664a9066cc49ae166829e2300d81d8:plan/tasks.d/w1-t16365-selector-shadow-miss.yaml
```

## Acceptance criteria

acceptance criteria provenance: the following block is copied verbatim from the
`acceptance` section of that pinned record, including indentation, proof strings,
and the guard kind. These are sourced criteria, not inferred requirements.

```yaml
  acceptance:
    - claim: "the selector includes the recorded missed suite for every recorded edge, with a regression test that calls the selector"
      proof: "unit test: W1-T16365: the selector structurally covers every recorded edge"
    - claim: "invariant:selector-keeps-its-selections — a suite the selector selected for a changed path before the repair is still selected for that path after it"
      proof: "unit test: W1-T16365: the structural rule still selects every suite the selector selected before"
      kind: guard
```

## Code and test clues

The following observations come from the core repository at
`cda9c3e3342ed2827b1ec5fc3428034f957605bc`, the inspected HEAD and cached
`origin/main`. They identify implementation evidence; they do not supply or amend
the acceptance criteria above.

- `src/lib/affected-suites.ts:1206` introduces the W1-T16365 comment, followed by
  the `daemonLoopSyncSpawn` suite, its edge list, and its selection condition.
- `test/ci/suites/affected-suites-selects-no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts:65`
  names the first proof's test and calls `selectAffectedSuites` for each recorded
  edge. Line 75 names the preservation test, which compares selections with and
  without the target suite in the input corpus. Reading these tests establishes
  their presence and shape, not a passing test result.
- `git show baf7212c70d14207f4303883c7b8c600cf431887` shows changes to the selector
  and that test file, a `Remudero-Task: W1-T16365` trailer, and a reference to
  PR #22394. This is local commit evidence, not independent GitHub API confirmation
  of the PR's merge state.

The task record was retrieved successfully. Remote freshness, hosted checks, and
GitHub API merge state were not measured for this report; no conclusion about
those is needed to preserve the pinned criteria.

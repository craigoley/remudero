# W1-T16415 filed acceptance

LOCATED-AT: `craigoley/remudero-ops`, `plan/tasks.d/w1-t16415-selector-shadow-miss.yaml`, commit `67464ffbd57268fa8d876e9418f603911928ee5e` (first filing found by `git log --all -S 'id: W1-T16415' -- plan/tasks.yaml plan/tasks.d/`). Read back at pinned commit `4eefcf3da3c57fbd474a0e5d8b64317321aa09ab`; ops read outcome: `ok` from the available local catalog checkout.

The acceptance block is unchanged between those two commits. Both were read with
`git show` in `/home/node/Remudero/repos/remudero-ops`. The public checkout's
`git log --all -S W1-T16415 -- plan/tasks.yaml plan/tasks.d/` returned no filing;
the same history search in the ops checkout found the filing above. The pinned
ops tree contains the exact `id: W1-T16415` in that shard, confirming the search
covered a corpus that contains the record. This establishes a filed record,
not its PR merge state or remote freshness. The run ledger was not read: its
host state directory is denied to this worker. Recovery rests on git history.

FILED-ACCEPTANCE: verbatim YAML block from the located record:

```yaml
  acceptance:
    - claim: "the selector includes the recorded missed suite for every recorded edge, with a regression test that calls the selector"
      proof: "unit test: W1-T16415: the selector structurally covers every recorded edge"
    - claim: "invariant:selector-keeps-its-selections — a suite the selector selected for a changed path before the repair is still selected for that path after it"
      proof: "unit test: W1-T16415: the structural rule still selects every suite the selector selected before"
      kind: guard
```

## Mapping the filed criteria to the existing tests

Inspected code commit: `70f6c619a1918393df88422552dbe12fdb4747fd`, equal to
cached `origin/main` (behind count: 0). Both tests are in
`test/ci/suites/affected-suites-selects-no-daemon-loop-path-calls-the-synchronous-worktree-git-leaf.test.ts`.

- Criterion 1 maps to `W1-T16415: the selector structurally covers every recorded edge`
  at line 56. It calls `selectAffectedSuites` at line 60 for the six recorded
  edge groups and their individual paths, plus an isolated source and the walker.
  Lines 63–66 assert the missed census suite is selected in `suites`, `narrow`,
  and `impact`, without a full-run fallback; line 68 checks an unrelated test.
- Criterion 2 (guard) maps to `W1-T16415: the structural rule still selects every suite the selector selected before`
  at line 71. Lines 78–79 call the selector with fixtures representing the prior
  contribution and the repaired rule. Lines 80–85 assert full-run parity and
  retention of the prior fixture's selections across all three selection arms.
  This is the existing fixture-based regression, not an execution of a historical
  selector binary or a measurement of every production input.

## Verification

Both complete proof titles resolve via `grep -rlF -- '<title>' test/` to the file
above. After verifying that file exists, ran:

```sh
node --test --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/suites/affected-suites-selects-no-daemon-loop-path-calls-the-synchronous-worktree-git-leaf.test.ts
```

Result: 2 tests, 2 passed, 0 failed, exit 0 at the inspected code commit.
The requested report was absent from cached `origin/main` before this change;
the existing structural tests alone did not satisfy the report task.

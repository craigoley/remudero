# W1-T16179 task record provenance

W1-T16179 was filed in the ops catalog, where it remains under its original ID.

verdict: found-in-history

The deciding commit is `a56eabfe802057210fd2baa581bbbeef0cc091dd` in the ops catalog.
It marked the record merged at
`plan/tasks.d/W1-T16179-a-healed-reviewer-tree-removed-from-disk-is-rebuilt-before-a-review-borrows-it.yaml`.
The shard was added by `dc9307fc39b1b022706d58449454907c8e4a075e` and edited by
`1b822b8aeab96621025540a64eb9d928adc5a847`. The last edit was the status change in
the deciding commit. The shard at the catalog's locally tracked `origin/main`
(`c0389be3ec85b095fbb2b167d0285a8a8901a54e`) has the same blob as that commit.
GitHub independently records the implementation PR as merged and its body carries
the `Remudero-Task: W1-T16179` trailer. [Public PR #21848](https://github.com/craigoley/remudero/pull/21848)

## Git searches

The searches covered local refs in the public checkout and the separate ops catalog.
In the public checkout, `git grep -n -F 'W1-T16179' <ref> -- plan/` found no occurrence
at HEAD (`74686167e2b7a78e24ac0eeecb620efa84b2d427`) or at the locally tracked
`origin/main` snapshot (`6ec7d49e7948ef59b0865d25ce4ff963cbba36f6`, three commits
ahead). The same trees contained the W1-T6153 shard as a positive control.

- `git log --all --full-history --name-status -S 'W1-T16179' -- plan/` returned no
  public plan change. The equivalent W1-T11114 search under `plan/tasks.d/` found
  its move to the ops catalog at `5c0bd3abbb27be2f4b9c720ceefa40462060d133`.
  `git log --all --full-history --name-status -S 'W1-T16179'` found public references
  outside the plan, including the test's addition in `e70e360441b152d9a57f56d69e097465df9aa024`.
  In the ops catalog, the plan-scoped search found the original filing and later
  references.
- `git log --follow --name-status origin/main -- <shard>` traced the catalog path
  above through its filing, edit and status change. `git diff <commit>^ <commit>
  -- <shard>` confirmed that the deciding commit changed the status to merged.
  `git rev-parse <ref>:<shard>` confirmed the same blob at that commit and at the
  catalog snapshot.
- `git log --all --full-history --name-status -G 'healed reviewer tree removed from disk'
  -- plan/tasks.d/` returned no public match and found only the catalog filing
  and its branch precursor, both under W1-T16179. The subject search
  `git log --all -i --grep='renumber.*W1-T16179\|W1-T16179.*renumber\|retir.*W1-T16179\|W1-T16179.*retir'`
  returned no matches in either repository. The broader `git log --all -i --grep=renumber -3`
  found other renumbers in both histories. The shard history and retained blob
  establish that the original ID is still the record's ID.

## Criterion citation

criterion 3: backed

The catalog shard's third acceptance proof is a grep for `W1-T16179 criterion 3`.
Running that proof with `grep -arn` matched line 109 of the
[reviewer-tree test](../../test/review/a-healed-reviewer-tree-removed-from-disk-is-rebuilt-before-a-review-borrows-it.test.ts).
The test checks that the worktree is clean, that `HEAD^1` matches the fixture's
`origin/main`, and that a second lookup returns the same tree with no additional cut.

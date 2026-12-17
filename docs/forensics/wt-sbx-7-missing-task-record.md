# Origin of `wt-sbx-7`

The tracked Remudero plan has no `wt-sbx-7` task. Close the missing-record follow-up because the ID belongs to a generated sandbox subject.

## Plan search

At `f52a38c23bfff5e93c068772fa4d2c98dc01f4fe` (both `HEAD` and local `origin/main`), neither search returned a match.

```sh
git grep -n -F -e wt-sbx-7 HEAD -- plan/tasks.yaml plan/tasks.d/
git ls-tree -r --name-only HEAD -- plan/tasks.d/ | rg 'wt-sbx-7'
```

As positive controls, the content search found `W1-T3` in `plan/tasks.yaml` and `W1-T10920` in `plan/tasks.d/`. The filename search also found the `W1-T10920` shard.

## Sandbox run

On November 17, 2026, `wt-sbx-7-1794910146438` ran in `remudero-sandbox` as arm B of the `rules` wipe-test pair `WIPETEST-1794909955959`. Grepping the supplied 160-row ledger extract for that run ID found the `wipetest.pair` row that identifies arm B and the `worktree.add` row for branch `run-wt-sbx-7-1794910146438`. The `report.followups` row at `2026-11-17T10:11:06.103Z` records the missing-shard question and gives head `fb4719990f77ca29f13f9a3689ba9291fb830e22`, the same SHA recorded as the worktree base.

`git log -1` in the sandbox repository resolves that SHA to the October 7 Node pin commit. The tracked plan at that commit lists `SBX-T1`, `SBX-T2`, and `SBX-T3` in `plan/tasks.yaml` and has no `plan/tasks.d/` shard. The local sandbox checkout still has an untracked `plan/tasks.d/wt-sbx-7.yaml` whose `origin` identifies it as a synthetic wipe-test cadence subject generated from the learnings index.

In the November 17 core source at `044ffd34fc7bd7e2121a72c37cf0ae8757f7bbfc`, the wipe-test cadence in [`src/run-task.ts`](../../src/run-task.ts) passes its sequence number to `generateSandboxTask`. That function in [`src/lib/wipe-test.ts`](../../src/lib/wipe-test.ts) emits `wt-sbx-${seq}`, which gives `wt-sbx-7` at sequence 7. `runWipeTestPair` writes the generated subject as a local plan shard before dispatch and passes the subject ID to each arm. The run and branch names reuse that ID. The follow-up arose from looking for a generated dispatch record in a tracked plan, so filing a persistent task record would misclassify the sandbox subject.

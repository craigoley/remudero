# W1-T15484 fix-round scope acceptance record

The W1-T15484 record is present at the locally tracked `remudero-ops`
`origin/main`, commit `857f9a5552d3c350466ff4dd09343414526d4e00`
(December 16, 2026). This was also the newest commit returned by
`git log --all -1` in that catalog. The record's path is
`plan/tasks.d/W1-T15484-a-needs-scope-for-an-unedited-path-is-judged-on-the-request.yaml`
and its blob is `c66fd3746ab5bfe4e9ca20e4d0ea4e7413026eba`.

## Git evidence

From the public Remudero worktree at
`716f5baecf026a634a3f56c281b90620a69385c6`, both commands exited 0
with empty output.

```sh
git log --all -S'T15484' --oneline -- plan/
git log --all --oneline -- 'plan/tasks.d/*T15484*'
```

An exact-path blob lookup using `git for-each-ref` and
`git cat-file --batch-check` found the W1-T15484 shard at zero of 10,540 local
public refs. The same lookup found the W1-T13865 shard at 2,450 of those refs,
and the corresponding W1-T13865 string and path history searches both returned
commits. These searches cover the locally available public history.

In the ops catalog, `git ls-tree -r origin/main -- 'plan/tasks.d/'` returned
the W1-T15484 path and blob above. The catalog's mainline path history shows
the filing and later status change.

```text
$ git log origin/main --oneline -- 'plan/tasks.d/*T15484*'
3432c670c chore(plan): reconcile credited task statuses (#3643)
6fefed666 chore(plan): file W1-T15484 scope ask for an unedited path is judged on the request (#2121)
```

`git diff 3432c670c^ 3432c670c -- 'plan/tasks.d/*T15484*'` showed the single
status change from `queued` to `merged`. The blob at that commit matches the
blob at the catalog snapshot, which was read with `git show origin/main:<path>`.

## Recovered acceptance criteria

1. When a fix round reports `NEEDS_SCOPE` and its diff touched none of the
   requested paths, open one reviewed scope-amendment PR for exactly those paths.
   The round stands down awaiting the amendment's merge and writes no
   `fix.commit_refused`. [Criterion 1 test](../../test/fix-lane/a-needs-scope-for-an-unedited-path-is-judged-on-the-request.test.ts#L135)
2. Apply the same eligibility rules to untouched paths. Invalid, plan, test,
   instrument, and already-declared paths are refused. The filed criterion also
   covers new paths that require a successor task record. An eligible path
   joins the task's declared files only after the reviewed amendment PR merges.
   [Criterion 2 test](../../test/fix-lane/a-needs-scope-for-an-unedited-path-is-judged-on-the-request.test.ts#L172) ·
   [Successor-record handling](../../src/cli/commands/fix.ts#L7368)
3. A mixed request drops the untouched paths and amends the touched ones.
   A build-kind request for an untouched path still gets `path-not-changed`.
   An identical repeat of an untouched-path request resumes the existing
   amendment without opening another PR or escalating. [Criterion 3 test](../../test/fix-lane/a-needs-scope-for-an-unedited-path-is-judged-on-the-request.test.ts#L194)
4. The verbatim test title is “W1-T15484 criterion 4: judging on the request skips only the changed-path check”.
   In other words, a fix scope amendment judged on the request skips only the changed-path check.
   Every other `requestScopeAmendment` check still applies, and the amendment
   lands only through its reviewed PR. [Criterion 4 test](../../test/fix-lane/a-needs-scope-for-an-unedited-path-is-judged-on-the-request.test.ts#L216)

## Implementation already present

Public commit `b4dfdea849f8b08f096ff7e0f04717a220e6aaf8` introduced this
behavior. In `fix.ts`, the round reads the worker's Git status and any commits
since the round began, then compares those paths to the `NEEDS_SCOPE` request.
When the intersection is empty, it sets `judged_on_request`, which
`amendScope` sends as `mode: "judged-on-request"` to the amendment writer.
[`fix.ts` path selection](../../src/cli/commands/fix.ts#L7322) ·
[`fix.ts` request construction](../../src/cli/commands/fix.ts#L3463) ·
[Public PR #21949](https://github.com/craigoley/remudero/pull/21949)

In `proof-amendment.ts`, `prepareScopeRequest` bypasses the
`changedPaths.includes(path)` guard only when that mode is set and the request
is a fix-kind request. Path validation, request identity, and the reviewed
amendment workflow still apply. [`proof-amendment.ts`](../../src/lib/proof-amendment.ts#L683)

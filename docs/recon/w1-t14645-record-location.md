# W1-T14645 task record location

W1-T14645 has no task record in the inspected `origin/main` catalog or in base
`36cda909`. The missing record and the intentional search exclusion are separate facts.

## Inspected revisions

Checked on 2026-12-15 against the available local remote-tracking ref:

```text
git rev-parse HEAD origin/main
91b4b50d7a5b5dff33ad24a32e3450da107c13f5
ccfea26da2422336dddaf270b573f09fc9c232b6

git rev-list --left-right --count HEAD...origin/main
0  1
```

The worktree is one commit behind that `origin/main`. These findings describe the
named snapshot; they do not assert that a live GitHub fetch succeeded.

## Catalog lookup

The following commands read tracked Git trees, independently of `.rgignore`:

```sh
git ls-tree origin/main plan/tasks.d/
git ls-tree -r --name-only origin/main -- plan/tasks.d/
git grep -n -e W1-T14645 -e w1-t14645 origin/main -- plan/tasks.yaml plan/tasks.d/
git grep -n -e W1-T14645 -e w1-t14645 origin/main -- . ':!docs/docs-index.json'
```

The tree listing contains 5,350 catalog paths, with no filename containing either
form of the target ID. The catalog-scoped `git grep` produces no output and exits
1: the W1-T14645 shard is **absent**, rather than hidden at an unknown slug.
As a positive control, this lookup returns a real record at both inspected catalog
revisions:

```sh
git grep -n 'id: W1-T2631' origin/main -- plan/tasks.d/
git grep -n 'id: W1-T2631' 36cda909 -- plan/tasks.d/
```

The repository-wide lookup finds the target only in
`test/a-worktree-search-skips-the-task-catalog-unless-named.test.ts`: its comment,
lowercase fixture needle, and four test titles. Those references are test evidence,
not a task record. The normal shard convention is
`plan/tasks.d/<id>-<slug>.yaml`; the slug is not recoverable from the id alone.
List the tree or search the explicitly named catalog rather than guessing a slug.

## Base and worktree

```sh
git merge-base --is-ancestor 36cda909 origin/main
git ls-tree -r --name-only 36cda909 -- plan/tasks.d/
git grep -n -e W1-T14645 -e w1-t14645 36cda909 -- plan/tasks.yaml plan/tasks.d/
git grep -n -e W1-T14645 -e w1-t14645 HEAD -- plan/tasks.yaml plan/tasks.d/
```

The ancestry command exits 0: `36cda909` **is an ancestor** of `origin/main`.
Its catalog lists 5,411 paths, none naming the target; its catalog grep exits 1
with no output. Thus that base **does not carry the shard**. The HEAD catalog grep
also exits 1 with no output. This worktree's missing record is consistent with
both the base and the inspected upstream snapshot; the evidence does not establish
when or why the record originally became absent.

## Intentional search behavior

`git show origin/main:.rgignore` confirms the intentional `/plan/tasks.d/`
exclusion, whose comments explain that root recursive searches skip thousands of
catalog records while explicitly naming the directory or shard still searches it.
A root-wide `rg` therefore misses a shard by design; it cannot establish absence.
An explicit `rg 'W1-T14645|w1-t14645' plan/tasks.d/` reads that catalog, and
`git grep` reads the tracked snapshot without applying `.rgignore`.

The test file was added by commit
`38990dd54d8872d951d1927b2e47cc5cc8fd61a6` on 2026-11-25, referencing PR #20842.
The provenance command was:

```sh
git log --diff-filter=A --format='%H %aI %s%n%b' origin/main -- test/a-worktree-search-skips-the-task-catalog-unless-named.test.ts
```

Its criterion 1 tests require a root search to omit the catalog with `.rgignore`
and find it without that rule. Its criterion 2 tests prove named directory/shard
searches and `git grep` still find matches. All four tests passed without skips
in this worktree. The parenthetical `origin/main` in the historical test title
labels its no-ignore fixture; the inspected upstream now has `.rgignore`.

## Remedy

The remedy for a silently missing record is the absence-marker task filed with
this proposal: emit `task_record.absent`, identifying the task and the resolver
that failed. This note does not implement that marker or depend on the retired
task that once owned the same defect. Removing the intentional `.rgignore` rule
would not restore a record absent from the tracked catalog.

# Follow-up: location of W1-T13590's task record

Task: Record where W1-T13590's task record lives on origin/main, or that it is absent from every ref.

Files in scope: docs/forensics/followup-w1-t13590-task-record.md

## Acceptance criteria

(a) The findings note names the origin/main path and blob SHA of W1-T13590's task record, or records that the record is absent from every ref.
(b) The findings note records the origin/main ref search it performed.

## Finding

W1-T13590's task record **exists**. It is on `origin/main` of the private ops catalog, not of this repository:

- Path: `plan/tasks.d/W1-T13590-flow-awaiting-ci-checks-pending-24m-60m-ceiling.yaml`
- Blob SHA: `3e05f304ce2a807cb00e940c30060e8616ddb5d6`
- Catalog commit read: `6c6e1fa7a8607ff950abb0b1713d4be7d8a53e45`
- The shard's `id:` is `W1-T13590`, and its `status:` is `merged`.

The record is **absent from this repository**: no branch on its `origin` holds it. That is expected for a task
filed in the ops catalog, and it is not a sign that the record was lost or never filed.

The task itself is finished. Its change merged to this repository's `main` as `ab945194a4` (#21809), whose
commit carries the `Remudero-Task: W1-T13590` trailer.

## origin/main ref search performed

Both repositories were fetched on 2026-12-16 before the search.

This repository, with `origin/main` at `81bfe1c27603f47c3fa14a395748a2904b397af6` (equal to
`git ls-remote origin refs/heads/main` at the time):

1. Path search of `plan/` on every remote-tracking branch, including `origin/main`:
   `git ls-tree -r --name-only <ref> -- plan | grep W1-T13590`
   Result: no match on any of the 85 refs searched. As a control, 80 of them list other `plan/tasks.d/W1-T…`
   shards, so the search did read task records.
2. Content search of `origin/main` for the record's own id line:
   `git grep -c 'id: W1-T13590' origin/main -- plan`
   Result: no match.

The ops catalog, with `origin/main` at `6c6e1fa7a8607ff950abb0b1713d4be7d8a53e45`:

3. Path search of its `origin/main`:
   `git ls-tree origin/main plan/tasks.d/ | grep W1-T13590`
   Result: one match, the path and blob SHA above.

## Why the first search missed it

A worker's checkout holds this repository only. An earlier version of this note searched that checkout's local
refs and concluded that the record was absent. The ops catalog is private, and the worker could not read it, so
the search could not have found the record. A search of this repository alone cannot show that a task has no
record.

## Outcome

No task record was created or edited. Nothing needs to be re-filed.

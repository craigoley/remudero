# Follow-up: location of W1-T13590's task record

Task: Record where W1-T13590's task record lives on origin/main, or that it is absent from every ref.

Files in scope: docs/forensics/followup-w1-t13590-task-record.md

## Acceptance criteria

(a) The findings note names the origin/main path and blob SHA of W1-T13590's task record, or records that the record is absent from every ref.
(b) The findings note records the origin/main ref search it performed.

## Finding

W1-T13590's task record is **absent from origin/main**. No origin/main path or blob SHA exists to report.

Because the record is not on origin/main, the search below was extended to the other local refs. It found no task-record path for W1-T13590 in any ref searched. The record is therefore recorded as absent from every ref that was searched. This is a local-ref result; see the limits section.

## origin/main ref search performed

Local `origin/main` resolved to `a722a3aa759863b6fb6cdd1b089ce2c44ecf163f`.

1. Path search of the origin/main tree for `13590`:
   `git ls-tree -r --name-only origin/main | grep -i 13590`
   Result: no matching path.
2. Plan-tree content search of origin/main for the task ID:
   `git grep -c -I -E 'W1-T13590|13590' origin/main -- plan`
   Result: no match in `plan/tasks.yaml` or `plan/tasks.d/`.
3. Task-record file listing of origin/main:
   `git ls-tree origin/main -- plan/tasks.yaml plan/tasks.d`
   Result: `plan/tasks.yaml` (blob `4f7b11c7c694a482e077db0e692abc5874cf6611`) and the `plan/tasks.d` tree were present; neither contains the task ID.
4. Path search of every local ref tree (`refs/remotes`, `refs/heads`, `refs/rmd-dispatch`, `refs/tags`):
   `git ls-tree -r --name-only <ref> | grep 13590` for each ref.
   Result: no path hit in any ref.
5. History search across all refs:
   `git log --all --oneline -S 'W1-T13590' -- plan`
   Result: three commits mention the ID in plan-related history, none of which adds a task record file. They are `ab945194a4` and `4196108a8c` (both touch `src/lib/sweep.ts` and a sweep test, not `plan/`) and `3e060afa71` (touches two other task records). The `-S` hits are references, not a record.
6. Named-ref check: local `refs/rmd-dispatch/W1-T13590` exists and has an empty tree, so it holds no task record.

## Limits of this finding

- The remote was queried with `git ls-remote origin refs/heads/main`, which returned `bc4ad8a62236b9982a27ce02a5a17c44940fcc81`. This differs from local `origin/main` (`a722a3aa…`). The remote tree was not enumerated, so the absence claim covers local refs only and does not cover the newer remote `main`.
- The search used local refs, not a fresh fetch. Fetching was not done, so refs were not moved.

## Escalation

Per the task design, no task record was created or edited. The record is absent from origin/main and from the searched local refs. The operator should decide whether the record was never filed, lives on a remote ref newer than the local fetch, or should be re-filed from the operator checkout.

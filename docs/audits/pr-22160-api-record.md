# PR #22160 API task and merge record

PR #22160's stored GitHub body supplies the public W1-T15144 task record; its API merge fields establish the merge.

## Recorded fields

```text
fetched_at: 2026-12-19T02:52:29Z
endpoint: repos/craigoley/remudero/pulls/22160
merged: true
merged_at: 2026-12-13T10:51:25Z
merge_commit_sha: 769ffb5f48a9a45d21db6cfde457966fa1d1c540
head_ref: run-W1-T15144-1797153463543
base_ref: main
body_sha256: 1cf0afa2d211b312d726b1d4774e228e0aef054eeba219029666ebb8a1683a35
remudero_task_in_stored_body: yes
acceptance_block_in_stored_body: yes
merge_commit_trailer: Remudero-Task: W1-T15144
task_record_authoritative: yes; the API's exact stored body supplies the task description and Acceptance criteria with executable grep proof labels, explicitly associated with W1-T15144 by its trailer and independently by head.ref.
merge_evidence_authoritative: yes; the PR API reports merged=true, merged_at and merge_commit_sha; the named commit is an ancestor of local origin/main and carries the same task trailer.
ledger_step: verdict.merged
ledger_window_days: 365
ledger_rows_considered: 1
```

## API and stored body

Read the [PR API endpoint](https://api.github.com/repos/craigoley/remudero/pulls/22160)
through the connected GitHub fetch tool. The decoded response's `body` string below
is retained verbatim, including blank lines and its final LF. Its UTF-8 encoding is
519 bytes. The SHA-256 above hashes those bytes alone, excluding the code fences,
without trimming, newline conversion or JSON escaping.

```markdown
Trace the plan-task-move offer path to its last-good record and record each ceiling it enforces

## Decisions

- Keep private task fields host-side.

Acceptance:
- the note traces the plan-task-move offer path to the last-good record it reads | grep: last-good in docs/recon/plan-task-move-offer-ceilings.md
- the note states, for the plan-task-move offer path, whether it enforces each ceiling it defines or inherits | grep: ceiling enforcement in docs/recon/plan-task-move-offer-ceilings.md

Remudero-Task: W1-T15144
```

The anchored `Remudero-Task:` line identifies W1-T15144, and the stored
`Acceptance:` block contains two criteria with `grep:` proofs. This establishes
the public task description and acceptance record, not recovery of the original
private host-side catalog. The proof labels are recorded here; this audit does not
claim they were executed or independently establish the underlying implementation.

The earlier [W1-T15144 search](w1-t15144-authoritative-record.md) explicitly
excluded GitHub API inspection and made no independent merge claim. This API
observation supplies that previously uninspected evidence without changing the
earlier search's historical scope.

## Merge commit verification

Read the API-named commit directly from this checkout:

```sh
git show -s --format=fuller 769ffb5f48a9a45d21db6cfde457966fa1d1c540
git merge-base --is-ancestor 769ffb5f48a9a45d21db6cfde457966fa1d1c540 origin/main
```

The commit message contains `Remudero-Task: W1-T15144`; the ancestor check exited
0. HEAD was `2b902974be0d41b503689b773abfdda6fbec070e`, three commits behind local
`origin/main` at `9ea921d8a1cc9c6670ef6c4b312e6267627f0f03`. No fetch was performed,
so this ancestry observation is bounded to that local ref. The merge verdict
comes from the PR API, not a commit subject or ledger credit.

## Supplied ledger context

Counted the nonempty JSON rows in the supplied bounded ledger extract and checked
its coverage summary. Its single row is `verdict.merged` for W1-T15144 and PR
#22160, stamped `2026-12-13T11:23:31.735Z`, with source `sweep.credit_backfill`.
It corroborates the association; it does not establish the API merge verdict or
recover acceptance criteria.

The supplied window is `2025-12-19T02:45:50.611Z` inclusive through
`2026-12-19T02:45:50.611Z` exclusive. Coverage reports 1 live source, 0 plain
archives and 467 gzip archives read, with 2 unread archives. The newest supplied
row is the timestamp above. The count is exactly the supplied rows considered,
not a claim of complete host ledger coverage; the original extract and summary
remain uncommitted.

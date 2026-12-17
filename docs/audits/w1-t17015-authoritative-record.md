# W1-T17015 authoritative record search

authoritative-record-verdict: FOUND `craigoley/remudero-ops@24f75f9da5ad46646901f2027d62e5a7cfd13604` `plan/tasks.d/W1-T17015-ledger-rotation-keeps-the-direct-merge-refresh-rows.yaml`

The private ops catalog's `main` at the revision above contains the filed
W1-T17015 YAML, blob `3694ae93f159307ed95d54f90f7610d2eb903f25`. The ops
path history starts at `1f3b6538f5d01d309797801b86fecab39d95c1d5` on
2026-12-15 at 22:15:02 UTC, before the proposal. The original filing used
blob `6a0fa77c2aa8f0c1b2201689abb5f6e83dcc26c8`. An ops revision at
22:31:15 UTC, `eb31eae0c8114bc70c8e43bc2e3c71cb2a705b23`, carried the
same path with blob `1bf029be2ccf0d8aafbf1035d9af764c4b411098`.
[Initial ops filing](https://github.com/craigoley/remudero-ops/blob/1f3b6538f5d01d309797801b86fecab39d95c1d5/plan/tasks.d/W1-T17015-ledger-rotation-keeps-the-direct-merge-refresh-rows.yaml) ·
[Pinned ops record](https://github.com/craigoley/remudero-ops/blob/24f75f9da5ad46646901f2027d62e5a7cfd13604/plan/tasks.d/W1-T17015-ledger-rotation-keeps-the-direct-merge-refresh-rows.yaml)

## Public checkout

Checked on 2026-12-17. The record is absent from the public proposal revision,
this checkout, and `origin/main`. Advancing the public checkout to
`origin/main` would bring in one feedback YAML update. The record is available
at the same relative path in the ops catalog.

| Public revision | Commit | Relationship to `origin/main` |
| --- | --- | --- |
| Proposal head | `89dd8e723fe53f4b10dc2293f4959417f1efe6a2` | Ancestor, 277 commits behind. |
| Checkout `HEAD` | `360c00e22e74dfbdfd27547e9eaf1ddee8a5a2fb` | 0 ahead, 1 behind. |
| Local `origin/main` | `18e65118f7304fe17ac3139f6c5e9d7744ab3d8f` | Matched the live remote `refs/heads/main` at the start of the audit. |

A later remote read returned `010b1c28178fe86a9f50f4d34593e270aa06ecb7`,
one commit beyond the local `origin/main` and two beyond checkout `HEAD`.
GitHub's comparison lists four changed files, all under `scripts/`,
`src/`, or `test/`. The public plan and audit paths were unaffected by
that advance. The tree searches below use the three pinned revisions in
the table.
[GitHub comparison](https://github.com/craigoley/remudero/compare/18e65118f7304fe17ac3139f6c5e9d7744ab3d8f...010b1c28178fe86a9f50f4d34593e270aa06ecb7)

| Search surface | Finding at all three public revisions before this audit |
| --- | --- |
| `plan/tasks.yaml` | No ID or numeric match in the contents. |
| `plan/tasks.d/` | No ID or numeric match in the names or contents of all 5,350 tracked files at each revision. |
| `MASTER-PLAN.md` | No ID or numeric match. |
| `LEARNINGS.md` | No ID or numeric match. |
| `DECISIONS.md` | No ID or numeric match. |
| `docs/` | No ID or numeric match. |
| Repository-wide filenames | No tracked filename contains `W1-T17015` or `17015`, including case variants. |
| Repository-wide contents | At the proposal head only fixture numbers match. At checkout `HEAD` and `origin/main`, the exact ID appears in ledger code comments and two rotation tests. The numeric search also turns up a PR number and fixture sequence values, plus the temp prefix discussed below. |

The filename search used `git ls-tree -r --name-only` and the content search
used `git grep -aniE '17015|17018'` against each named revision. The numeric
alternatives also cover the task IDs and the lowercase temp prefix. A
`W1-T` control matched filenames in the shard tree and contents on every
required surface and in the repository-wide search.

`git log origin/main -- ':(glob)plan/tasks.d/W1-T17015*'` returned no
commits. A neighboring task-shard glob for `W1-T*` returned history.
From the filing date, `git log -S'W1-T17015' origin/main` found two public
commits that changed the string's occurrence count. PR #22407 introduced
the implementation and its rotation test at
`d0c23c4fee81db811b016c606bad3d7fb82b2c06`. PR #22402 references that work
at `85826ed68e1202cf3197ea3ee81637ccaf12d4e2`. GitHub records #22407 as
merged with the exact PR body trailer `Remudero-Task: W1-T17015`.
[PR #22407](https://github.com/craigoley/remudero/pull/22407) ·
[PR #22402](https://github.com/craigoley/remudero/pull/22402)

## Rotation test prefix

The [rotation test](../../test/ledger/an-open-prs-own-file-refreshes-survive-rotation.test.ts)
names W1-T17015 on line 1, and the ops shard lists that test. Its
`w1t17018-rotation-` string on line 27 is passed to `mkdtempSync`.
No W1-T17018 record resolves from that prefix in the checked trees. Public
searches found no W1-T17018 task ID or shard path. The untruncated ops shard
trees at the 22:31 revision and the current pin contain the W1-T17015 filename
and zero filenames containing `17018`. This bounds the prefix finding to
those catalog snapshots and the public history inspected.

## Follow-up provenance

The supplied ledger extract for run `W1-T17015-1797374202862` contains
`report.followups` at 2026-12-15T22:40:08.174Z with the proposal head above.
`followup.harvested` at 2026-12-16T03:14:48.973Z carries the proposal's
entry ID. The extract covers 2026-11-17T13:54:58.793Z inclusive through
2026-12-17T13:54:58.793Z exclusive. Its coverage summary lists one live
source, zero plain archives, 320 gzip archives, and zero unread archives.
There were zero `followup.deduped` rows for the run in that window.
These rows establish the proposal and harvest. The original worker's catalog
access is unknown.

## Operator follow-up

If the public checkout needs a local copy, approve a separate plan-only
filing from the operator checkout that places the pinned ops shard at the
same `plan/tasks.d/` path on public main. Keep the ops copy as the source
for that filing and obtain approval before publishing its contents.

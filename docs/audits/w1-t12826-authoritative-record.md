# W1-T12826 authoritative task record and recovered scope

W1-T12826-record-verdict: FOUND in `craigoley/remudero-ops`, path `plan/tasks.d/W1-T12826-record-whether-any-contract-constrains-the-review-posted-decision-verdic.yaml`, at cached `origin/main` revision `8eabc6e7488a1c149c7313ba7fc68547f10531a7`; record blob `0ea176cf249887916257d1d88572799ade104173`.

Checked on 2026-12-19 from public checkout revision
`0a88b4726b99b923ec7a659a11d27c4e7ee921c4`. The authoritative
[pinned ops record](https://github.com/craigoley/remudero-ops/blob/8eabc6e7488a1c149c7313ba7fc68547f10531a7/plan/tasks.d/W1-T12826-record-whether-any-contract-constrains-the-review-posted-decision-verdic.yaml)
was read through the accessible local catalog at
`/home/node/Remudero/repos/remudero-ops`. Its title is:

> Record whether any contract constrains the review.posted decision_verdict fields, before a new optional field is added

## Authoritative criteria

W1-T12826-criteria-provenance: The pinned authoritative record has no `design` field. Its entire `acceptance` block follows verbatim; the secondary evidence below supplies no additional criteria or design.

```yaml
  acceptance:
    - claim: docs/forensics/review.md has a section naming where review.posted's decision_verdict is built, citing src/lib/review.ts and the other src files that write or read it
      proof: "grep: decision_verdict contract check in docs/forensics/review.md"
    - claim: The section states whether openapi/daemon.yaml or contracts/automation-flow-v1.json constrains decision_verdict fields. Today openapi/daemon.yaml mentions review.posted only in prose, and contracts/ holds only the automation-flow files. It names the files a new optional field plus counts must update, or says none
      proof: "grep: contract update needed for decision_verdict in docs/forensics/review.md"
```

The recovered scope is a documentation investigation of the verdict's producers,
consumers and contract constraints, including the files a future optional field
plus counts would require updating. The title and criteria do not commission
implementation of that field or those counts. The historical word “Today” above
is preserved from the record; it is not a fresh claim about the current schemas.

## Record custody

The public migration commit
[`86cdfd8ae6abf0312122083de9abe4a37b930262` (#20708)](https://github.com/craigoley/remudero/commit/86cdfd8ae6abf0312122083de9abe4a37b930262)
contains this task's `Remudero-Moved-To` trailer. It points to the same path in
`craigoley/remudero-ops` at migration revision
`95d5bd7a5e1c276b807228c7d0add0fe823cfc3e`, naming original public blob
`63fa3c40a4da978566f283928901aa339386f300`.

Reading both blobs with `git show` established byte equality after removing only
the migration's added `moved_from` line. That line's declared public revision,
`8cc17d77cb818eeb1f850aee8bd43735ded5f643`, resolves the same path to the original
blob. The acceptance block at the pinned cached ops revision is byte-identical
to the migration destination's acceptance block. This chain establishes the
record's custody independently of later implementation prose.

## Search surfaces and access boundaries

W1-T12826-record-search-surfaces: Searched the public plan monolith and shards, local Git history and refs, migration source and destination, source branch and GitHub PR, existing documentation, and the accessible local ops catalog; the bounded results and access limits follow.

| Surface | Evidence and result | Boundary |
| --- | --- | --- |
| Public plan at the checkout revision | A Python byte search opened all 5,351 files in `plan/tasks.yaml` and recursively under `plan/tasks.d/`; none contained `W1-T12826`. Positive control `W1-T31` matched, including in `plan/tasks.yaml`. | This proves absence only from that public plan snapshot. The traversal bypassed `.rgignore`; a default root `rg` search skips task shards. |
| Local public history and refs | `git log --all --grep=W1-T12826` found the migration and implementation commits. Cached `origin/run-W1-T12826-1797491671886` resolves to `d0e7667ab85a10af8bb4cdaca77b62b665bb16eb`. | Local refs are cached observations, not an inventory of every live or deleted branch. |
| Public migration source and ops destination | The original blob, declared public source revision and pinned migration destination were readable and compared as described above. | No inference of absence from the post-migration public plan replaces this explicit move receipt. |
| Local ops catalog | Read the pinned record using `git -C /home/node/Remudero/repos/remudero-ops show 8eabc6e7488a1c149c7313ba7fc68547f10531a7:<path>`. The catalog's `CLAUDE.md` identifies `plan/` as the home of task contracts; the public `plan/policy.yaml` closes new public task filing. | Ops `origin/main` is a local cached ref dated 2026-12-19T03:42:36Z. Its live remote freshness was not checked. The catalog working checkout has a different HEAD; this report uses the explicit pinned revision. |
| Source PR | GitHub connector `fetch_pr` for `craigoley/remudero`, PR 22654, returned the stored body, `merged: true`, merge time `2026-12-17T07:49:54Z`, head `d0e7667ab85a10af8bb4cdaca77b62b665bb16eb` and merge commit `cda9c3e3342ed2827b1ec5fc3428034f957605bc`. The body contains the exact `Remudero-Task: W1-T12826` trailer and both criteria. | This is API evidence of that PR's merge state, not a substitute for the task record. |
| Existing documentation | `docs/forensics/review.md` contains both proof headings at lines 11 and 63 at the checked public revision. The cited `CriterionVerdict`, `ReviewVerdict`, `judgeCriterion`, `judgeReview` and `judgeReviewAsync` symbols still exist in `src/lib/review.ts`. | The document is secondary implementation evidence, with its own historical revision boundary. Its archived line references are not current source citations. |
| Public revision freshness | Read-only `git ls-remote origin refs/heads/main` returned `0a88b4726b99b923ec7a659a11d27c4e7ee921c4`; `HEAD..origin/main` had zero commits. | This records the observed remote head at lookup time, not future freshness. |

The authoritative record was readable, so there is no unresolved record-access
gap in this lookup. No ledger, credentials, denied host state, or inaccessible
remote catalog was treated as searched or absent.

## Secondary implementation evidence

[PR #22654](https://github.com/craigoley/remudero/pull/22654), its source head and
its merge commit corroborate the recovered scope. The public commit's task
trailer independently ties the documentation change to W1-T12826; the API
supplies the merge state. Neither commit prose nor catalog status was used to
infer that state.

Both original proof invocations succeed against the checked public document:

```text
grep -arn -- 'decision_verdict contract check' docs/forensics/review.md
11:## decision_verdict contract check
grep -arn -- 'contract update needed for decision_verdict' docs/forensics/review.md
63:### contract update needed for decision_verdict
```

These prove the original task's headings are present. They do not make this
record-recovery task already satisfied: the new audit path and its index entry
were absent from the checked `origin/main` before this change.

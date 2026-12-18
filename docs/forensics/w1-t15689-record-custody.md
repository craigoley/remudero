# W1-T15689 task record and acceptance evidence

The ops catalog contains the authoritative record, and all three calibration criteria remain unverified.

PR #22467 merged with all three `grep` proofs passing. The calibration report records a
worker startup failure and an outside-sandbox invocation rejected before launch.

## Sources searched (`w1_t15689_source_search`)

| Source and revision | Search and result |
| --- | --- |
| `craigoley/remudero` at `6b161b7aa6d529b5b80a93a184ddc46795137ab4` (checkout `HEAD` and `origin/main`, confirmed against remote `main`) | `git grep -nF 'W1-T15689' HEAD` found no tracked-text match. The public `plan/tasks.d/` tree contained 5,350 entries and no W1-T15689 filename. As a positive control, the same tree contained the W1-T10000 shard and the same literal search in that shard found `id: W1-T10000`. |
| `remudero` main history through `6b161b7aa6d529b5b80a93a184ddc46795137ab4` | `git log origin/main -S'T15689' -- plan MASTER-PLAN.md` found no change in the literal's occurrence count in those paths. The W1-T10000 control found `1ee8b2fdaee5c08a48956bc168f6c0797130d066`. The latest change to the searched paths on this history was `56ede5f8103725f1b82d25910cd6e4213f6737e7` on 2026-12-18 at 07:20:20 UTC, after the calibration PR merged. |
| `craigoley/remudero-ops` at `01788fba2f10ec2f1c1a66c8a50d7e112ddc45b2` | A GitHub contents lookup at the pinned path returned the YAML task entry with `id: W1-T15689` and all three claim/proof pairs. |
| `remudero` [PR #22467](https://github.com/craigoley/remudero/pull/22467), head `1c0697efa35046d667e8c237a5728bb0b694eab5` | GitHub's API returned the stored acceptance block and the exact `Remudero-Task: W1-T15689` trailer. It confirmed the merge on 2026-12-16 at 08:23:43 UTC as `824ebc5deff7b941cc3a7def438afc71c67a31a8`. The trailer and corresponding squash commit link the implementation to the task. The stored acceptance block corroborates the catalog wording. |
| `remudero` [calibration report](https://github.com/craigoley/remudero/blob/824ebc5deff7b941cc3a7def438afc71c67a31a8/docs/research/census-membership-calibration.md), blob `507b3084aa69cc41e5e1d229daa50211f4324656` | `docs/research/census-membership-calibration.md` resolves to the same blob on the PR head, the merge commit and the inspected main commit. It is the primary evidence of what the calibration attempt observed. |

The negative search covers the public snapshot and the stated paths in main
history. The separate ops lookup establishes custody of the task record.

## Authoritative record (`w1_t15689_authoritative_record`)

[W1-T15689 catalog entry](https://github.com/craigoley/remudero-ops/blob/01788fba2f10ec2f1c1a66c8a50d7e112ddc45b2/plan/tasks.d/W1-T15689-measure-rmd-census-membership-on-a-calibrated-runner-and-record-the-resu.yaml)
is at ops commit `01788fba2f10ec2f1c1a66c8a50d7e112ddc45b2`, blob
`a56754658ea8f4086aa21c8457707ae0210df3be`. Its title is “Measure rmd
census-membership on a calibrated runner and record the result, since the
sandboxed run could not load tsx's IPC pipe”. The catalog's complete acceptance
block follows verbatim. All three claim/proof pairs match the stored PR body
in order. The `check-acceptance` parser read that body and returned three
criteria with zero empty proofs.

```yaml
  acceptance:
    - claim: "each census-membership run on the calibrated runner is recorded with its command and exit status"
      proof: "grep: exit-code in docs/research/census-membership-calibration.md"
    - claim: "the record states whether tsx's IPC pipe binds on the calibrated runner and under which user and tmp root"
      proof: "grep: tsx-ipc-binds in docs/research/census-membership-calibration.md"
    - claim: "the record compares the calibrated suite list with what the sandboxed attempt produced for the same diff, or with its error"
      proof: "grep: sandboxed-vs-calibrated in docs/research/census-membership-calibration.md"
```

## Assessment (`w1_t15689_unverified_criteria`)

Each `grep -arn -- '<pattern>' docs/research/census-membership-calibration.md`
invocation returned a match against the pinned report. The [hosted review receipt for the PR head](https://github.com/craigoley/remudero/pull/22467#issuecomment-7763871167)
also records three `executed_pass` results. These proofs check for labels in the
report. The supporting observations are assessed below.

| Criterion | Proof match | Evidence assessment |
| --- | --- | --- |
| 1. Command and exit status | `exit-code`, line 31 | **Unverified.** The report lists commands and exit status 1 for three sandbox attempts. It records the outside-sandbox command and its approval rejection at line 34. The rejection occurred before launch, so there is no calibrated process exit status. |
| 2. IPC bind result, user and temporary root | `tsx-ipc-binds`, line 55 | **Unverified.** The sandbox returned `listen EPERM` under `node` (UID/GID 1000), with temporary root `/tmp/rmd-codex-worker-40cEvj`. Lines 55–59 leave all three observations unknown for the calibrated runner. |
| 3. Same-diff suite comparison | `sandboxed-vs-calibrated`, line 61 | **Unverified.** Lines 61–65 preserve the sandbox startup error for `origin/main...HEAD` and the latest local main diff. The report pins the calibration checkout at `a75810fc4d159e88a5c91b19befc3f8e6da0e089`. The outside-sandbox request yielded no suite output, so no calibrated list is available to compare with the error on the same diff. |

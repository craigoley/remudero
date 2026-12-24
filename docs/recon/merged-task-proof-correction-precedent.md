# Merged-task proof corrections: history and current rule

W1-T11669 and W1-T11687 do **not** establish a historical precedent for correcting an already-merged target task. The actual corrections landed before both target implementations merged. Independently, the current linter permits a proof-only correction under an unchanged acceptance claim, reports the rewrite as a warning, and does not require a Rule 21 follow-up for that rewrite alone.

Evidence checked on 2026-12-23 against checkout `f228cfed5bd673298bdbbd4cdcb0898016b54a93`. HEAD and the locally recorded `origin/main` have a behind/ahead count of 0/0; no fetch was performed. GitHub PR metadata supplied `merged: true`, merge timestamps, task trailers and head refs; committed diffs supplied the actual edits. Local task status and commit subjects were not used to decide whether a PR merged.

## Historical correction PR merge order

All timestamps below are UTC, from the GitHub PR API.

| Event | Merged at | Merge commit | What actually landed |
| --- | --- | --- | --- |
| [#17311](https://github.com/craigoley/remudero/pull/17311), files W1-T11669 | 2026-11-08 06:50:15 | `48b17ae8af440bbc7fc202adf9d791ea9f62a357` | Only the proposed correction task's shard; neither target record was edited. |
| [#17404](https://github.com/craigoley/remudero/pull/17404), implements W1-T11687 | 2026-11-08 16:49:48 | `d30fa88085fc0ece6cdca90dcc3211ea4294b906` | The two target shards' proof metadata and the foreign-UID clarification. |
| [#17229](https://github.com/craigoley/remudero/pull/17229), implements W1-T11623 | 2026-11-08 22:24:34 | `0f7aae6079da755df03be332f01c3c916aa7c656` | The author-preflight fixture isolation and regression test. |
| [#18012](https://github.com/craigoley/remudero/pull/18012), implements W1-T11659 | 2026-11-11 22:30:10 | `1142cf5ed97ed98fdfa6372526b2ed6f0c17d5ce` | The process-cwd census implementation and suite. |
| [#20480](https://github.com/craigoley/remudero/pull/20480), retires W1-T11669 | 2026-11-23 12:58:44 | `12a1bf7af0b8b5ffdfbe96caf915d3b56e8e8ebd` | Retirement of the original correction task on the operator's answer. |

The correction PR merge order is therefore #17404 before #17229 and #18012: the target records changed **before** their respective implementation merges, not after. W1-T11669's filing merge is not an implementation of its proposed corrections. Its successor record, introduced by `995fd28793c17b3cd64e659fd9faa1db802b8b8c` (#17333), explicitly explains that the filing commit carried W1-T11669 credit without applying the edits; W1-T11687 provided a new task identity for the remaining work.

Reading `git show d30fa88085` establishes exactly what changed:

- W1-T11623 criterion 1 kept its claim and replaced the whole-file proof with `unit test: the failed static gate case runs clear of an inherited slot marker (W1-T11623)`. Criterion 2 stayed unchanged.
- W1-T11659 kept its acceptance claim, changed the declared suite from `test/ci/gates/` to `test/ci/`, and replaced its title grep with `unit test: test/ci/a-verified-systemd-user-manager-does-not-block-cwd-census.test.ts`.
- W1-T11659's design clarified that a readable foreign-UID process retains its existing skip behavior. The diff contains no source or test implementation changes.

These are pre-merge metadata corrections. Neither the later retirement nor a task-credit trailer changes that chronology. The historical PR body records an offline lint run with zero failing tasks and a proof-name-resolution forward-reference warning; it explicitly omitted the post-merge check. That run is not evidence of a post-merge exception. Historical proofs and target suites were not independently rerun for this report.

## Current treatment of unchanged claim and proof rewrites

[MASTER-PLAN rule 21](../../MASTER-PLAN.md) says an amendment does not re-queue a merged task. New acceptance criteria must have a dispatchable home: the amender must file a follow-up carrying them in the **same PR**. Historical timing above does not supply an exemption from this rule.

The current implementation distinguishes a claim change from a change to how the same claim is checked:

- In [task-linter.ts](../../src/lib/task-linter.ts), `criterionKey` uses only the claim, trimming and collapsing whitespace. `criteriaAdded` therefore does not count a proof-only rewrite as a new criterion. Such a rewrite is permitted by the post-merge amendment guard without a follow-up.
- `criteriaProofChanged` separately compares trimmed proof strings under matching claim keys. `postMergeAmendmentViolations` emits `post-merge-proof-changed` with severity `warn`, naming the old and new proofs. This is report-only, including when a rewrite weakens the proof; it does not certify that the replacement proof is sound or exempt it from other proof checks. Trimming-only proof changes produce no such warning.
- An added or changed claim counts as added and produces blocking `post-merge-amendment` violations unless newly filed follow-ups carry **every** added claim and the parent's disposition is stated. `followUpCarriesCriteria` compares normalized claims; proof wording may differ. `parentDispositionStated` accepts `status: blocked` for full supersession, or `PARENT SURVIVES:` in the note/rationale explaining what remains for partial supersession. A retirement field alone is insufficient; the linter does not retire anything itself.

These checks require post-merge context with resolvable status and a merged target; without context, with unresolved status, or for an unmerged target, this helper returns no violations. The production changed-task lint pass in [run-task.ts](../../src/run-task.ts) supplies base acceptance from `oldById`, merge state from `statusByTaskId`, and follow-ups from newly introduced task IDs, then computes `followUpFiled` with `followUpCarriesCriteria`. The behavior is not limited to fixture-injected context.

Behavioral evidence at this HEAD:

- [test/task-linter.test.ts](../../test/task-linter.test.ts): `W1-T1098 ACCEPTANCE 1` asserts a proof reword passes without a post-merge amendment block; `ACCEPTANCE 2 (control)` asserts a genuinely new claim blocks; `ACCEPTANCE 5` checks the follow-up escape under claim-only keying. Its `ACCEPTANCE 3` checks absence of the block, not absence of all warnings, despite older prose saying the rewrite "draws nothing."
- [test/merged-shard-field-tamper.test.ts](../../test/merged-shard-field-tamper.test.ts): `ACCEPTANCE 3: a proof rewritten under an identical claim is reported` asserts `res.ok === true`, no amendment block, and the explicit `post-merge-proof-changed` warning with both proof values.
- [test/rule-21-follow-up-couples-parent-disposition.test.ts](../../test/rule-21-follow-up-couples-parent-disposition.test.ts): W1-T2375 cases establish the additional parent-disposition requirement and retain blocking behavior when no follow-up is filed.

Thus proof-only corrections with unchanged claims are allowed by today's Rule 21 implementation, with visible warning treatment. New or changed obligations still require the same-PR follow-up and stated parent disposition. The two historical tasks demonstrate pre-merge correction practice; current permission comes from the current claim-keyed rule and its tests.

# W1-T15608 dispatch eligibility and merged credit

The W1-T15608 run has verified delivery credit through merged PR #22322. Whether a historical eligibility gap explains its admission is **unknown**: the dispatch row, the daemon's actual plan binding and its same-pass credit projection are unavailable. The November incident investigated by W1-T15608 is a separate run.

## Evidence boundary

Investigation performed on 2026-12-17 from public checkout `3ca224a2148bd1b7f7c63627b67b543839d9f029`. Local `origin/main` matched that checkout. A read-only remote query returned `885b8bcbbb63d50677511e76beca55c9db9be010`; GitHub's compare API reported it one commit ahead. Findings about historical code below use the explicitly named historical commit, rather than assuming the checkout is live main.

Before editing, the W1-T17192 contract was read through the authenticated GitHub connector. It cites a run, a commit and the report path, with no file:line premises. The named commit was opened locally. The requested report was absent from local `origin/main`, so none of its three file-based acceptance proofs already passed there. The GitHub task search recovered #22322 as a positive control and returned no W1-T17192 PR; #22322 credits W1-T15608, not this task.

Only the predecessor's title and acceptance criteria are transcribed below. Private task fields remain in their source catalog. No ledger, plan, GitHub state or application code was changed.

## Recovered predecessor

predecessor record: Recovered by authenticated GitHub reads in `craigoley/remudero-ops`, including a historical pre-run version; absence from the public plan was not absence from the dispatch catalog.

The current lookup pinned ops main at `b5ef29473261968ec3738be498e4625aa49b7d20` (commit timestamp `2026-12-17T04:47:55Z`). Its recursive tree reported `truncated: false` and contained 4,613 entries. As a positive control, the tree contained the previously documented W1-T13525 record and blob `6e02c00e92bd9f7ab48451f03191e36886a7b0a1`; it also located both this task and the predecessor. This control validates catalog discovery, not ledger coverage.

The predecessor is `plan/tasks.d/W1-T15608-trace-why-a-done-marked-task-reached-the-implement-lane.yaml`, current blob `06afd25f46a901297430f2ea5561bcf4ba68365f`. Its path history returned commits `5cf8928ce69cbd7a7c2d81818b41b9a9fd92d72e` and `00c306777951b2d747da312f902292e06e68d977`. Record bytes were read at filing, at the pre-run commit below, and at pinned current ops main. Filing and pre-run bytes were identical. The later record must not be substituted for the admission record.

Title: **Trace why a done-marked task reached the implement lane**.

Acceptance criteria, including proofs:

- The report reconstructs the cited run and distinguishes the stored done annotation from the dispatcher's derived eligibility and credit evidence. `grep: dispatch_eligibility: in docs/forensics/done-status-dispatch.md`
- The report records the observed work or cost and gives a bounded remedy or an evidence-backed recommendation for none. `grep: cost_disposition: in docs/forensics/done-status-dispatch.md`
- The report names a falsifiable condition for detecting recurrence of this dispatch path. `grep: recurrence_condition: in docs/forensics/done-status-dispatch.md`

Reproduction receipts, accessible with private-repository authorization:

- [Pinned current record](https://github.com/craigoley/remudero-ops/blob/b5ef29473261968ec3738be498e4625aa49b7d20/plan/tasks.d/W1-T15608-trace-why-a-done-marked-task-reached-the-implement-lane.yaml).
- [Pre-run record](https://github.com/craigoley/remudero-ops/blob/6fbf812e816f0fa1a39ef4ad1cbad7099a80ccb9/plan/tasks.d/W1-T15608-trace-why-a-done-marked-task-reached-the-implement-lane.yaml).
- GET `repos/craigoley/remudero-ops/commits?path=plan/tasks.d/W1-T15608-trace-why-a-done-marked-task-reached-the-implement-lane.yaml&per_page=100` returned the two path-history entries above.
- GET `repos/craigoley/remudero-ops/commits?sha=main&until=2026-12-15T11%3A15%3A52.234Z&per_page=1` returned `6fbf812e816f0fa1a39ef4ad1cbad7099a80ccb9`. This is a repository-history candidate for admission, not a captured daemon snapshot or proof of deployment.

## Ordered timeline (UTC)

| Time | Receipt and limit |
| --- | --- |
| 2026-12-01 21:24:16 | Ops path-history commit `5cf8928ce69cbd7a7c2d81818b41b9a9fd92d72e`; predecessor record recovered at this commit. |
| 2026-12-15 11:07:53 | Ops commit `6fbf812e816f0fa1a39ef4ad1cbad7099a80ccb9`, latest returned by the bounded pre-run history query. No receipt binds the daemon to it. |
| 2026-12-15 11:09:19 | Public commit `bce9ec2cf3957bdc5db22e4a61d7b20160d1c039` merged W1-T16114's test change as #22315. Its local commit message and diff were read. It is neither W1-T15608 delivery nor an ops-plan snapshot. [Commit](https://github.com/craigoley/remudero/commit/bce9ec2cf3957bdc5db22e4a61d7b20160d1c039) |
| 2026-12-15 11:15:52.234 | Epoch component of `W1-T15608-1797333352234`, decoded as UTC. This is a naming timestamp, not an observed dispatch-row timestamp. |
| 2026-12-15 11:44:43 | Local commit `0a0ccabd4f28f624c4fce057bde0f1608fef0ce0` saved the predecessor report and regenerated docs index. GitHub identifies this as #22322's head. |
| 2026-12-15 11:46:39 | #22322 created with head `run-W1-T15608-1797333352234`. [PR](https://github.com/craigoley/remudero/pull/22322) |
| 2026-12-15 11:51:13 | Public review evidence names reviewer code SHA `bce9ec2cf3957bdc5db22e4a61d7b20160d1c039` and PR head `0a0ccabd4f28f624c4fce057bde0f1608fef0ce0`. This verifies one role of the supplied SHA; it does not establish the daemon's deployed code. [Review receipt](https://github.com/craigoley/remudero/pull/22322#issuecomment-7733879596) |
| 2026-12-15 12:00:09 | GitHub reports #22322 merged, merge commit `8d0e97f87a761077cf7f993f91d5f832d5853ce0`. |
| 2026-12-15 22:05:03 | Later ops path-history commit `00c306777951b2d747da312f902292e06e68d977`; postdates the run and merge. |

## Dispatch join and ledger control

dispatch eligibility join: Unknown. No incident dispatch row or positive-controlled production ledger corpus was available, so the join from this run to the actual admission snapshot and eligibility inputs cannot be completed.

The workspace policy explicitly denies `/home/node/Remudero/state`; it was not read and no alternate route to that denied data was attempted. This checkout has no `state/` directory. Tracked-file discovery found a ledger fixture under `test/fixtures/w1-t187/`, which is not a production control for December 15. Searches of available public docs and plan files did not recover the incident row or a transcript copy. The published predecessor report and PR review are retained evidence of work, not a ledger extract.

| Required corpus control | Result |
| --- | --- |
| Live `state/ledger.ndjson` opened | Unavailable; count unknown |
| Plain rotations `state/ledger.*.ndjson` opened | Unavailable; count unknown |
| Compressed rotations `state/ledger.*.ndjson.gz` opened | Unavailable; count unknown |
| Newest corpus timestamp covers incident window | Unknown |
| Known contemporaneous production run found in the same corpus | Not established |
| Incident `run.start`, admission and worker rows | Not observed; no absence claim |

An authorized host reader can complete the join by exporting the ledger union with per-form file counts, newest timestamps and one independently known contemporaneous run as a positive control. Match the exact repository, task and run ID across admission, `run.start`, worker and terminal evidence. Supply the admission's public SHA, private catalog binding, exact record bytes, deployed selector SHA and same-pass merged/indeterminate projection plus other selection options. The pre-run repository commit recovered here only narrows the search; it cannot replace those receipts. A current catalog lookup, current PR merge or current selector replay cannot establish historical daemon inputs.

## Eligibility path at the supplied public SHA

The code was read with `git show bce9ec2cf3957bdc5db22e4a61d7b20160d1c039:<path>`. At that SHA, `isDispatchEligible` checks merged credit, then indeterminate credit, then names closed uncredited records. `runnableCandidates` removes closed records from dispatch and can refill an otherwise empty slot. Thus the older missing closed-status guard is already repaired in this source tree. [Credit and closed-record checks](https://github.com/craigoley/remudero/blob/bce9ec2cf3957bdc5db22e4a61d7b20160d1c039/src/lib/drain.ts#L822-L858), [candidate withholding](https://github.com/craigoley/remudero/blob/bce9ec2cf3957bdc5db22e4a61d7b20160d1c039/src/lib/drain.ts#L988-L1010).

The runtime producer is not a test fixture: the daemon command's `refreshMerged` calls `projectPlan` on the supplied plan, retains the resulting projection and returns its per-task merged value; indeterminate credit reads that same projection. The daemon captures a batch plan, can replace it with a composed catalog plan and its refreshed credit resolver, and passes those values to `runnableCandidates`. [Projection producer](https://github.com/craigoley/remudero/blob/bce9ec2cf3957bdc5db22e4a61d7b20160d1c039/src/cli/commands/daemon.ts#L1919-L1952), [batch capture](https://github.com/craigoley/remudero/blob/bce9ec2cf3957bdc5db22e4a61d7b20160d1c039/src/lib/daemon.ts#L9316-L9324), [catalog reselection](https://github.com/craigoley/remudero/blob/bce9ec2cf3957bdc5db22e4a61d7b20160d1c039/src/lib/daemon.ts#L10387-L10408), [selector call](https://github.com/craigoley/remudero/blob/bce9ec2cf3957bdc5db22e4a61d7b20160d1c039/src/lib/daemon.ts#L10643).

These paths establish what production can supply, not what this admission supplied. The published [predecessor report](done-status-dispatch.md) investigates W1-T9302 in November and describes a replay of that task at the December SHA. Neither that replay nor its November finding establishes W1-T15608's December eligibility. Private record fields are not reproduced here, and no synthetic replay is represented as an admission measurement.

## Credit and falsifiable disposition

merged-credit verdict: Proved for delivery after this run: GitHub reports #22322 merged, and both its exact task trailer and structured run head independently attribute it to W1-T15608. Whether a historical eligibility gap explains this admission remains unknown.

The authenticated PR detail returned `merged: true`, `merged_at: 2026-12-15T12:00:09Z`, head `run-W1-T15608-1797333352234`, head SHA `0a0ccabd4f28f624c4fce057bde0f1608fef0ce0`, merge SHA `8d0e97f87a761077cf7f993f91d5f832d5853ce0` and the anchored body line `Remudero-Task: W1-T15608`. This is authoritative merged-PR evidence; the plan annotation and local merge log were not used to decide merge state. [PR detail](https://github.com/craigoley/remudero/pull/22322).

Separate merged-PR searches for the task trailer and for `head:run-W1-T15608-` both recovered #22322. An exact-head query recovered the same PR, providing a positive control. Adding `merged:<2026-12-15T11:15:52Z` to each credit-path query returned no results. This supports only “no earlier credit found by these indexed queries”; it does not prove that the daemon observed unmerged credit or that indexing and search were complete. The recovered merge postdates the naming timestamp and cannot be retroactively used to refuse that admission.

The historical-gap hypothesis becomes proved only with a controlled ledger join showing an actual worker admission, the exact admission record and the eligibility/credit inputs, together with deployed selector code that admits an otherwise excluded closed record. It is refuted for this run if those receipts establish an ordinary eligible admission rather than that closed-record path. A complete same-pass earlier merged-credit receipt with a subsequent admission would instead demonstrate a credit-handling defect; the later #22322 merge cannot supply it. If any of the receipts remains missing, retain **unknown**. The precise present access gap is the denied host ledger and admission snapshot/projection, not the predecessor record or its eventual merged credit.

## Supplied host-ledger extract (W1-T17435)

ledger_corpus_control: The host extract selected rows naming run `W1-T15608-1797333352234` over 2026-11-19T06:13:12.884Z (inclusive) to 2026-12-19T06:13:12.884Z (exclusive). It returned 500 rows from 1 live file and 299 gzip rotations, 0 plain rotations. Newest row 2026-12-17T04:32:15.858Z, so the window's rows reach past the incident; three rotations stamped 2026-12-19T03-54-10Z, 04-09-47Z and 04-15-51Z were unread, and their content for this run is unknown. Oldest row is 2026-12-15T11:16:08.652Z. Positive control: the extract holds 500 rows spanning 9 run IDs on 2 hosts, with the incident run's own `run.start`, `dispatch.claim`, `worker.assignment`, `pr.opened` and `verdict` rows. Limit: the selector keys on run ID, so this proves the extract saw this run's rows, not that daemon-side selection rows were complete; steps with 0 rows are absent in the window, not measured elsewhere.

The extract covers the run child's lifecycle, not the daemon's admission decision. Child-side rows (host `c59351b8549f`, run-task lane) run from `board_snapshot.loaded` at 2026-12-15T11:16:11.068Z to `dispatch.claim_released` at 11:46:48.827Z. Later rows (host `d9aa24b8e84d`, 2026-12-17) are a fleet-lane follow-up filing and its approve PR in `remudero-ops` (#4704), not admission evidence.

admission_inputs: Joined by exact run ID and task ID `W1-T15608`, repository `craigoley/remudero`. Observed: `run.start` at 11:16:18.042Z (type diagnose, risk low, task class docs, declared files 1, acceptance criteria 3, dependsOnDepth 0, attemptNumber 1 and priorStrikes 0 on a live-ledger basis); `dispatch.claim` outcome `created` at 11:17:30.465Z for `refs/rmd-dispatch/W1-T15608` (no competing claim); `recon.absent` with `plan_sha: absent` at 11:17:38.212Z; `pr.opened` #22322 head `0a0ccabd4f28f624c4fce057bde0f1608fef0ce0` at 11:46:44.854Z, which matches the public PR evidence above; `verdict` `handed_off`. The ledger check of attempt 1 and zero prior strikes says only that no earlier W1-T15608 attempt was counted in the live ledger. Record, plan binding and selector code: the exact record bytes remain the ops-catalog revisions named above, and the selector code is the public source read at `bce9ec2cf3957bdc5db22e4a61d7b20160d1c039`; neither is bound to the daemon by any row, because no row carries a plan SHA (`recon.absent` reports it absent), a catalog revision, a deployed code SHA, or the plan's status for the task. Same-pass eligibility inputs, meaning the merged/indeterminate credit projection and the other selection options, are unavailable: no extracted step records them (no daemon `dispatch`, selection or candidate row exists in the 500 rows). The admission snapshot, the daemon's deployed selector SHA and the same-pass credit projection are therefore the receipts still unavailable.

historical_reconstruction: Unknown. The extract proves the run executed as an ordinary first attempt, claimed cleanly and later delivered through merged #22322 (merged 2026-12-15T12:00:09Z, after the 11:15:52.234Z naming timestamp and the 11:17:30Z claim). That later credit is delivery credit and is kept distinct from admission-time credit: it cannot show whether the dispatcher saw the task as merged, indeterminate or closed when it admitted it. The hypothesis of a historical eligibility gap is not proved, because no row shows the record's status, the plan binding or a credit projection that would have excluded the task. It is not refuted either, because refutation needs those same-pass inputs to show an ordinary eligible admission. Nothing in the 500 rows contradicts an ordinary admission, but absence of evidence stays unknown. To settle it, an authorized reader should export the daemon's selection rows from the pre-claim minutes on 2026-12-15 (and read the three unread rotations) plus the deployed selector SHA.

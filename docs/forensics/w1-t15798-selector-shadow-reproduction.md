# Recover W1-T15798's CI shadow evidence and selector reproduction

Recovered input: run=W1-T15798-1797388149728 head=30e65fd4f2388be989decd525d9bd2263ef5aef5

The predecessor task was **Find why the affected-suite selector omitted the
view-owner shadow comparison suite**. The task record survives in the ops
catalog at commit `a01b9eeb1f673d9077a888c3a7fca1cd3f8f82ea`. The run and
checkout SHA above come from the retained follow-up that commissioned this
recovery. The checkout SHA identifies the selector used in the predecessor
replay. The report produced by that run landed in PR #22438 at squash commit
`fc62ae6cc92a321cca408a3cf1c6a7e20ea79cc5`. GitHub records
`1889579d9951148341b6c3ebe83ae7084914f56f` as the report PR's final head.
[Predecessor task record](https://github.com/craigoley/remudero-ops/blob/a01b9eeb1f673d9077a888c3a7fca1cd3f8f82ea/plan/tasks.d/W1-T15798-find-why-the-affected-suite-selector-omitted-the-view-owner-shadow-compa.yaml) ·
[Predecessor PR](https://github.com/craigoley/remudero/pull/22438) ·
[Predecessor report](affected-suite-view-owner-omission.md)

## Hosted CI evidence

Original CI shadow output (verbatim):

```text
2026-11-29T02:37:45.6096347Z AFFECTED-SUITES-SHADOW: {"fullRun":false,"floorSize":2974,"narrowSize":554,"impactSize":787,"impactDistance":47,"failures":[{"file":"test/shadow-comparisons-follow-the-view-owner.test.ts","floor":"selected","narrow":"missed","impact":"missed","retry":"recovered"}]}
```

The excerpt was captured from the GitHub Actions job-log API during the
recovery search. Its source is run `46215416916`, attempt 1, coverage shard
9/16, job `141198364302`, for PR #21260. The job log identifies the tested
merge commit as `ec99e0a4233b93d430e60d64d71110cf7d1b2e6d` and records
`COVERAGE-SELECTION: all`. The full shard ran the view-owner suite and its
isolated retry recovered. The shadow row reports what each selector arm
would have included. The predecessor report records an empty shadow
`failures` array for attempt 2, job `141210238518`.
[Source job](https://github.com/craigoley/remudero/actions/runs/46215416916/job/141198364302) ·
[Second attempt](https://github.com/craigoley/remudero/actions/runs/46215416916/job/141210238518) ·
[Historical workflow](https://github.com/craigoley/remudero/blob/ac71afd292bbe86bd976946f18726870a7753e41/.github/workflows/ci.yml#L2370-L2379)

## Changed paths and replay

Exact changed paths:

| Status | Path |
| --- | --- |
| Modified | `src/lib/scout-gardener.ts` |
| Added | `test/scout-scout-garden-filing-failed.test.ts` |

`git merge-base` of the CI merge commit's first parent and PR head
`ac71afd292bbe86bd976946f18726870a7753e41` returned
`c416a6c41e07bf3c9176d7b106180c2ee77bc94a`.
`git diff --name-status <merge-base> <pr-head>` returned the two paths above.
GitHub's commit metadata gives the CI merge commit's first parent as
`5de568d277b9d61018b586f91feeb477767ab52a`, its second parent as that PR
head, and its tree as `944af51f93e51351e4ce164987a5e4bb0b149481`.
[PR comparison](https://github.com/craigoley/remudero/compare/c416a6c41e07bf3c9176d7b106180c2ee77bc94a...ac71afd292bbe86bd976946f18726870a7753e41) ·
[CI merge commit](https://github.com/craigoley/remudero/commit/ec99e0a4233b93d430e60d64d71110cf7d1b2e6d)

Selector arm: the floor selected `test/shadow-comparisons-follow-the-view-owner.test.ts`.
The narrow and impact shadows both missed it.

The predecessor replay called `selectAffectedSuites` at the recovered checkout
SHA with the two paths above. It supplied the PR head's 6,673 tracked code
files, then repeated the check with the CI merge tree's 6,677 tracked code
files. Applying the two PR blobs to the CI merge commit's first parent yielded
the tree hash above. Each replay used that tree's package aliases and
zero-context diff, `changedSymbols` with that tree's file contents, and
`callerReachableSuites` with whole-word source and test searches against those
blobs. The replay used path readers from the predecessor checkout's
`readAffectedListings`.
[Historical selector](https://github.com/craigoley/remudero/blob/30e65fd4f2388be989decd525d9bd2263ef5aef5/src/lib/affected-suites.ts) ·
[Recorded replay](affected-suite-view-owner-omission.md#changed-files-and-arm-selection)

| Arm | Hosted first attempt | Predecessor replay on both trees |
| --- | --- | --- |
| Floor | Selected | Selected via the import chain through `read-model-worker.ts`, `now-view.ts`, `status-board.ts`, `daemon.ts`, and `garden-registry.ts` to `scout-gardener.ts`. |
| Narrow | Missed | `changedSymbols` found `scoutGardenSpec`. The symbol and caller lookup returned 23 paths on each tree and omitted the view-owner suite. |
| Impact | Missed | The impact arm was absent without an impact input. Explicit missing-map input fell back to narrow and omitted the suite. |

The changed scout test selected itself in the floor and narrow on both trees.
As a positive control, changing `src/lib/read-model-worker.ts` selected the
view-owner suite in the floor.

This recovery repeated the floor and narrow replay with the historical
selector, the PR code files, and the CI first-parent code files overlaid with
the two PR blobs. The PR and reconstructed CI inputs contained 6,673 and
6,677 code files respectively. Both selected the view-owner suite in the floor
with reason `reaches src/lib/scout-gardener.ts`, omitted it from the 23-path
symbol lookup and the narrow arm, and passed the `read-model-worker.ts`
positive control. This replay used the recovery checkout for the path-reader
listing, which excluded the suite, and supplied no impact map.

## Recovery limits

- The GitHub job and attempt metadata were rechecked. A fresh request to the
  job-log download API returned HTTP 403, so the excerpt above comes from the
  retained recovery capture. The predecessor report independently records
  the same three arm verdicts and retry outcome.
- The exact fix-lane branch `work-fix-dispatch-W1-T9267-1795920454904-4840`
  had no head ref and returned zero Actions runs in a branch-filtered query.
  As a positive control, the original PR branch `run-W1-T9267-1795915127670`
  returned 15 runs, including `46215416916`. The host ledger was outside
  this checkout's read authority. The association between that fix-lane run
  and the hosted row remains unverified.
- The predecessor report records that CI fetched the impact map from nightly
  run `46109777825`. The nightly API returned 18 jobs and zero artifacts when
  rechecked. Its map entries and the historical path-reader listing remain
  unavailable. The historical merge commit is absent from the local Git
  object store, and its parents and tree hash were verified through GitHub.
  The mapped impact result comes from the hosted row.
  [Nightly run](https://github.com/craigoley/remudero/actions/runs/46109777825)

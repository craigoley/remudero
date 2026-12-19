# W1-T16916 contract and incident CI recovery

Recovered the original contract and confirmed the incident and a passing slow-job sample.

## Sources and recovery boundary

Recovery read on 2026-12-19 from core checkout
`85f147c720d5928da2c3e837d8a59d276cda98c4`.
The local `origin/main` reference was one commit ahead at
`9d4e355cc98fd40b2c198479c4b732aa46950d3e`; this recovery file was absent there.
The task record for this recovery was read from the ops catalog before editing.

The core search covered `plan/tasks.yaml` and all 5,350 tracked
`plan/tasks.d/` shards at the checkout head: no W1-T16916 contract was present.
The same search engine found the W1-T10000 shard as a positive control.
The historical core commit
`7816eeb2b29864d02c6be651e519c60295b59cd4` was read locally:
it adds the diagnosis to `LEARNINGS.md` through PR #22615, rather than filing
the original contract. Current `LEARNINGS.md:20–23` supplies the incident
pointers, not the contract text.

## Original contract (verbatim title and acceptance)

Source: the `remudero-ops` catalog revision already used by
[recovered-task-records.md](recovered-task-records.md):
`15f135ee03e3f9474c7321351530275717020c11`.
Its recursive Git tree response was complete (`truncated: false`, 4,595
entries) and located the shard. The shard was then read directly.

Source locator:
`craigoley/remudero-ops@15f135ee03e3f9474c7321351530275717020c11:plan/tasks.d/W1-T16916-diagnose-the-test-slow-ci-job-on-its-own-name-why-it-goes-red-apart-from.yaml`

[Read the source shard](https://github.com/craigoley/remudero-ops/blob/15f135ee03e3f9474c7321351530275717020c11/plan/tasks.d/W1-T16916-diagnose-the-test-slow-ci-job-on-its-own-name-why-it-goes-red-apart-from.yaml),
title at line 3 and acceptance at lines 13–17; blob
`f95fc8505098d1c2d3103984997f8820f882edbd`.

```yaml
  title: "Diagnose the test-slow CI job on its own: name why it goes red apart from the 4/7 coverage shard, and record the finding"
  acceptance:
    - claim: LEARNINGS.md gains one finding headed 'test-slow diagnosis'. It names the failing step or test of the test-slow job on PR 21946 at head c16b2f001a73c1028fca7b2cd18285d8fd4b929c. It states whether the cause is distinct from the 4/7 shard failure. It says whether the red was a flake, a timeout or a real failure.
      proof: "grep: test-slow diagnosis in LEARNINGS.md"
    - claim: The finding cites the CI log evidence it rests on. It states a recommended bounded fix, or 'none', and says whether the open tasks W1-T11051, W1-T9411 and W1-T5147 already cover it.
      proof: "grep: W1-T11051 in LEARNINGS.md"
```

The wording about a “4/7 coverage shard” and “open tasks” above is preserved
as the original contract's wording. It is not a new finding. No contract
text was reconstructed from the diagnosis.

## Incident run and confirmed result

Incident CI run **48384850597**:
https://github.com/craigoley/remudero/actions/runs/48384850597

Incident head: `c16b2f001a73c1028fca7b2cd18285d8fd4b929c`, on
[PR #21946](https://github.com/craigoley/remudero/pull/21946).
The run API and PR API both identify that head and branch
`run-W1-T15158-1796833810176`.
The incident commit and its fixture at lines 438–465 were also read locally;
the fixture's `laneCalls()` awaits build, fix and review calls sequentially.

The [attempt-1 run response](https://api.github.com/repos/craigoley/remudero/actions/runs/48384850597/attempts/1)
reports failure. Its [complete job census](https://api.github.com/repos/craigoley/remudero/actions/runs/48384850597/attempts/1/jobs?per_page=100)
returned all 59 jobs. The failing slow shard is **test-slow-shard (6/7)**,
[job 148592595291](https://github.com/craigoley/remudero/actions/runs/48384850597/job/148592595291).
Its decoded log confirms:

- In “Run the slow tier”, the failing fixture was
  `test/routing/every-assignment-names-its-risk-its-task-class-and-its-prompt-revision.test.ts`.
- At 2026-12-09T19:42:40Z, TAP `not ok 1288` named
  “W1-T12152 criterion 3: the build, fix and review lanes each declare their
  prompt template, so two of their workers given the same template and tools
  record the same revision”.
- `duration_ms: 180872.862144`, `failureType: 'testTimeoutFailure'`,
  and `test timed out after 180000ms` identify a test deadline crossing.
- The final summary reports 2,190 tests, 2,189 passes, zero failures and one
  cancellation. All 142/142 files reported; the runner still emitted
  `REST RUN FAILED (status 1)` because the timed-out test never finished.

The [stable test-slow job 148609199582](https://github.com/craigoley/remudero/actions/runs/48384850597/job/148609199582)
also failed. Its decoded log at 19:44:57Z shows `SHARD_RESULT: failure`
and “a test shard FAILED” in the collapse step.

The [attempt-2 census](https://api.github.com/repos/craigoley/remudero/actions/runs/48384850597/attempts/2/jobs?per_page=100)
also returned all 59 jobs, with the same head. All seven slow shards and
the stable `test-slow` job succeeded. The
[run response](https://api.github.com/repos/craigoley/remudero/actions/runs/48384850597)
reports attempt 2 completed successfully.

## Passing sampled slow jobs at the incident head

The sample read for this recovery consists of these two decoded job logs;
each job's census entry pins the incident head above:

| Attempt | Job read | Observed result |
| --- | --- | --- |
| 1 | [test-slow-shard (4/7), 148592595585](https://github.com/craigoley/remudero/actions/runs/48384850597/job/148592595585) | Passed: 143/143 files, 1,690 tests and passes, zero failures and cancellations. |
| 2 | [test-slow-shard (6/7), 148643813189](https://github.com/craigoley/remudero/actions/runs/48384850597/job/148643813189) | Passed: 142/142 files, 2,190 tests and passes, zero failures and cancellations. The formerly timed-out test is `ok 1288`, `duration_ms: 144123.543487`. |

Thus the sampled slow jobs passed at the incident head, while the first
attempt's shard 6/7 failed at that same head. A passing sample does not
erase the incident. The unchanged-head retry demonstrates observed
flakiness in a test timeout; the logs do not establish which inner operation
consumed the extra time.

## Ledger evidence and remaining uncertainty

Read all 378 supplied rows for run `W1-T16916-1797468941889` in
`.rmd-evidence/W1-T17408.ledger.ndjson` and the accompanying summary.
There are 86 distinct steps. The extraction covers
2026-12-12T00:43:52.575Z inclusive through 2026-12-19T00:43:52.575Z
exclusive, with newest row 2026-12-18T23:16:03.809Z. Its stated source
coverage is one live source, zero plain archives and 96 gzip archives,
with no unread archives. These are supplied extraction measurements;
the host ledger archives were not independently opened.

Relevant rows, located by step and timestamp:

- `report.followups`, 2026-12-17T01:00:32.828Z (line 146), records:
  “Recover W1-T16916’s contract and incident run URL, because the supplied
  record is absent and the sampled slow jobs passed.”
- `pr.opened`, 2026-12-17T01:13:24.811Z, records
  https://github.com/craigoley/remudero/pull/22615.
- `followup.harvested`, 2026-12-17T01:43:37.471Z (line 349), repeats the
  recovery request and links it to that earlier follow-up entry.

Unconfirmed: the identities of the original recon's sampled jobs are not
given by those ledger rows. The table above explicitly identifies the
sample read during this recovery; it does not claim to reconstruct that
earlier sample. The contract, incident run URL, head, failing shard,
180,000 ms timeout, and successful same-head retry were all confirmed
against their named sources. No fixture repair or timeout change is made.


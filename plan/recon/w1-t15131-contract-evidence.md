# W1-T15131 contract and scout evidence

## Recovered contract

[Merged PR #22375](https://github.com/craigoley/remudero/pull/22375) identifies the
task by its `Remudero-Task: W1-T15131` trailer and the head branch
`run-W1-T15131-1797359497923`. The title and acceptance criteria below are
verbatim from the PR body.

> Map which scout records already cover the symptom behind follow-up W1-T9267, and record a verdict before any build is filed
>
> Acceptance:
> - The forensics index carries a section for the follow-up's scout coverage record, and that section names the ledger step behind the follow-up and its rows, or states that the run record cannot be recovered from the ledger | grep: W1-T9267-1795522820076 in docs/forensics/README.md
> - The section maps each of W1-T13107, W1-T9271, W1-T9269, W1-T12439 and W1-T12445 to its one ledger step, and states that no two of them name the same step | grep: redesign.garden_filing_failed in docs/forensics/README.md
> - The section states that a merged scout record's only acceptance is a test-title grep, so merged means built and not that its rows stopped, and says whether the re-derivation gap in W1-T13208 is closed on main | grep: W1-T13208 in docs/forensics/README.md
> - The section says whether commit 2d704acba is the merge of W1-T13107, or states that no tracked file names it so the link stays unverified | grep: 2d704acba in docs/forensics/README.md
> - The section ends with one VERDICT line that either builds nothing new or names the single open record to extend | grep: VERDICT: in docs/forensics/README.md

The exact task ID search in `plan/` at checkout HEAD
`55b965e73354e2b443fefc3fe5f47ab2400f3fa0` found no W1-T15131 record and
resolved W1-T13208 as a control. The supplied
`5135b794028a44cd654864abdb8be6c983cefe0a` resolves locally to the historical
main snapshot used by the investigation. PR #22375 reviewed worker head
`ef3d0449e08f135996167f88332106e0aba04764` and merged as
`323fc6048bbe036baa87347429f03f09e19f15dd`. The merge adds the
[forensic findings](../../docs/forensics/README.md#follow-up-identity-and-ledger-limits).

## Evidence for W1-T15131-1797359497923

The review on PR #22375 recorded five passes, one per criterion above, with
each proof marked `executed_pass`. These are the worker PR's review results.
The [garden entry point](../../src/run-task.ts#L28819) assigns scout ledger
rows a `GARDEN-scout-<epochMs>` run ID and the `DAEMON` task ID. The worker
branch identifies the investigation and provides no join to those garden
runs.

| Ledger evidence sought | Rows and reasons recoverable for the worker run |
| --- | --- |
| `scout.scorecard` pass rows | Unavailable. The accessible evidence contains no run-level join. |
| `scout.record_refused` rows and their `reason` values | Unavailable. The accessible evidence contains no run-level join or refusal reasons. |

The host ledger is outside this checkout's read authority. The forensic
record describes a 141-row extract of five sibling steps that excludes
scout pass, refusal and landing rows. The separate
[December 9–16 scout extract](../../docs/recon/scout-garden-filing-failed.md)
reports 40 scorecards (23 older, 17 newer), all with `blocked: true`,
`actions: 0` and `pr_url: null`. It reports zero `scout.record_refused`,
`scout.garden_filing_failed` and `scout.landing_repeat_skipped` rows, so
there were no reason values in that extract. Its coverage summary reports
one live file, zero plain rotations, 227 gzip rotations and zero unread
archives. The newest selected row was `2026-12-15T21:43:54.756Z`. These
are window totals. Run-level counts and behavior under an attempted filing
remain unknown.

## Coverage and filing decision

| Known symptom | Existing coverage |
| --- | --- |
| Refusal rows overwrite their ledger step or task ID and feed back into scout symptoms | W1-T13285 is retired and names W1-T13428 as its successor. Merged [PR #19230](https://github.com/craigoley/remudero/pull/19230) preserves `scout.record_refused` with `symptom_step`, `refused_task_id` and the recorded reason, and excludes the scout's own rows from its symptom count. |
| Test-only draft re-derivation is refused for `design-invariant-proof` | W1-T13208 adds the missing design invariant before checking refusal. Its criterion 3 exercises the rewrite for located-writer and investigation drafts. [Rewrite-gap audit](../../docs/audits/scout-test-only-rewrite-gap.md#w1-t13208-disposition) |
| Mixed fresh filings and existing-record rewrites fail to land, or a missing rewrite file aborts the pass | W1-T9267 covers both paths in merged [PR #21260](https://github.com/craigoley/remudero/pull/21260). The missing-file refusal reason is `task file is absent from the garden checkout`. This is a code path and fixture result. |

The five sibling steps in the forensic record describe separate failures.
The available evidence identifies no additional run-specific cause to map
to an open task or justify a build. The verdict applies to the evidence
above. Reconsider it when scout rows from observed filing attempts can be
joined to scorecards and landing outcomes by garden run ID, with refusals
grouped by their recorded reasons.

VERDICT: no uncovered cause

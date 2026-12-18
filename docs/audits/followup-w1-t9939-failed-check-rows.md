# Failed-check follow-up evidence review

The requested 31 ledger rows cannot be identified from the supplied corpus.
The existing October reconstruction contains 31 observations, but explicitly
leaves their ledger timestamps unknown and supplies no ledger row IDs. No shared
production defect or production repair scope is established by this examination.

Inspected checkout: `08e1de636286469038a26c7f463640c9973d1a12` on 2026-12-18;
local `origin/main` is three commits ahead, at
`ef21b4deeb5224346a024dd11f64844fe855e49d`. This is a local reference inspection,
not a remote freshness claim. The requested document is absent from that tree, so
none of its four document grep proofs already passes there. The supplied task
contract contains no source file:line citations. Its operator catalog record is
not present in this checkout; this review uses the supplied contract.

## Corpus examined

Supplied ledger rows examined: 140. Target October ledger rows examined: 0.
Secondary report observations inventoried: 31. These are different populations.
**Criterion (a) remains unmet:** counting the report's observations does not
establish examination of the requested ledger rows or recover their identities.
The previous count wording has been removed because it could pass the count grep
without substantiating the required ledger-row examination.

The supplied extract selects `main.health.escalated` from
`2026-11-03T02:25:23.928Z` inclusive to `2026-12-18T02:25:23.928Z` exclusive.
Parsing every JSON line independently yields 140 rows, all with that step;
the oldest is `2026-11-03T05:01:57.101Z`, and the newest is
`2026-12-17T21:03:08.053Z`. There are no October rows in this extract.
The summary records one live file, zero plain rotations, 367 gzip rotations,
and zero unread archives. That coverage applies to the supplied window, not
October. The raw extract remains uncommitted.

Positive control: the first parsed row has SHA
`2c7371e2cadb4cea662db37db6112efb9135caa5`, issue #16438, and
`"failing_checks":["test-slow"]`. The parsed population includes 70 `test-slow`,
82 `ci`, one `main-plan-guard`, and one `main-tripwire` check occurrence;
multiple checks can belong to one row. These counts confirm that check fields
were read, without substituting this later population for the requested cohort.
No supplied row has an explicit row-ID field.

The re-read extract's SHA-256 is
`ef3b15236c60f7ed92522a1de4a0ce20e7a04b964aeb04325e111667d3aee779`.
All 140 JSON objects were parsed, rather than selecting the first 31 matches.
Their complete union of keys is `actor`, `actor_pid`, `branch`, `failing_checks`,
`host`, `issue_url`, `lane`, `met_prs`, `red_pr`, `run_id`, `sha`, `shared_paths`,
`step`, `task_id`, and `ts`. A `run_id` identifies a daemon run, not an individual
ledger row: for example, the extract's first and second observations of issue
#16622 share `DAEMON-1793737148911` but have different SHAs and timestamps.
Neither that run identifier nor a line number in this filtered extract supplies
any missing October ledger ID. The archive counts above are supplied extraction
metadata; the archives themselves were not available for independent examination.

## October observation inventory

The following inventory transcribes the timestamp, issue and check columns of
[the existing cohort report](../../reports/main-health-escalation-observation.md).
The observation numbers below are document ordinals, **not ledger row IDs**.
Each ledger row ID is unavailable. Issue URLs and comment IDs must not be
relabeled as ledger IDs. The report's 12 issue bodies and 19 comments reconstruct
31 observations dated October 11–16; this does not establish an exact ledger join.

| Observation | Reported observation time (UTC) | Issue | Check | Ledger row ID |
| --- | --- | --- | --- | --- |
| 1 | 2026-10-11T11:46:24Z | #10846 | `ci` | unavailable |
| 2 | 2026-10-12T13:33:22Z | #11092 | `ci` | unavailable |
| 3 | 2026-10-12T13:37:05Z | #11092 | `ci` | unavailable |
| 4 | 2026-10-13T16:00:54Z | #11400 | `main-tripwire` | unavailable |
| 5 | 2026-10-13T16:18:16Z | #11408 | `ci` | unavailable |
| 6 | 2026-10-14T19:30:51Z | #11772 | `ci` | unavailable |
| 7 | 2026-10-14T22:43:12Z | #11829 | `ci` | unavailable |
| 8 | 2026-10-15T00:58:41Z | #11871 | `ci` | unavailable |
| 9 | 2026-10-15T13:19:40Z | #12016 | `ci` | unavailable |
| 10 | 2026-10-15T13:23:37Z | #12016 | `ci` | unavailable |
| 11 | 2026-10-15T13:57:47Z | #12016 | `ci` | unavailable |
| 12 | 2026-10-15T14:03:14Z | #12016 | `ci` | unavailable |
| 13 | 2026-10-15T14:08:16Z | #12016 | `ci` | unavailable |
| 14 | 2026-10-15T14:15:43Z | #12016 | `ci` | unavailable |
| 15 | 2026-10-15T14:22:57Z | #12016 | `ci` | unavailable |
| 16 | 2026-10-15T15:07:29Z | #12016 | `ci` | unavailable |
| 17 | 2026-10-15T16:39:41Z | #12077 | `ci` | unavailable |
| 18 | 2026-10-15T16:42:28Z | #12077 | `ci` | unavailable |
| 19 | 2026-10-16T15:13:22Z | #12340 | `ci` | unavailable |
| 20 | 2026-10-16T15:15:29Z | #12340 | `ci` | unavailable |
| 21 | 2026-10-16T17:41:21Z | #12381 | `ci` | unavailable |
| 22 | 2026-10-16T18:29:03Z | #12399 | `ci` | unavailable |
| 23 | 2026-10-16T18:35:59Z | #12399 | `ci` | unavailable |
| 24 | 2026-10-16T18:37:02Z | #12399 | `ci` | unavailable |
| 25 | 2026-10-16T18:48:57Z | #12399 | `ci` | unavailable |
| 26 | 2026-10-16T19:08:58Z | #12399 | `ci` | unavailable |
| 27 | 2026-10-16T19:17:05Z | #12399 | `ci` | unavailable |
| 28 | 2026-10-16T19:24:54Z | #12399 | `ci` | unavailable |
| 29 | 2026-10-16T19:41:43Z | #12399 | `ci` | unavailable |
| 30 | 2026-10-16T19:42:05Z | #12399 | `ci` | unavailable |
| 31 | 2026-10-16T19:42:59Z | #12399 | `ci` | unavailable |

## Shared cause

No single cause is supported by the available evidence. The common event name
and aggregate `ci` check do not identify a failure mechanism. The existing report
names these groups, with different levels of attribution:

- Eight observations at #12016: W1-T9503 fixture ownership failures; the report
  attributes recovery to #12034 after an owner-lookup change.
- Two observations at #12340: token-minting test file failure; underlying cause
  and repair unknown.
- Ten observations at #12399: doctrine path reference test failure; responsible
  repair unknown.
- Eleven remaining observations: ten aggregate `ci` failures and one `main-tripwire`
  observation, without attributable failing-test evidence. These remain unresolved
  cases rather than an inferred fourth root cause.

These are secondary-report groupings, not independent verification of the target
ledger records or their failed-job logs. Their differing signatures prevent a
justified shared-fix recommendation; missing evidence also prevents concluding
that every observation has a distinct cause. Existing dispositions are preserved.

## Production files

No production file is established as needing a fix. Listing the escalation
emitter as a repair target would confuse the reporting surface with the cause.

The inspected existing production paths are `src/lib/main-health-rung.ts` and
`src/lib/escalate.ts`; both exist in the local `origin/main` tree. They are
provenance context, **not recommended fix files**. At this HEAD,
`src/lib/main-health-rung.ts:3189` attempts `repairRedMain`, and line 3202 emits
`main.health.escalated` after an issue URL is returned. Its fields include branch,
SHA, failing check names and issue URL, but no failing-test diagnostic or explicit
ledger row ID. The historical emitter at
`c12dbfc79ae98001451a3e3ad9ac1b64bf52e7c5` was also read from git at lines
2696–2710. The same commit's `src/lib/escalate.ts:1207–1229` appends a duplicate
issue comment and returns the existing URL. Repeated URLs therefore cannot serve
as unique ledger row identifiers. Neither path proves a defect in those files.

## Evidence read

The following are exact excerpts of the checked-in cohort report, not the task
proposal and not newly retrieved CI logs:

> Its shard failed the two W1-T9503 fixture cases.

> The underlying cause and the repair that restored main are unknown.

> failed in `ci-shard (4/8)` at the doctrine path reference test.

They occur in the report's “Disposition and falsifier” section for #12016,
#12340 and #12399 respectively. The report links these first-red jobs:

- #12016: run 38739320374, job 116439592303.
- #12340: run 38915759162, job 117022936079.
- #12399: run 38946416242, job 117127924675.

Those underlying failed-job logs were not supplied or read in this examination;
the quotations establish only what the repository report says. They do not meet
the requirement to quote the target rows' failed-check evidence directly.
The supplied later ledger rows contain check names, not failed-job output.
The separate [correlation report](../forensics/w1-t9939-escalation-check-repair-correlation.md)
also records missing original run identifiers and cannot supply this join.

## Acceptance limits

The target ledger IDs and original failed-check evidence are unavailable within
this session's permitted corpus; operator-host state is outside permitted read
access. Criterion (a) cannot be completed without those 31 records. Criterion
(c) cannot be completed as a justified fix-file list without attributable failure
and repair evidence. Criterion (d) cannot be completed with secondary excerpts
alone. Criterion (b) is addressed by the qualified finding and groups above.
This document records the completed corpus review and its limits; it does not
claim the missing evidence was examined.

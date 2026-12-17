# W1-T9939 failed-check follow-up evidence audit

The supplied evidence does not identify the requested 31-row cohort or establish a shared cause or production fix scope.

Inspection date: 2026-12-17 UTC. Repository head:
`885b8bcbbb63d50677511e76beca55c9db9be010`. On revalidation, locally stored
`origin/main` was `e5779ad7fa` (behind count: 2). This is an incomplete
examination, not a finding that the historical rows or their failures did not exist.

## Rows examined

Rows examined in the supplied extract: **147**, all `main.health.escalated`.
The requested 31 follow-up rows are **not identified**. No arbitrary first, last,
or date-filtered 31 rows have been substituted for them. No ledger row IDs can
be enumerated for that cohort from this extract.

The evidence files read were `.rmd-evidence/W1-T15830.ledger.ndjson` and its
`.summary.json` companion. The ledger extract's SHA-256 is
`c290c4aacffca70eb28bd646835ecca7c21ef9c0e798eb6626a854179a77a90a`.
All 147 JSON lines parsed. Every row has `ts`, `run_id`, `sha`, `failing_checks`
and `issue_url`; none has an explicit row ID, cohort membership, failed-check
log, or failure message. The 69 distinct `run_id` values identify daemon runs,
not individual rows. Physical line numbers below are extract locators, not
invented ledger IDs.

The summary reports a window from `2026-11-02T05:04:56.211Z` inclusive to
`2026-12-17T05:04:56.211Z` exclusive, reading 1 live source, 0 plain archives
and 362 gzip archives, with no unread archives. The newest extracted timestamp
is `2026-12-16T20:46:58.111Z`. These controls establish coverage of that extraction,
not recovery of the historical follow-up selection. Host state was not read;
it is outside this worker's permitted filesystem access.

### Historical window verified from git

The 31-row count predates the supplied extract. The original W1-T9939 record
already contains it in commit
[`c12dbfc79ae98001451a3e3ad9ac1b64bf52e7c5`](https://github.com/craigoley/remudero/commit/c12dbfc79ae98001451a3e3ad9ac1b64bf52e7c5),
whose author and commit timestamps are `2026-10-16T20:45:53Z`.
`git log --all -- plan/tasks.d/W1-T9939-scout-main-health-escalated.yaml`
identifies that as the earliest filing commit in the available history.
The file was read at that commit, rather than inferring the window from a
November redispatch or the current task's extraction date.

At the same commit, `src/lib/scout-gardener.ts` establishes how the count was
produced:

- Line 36: `export const SCOUT_WINDOW_MS = 7 * 24 * 3_600_000;`
- `scoutInventory` takes `nowMs` from `sources.clock.now()` and passes it to
  `scoutSymptoms` with ledger rows since `nowMs - SCOUT_WINDOW_MS`.
- `scoutSymptoms` counts timestamps between `nowMs - SCOUT_WINDOW_MS` and
  `nowMs`, splitting at `nowMs - SCOUT_WINDOW_MS / 2`.
- `scoutShard` renders `symptom.total` into the title. The original record's
  counts are 3 in the older half and 28 in the newer half.

These reads establish that the original 31 refers to the filing-time window,
approximately October 9–16. The filing commit timestamp is not the captured
scout clock; the exact endpoints remain unavailable. A recovery starting around
October 26, as suggested in the review, would still miss the original window.
The supplied extract starts November 2 and cannot recover that population.
The later November 2 risk ruling also describes a fresh observation of 32
occurrences, not an enumeration of the original 31. Neither observation supplies
individual row IDs or failed-check logs. This is window provenance, not evidence
that the original 31 rows have been examined.

## Shared cause

**Undetermined.** Neither one shared cause nor independent causal groups can be
established from check names alone. The available extract has these observable
check-name groups; they describe all 147 supplied rows, not the missing 31-row
cohort:

| Check set (order ignored) | Rows |
| --- | ---: |
| `ci` | 65 |
| `test-slow` | 58 |
| `ci`, `test-slow` | 14 |
| `coverage-ratchet` | 7 |
| `coverage-ratchet`, `test-slow` | 1 |
| `main-plan-guard` | 1 |
| `main-tripwire` | 1 |
| Total | 147 |

Counting individual check occurrences instead gives `ci`: 79, `test-slow`: 73,
`coverage-ratchet`: 8, `main-plan-guard`: 1, and `main-tripwire`: 1. The total
162 counts check occurrences, not rows. Different check names do not prove
different causes, and a repeated check name does not prove a common cause.

## Production files

**Required fix files: UNKNOWN.** No production change is justified by the
available evidence. No new production file is declared.

The existing `src/lib/main-health-rung.ts` was inspected at the repository head:
`repairRedMain` is attempted before `tryEscalateAsync`; lines 3202–3208 emit
`main.health.escalated` only when an issue URL is returned, with the branch,
SHA, failing check names, issue URL and optional PR metadata. This verifies the
producer of the supplied event fields. It identifies an observation surface,
not the production files responsible for the failed checks. Assigning its
path as the repair scope would confuse the reporter with the failure's cause.

## Evidence read

The following are exact field excerpts from the supplied ledger, with their
physical line locators. They are the failure-related evidence actually available;
they are not check-log excerpts or a paraphrase of a proposal.

| Extract line | Exact timestamp field | Exact failed-check field | Exact issue field |
| --- | --- | --- | --- |
| 1 | `"ts":"2026-11-02T16:37:42.669Z"` | `"failing_checks":["test-slow"]` | `"issue_url":"https://github.com/craigoley/remudero/issues/16216"` |
| 3 | `"ts":"2026-11-02T20:45:07.995Z"` | `"failing_checks":["coverage-ratchet"]` | `"issue_url":"https://github.com/craigoley/remudero/issues/16247"` |
| 13 | `"ts":"2026-11-03T21:44:21.576Z"` | `"failing_checks":["ci"]` | `"issue_url":"https://github.com/craigoley/remudero/issues/16622"` |
| 24 | `"ts":"2026-11-09T18:18:38.030Z"` | `"failing_checks":["main-plan-guard"]` | `"issue_url":"https://github.com/craigoley/remudero/issues/17539"` |
| 109 | `"ts":"2026-12-02T04:16:08.599Z"` | `"failing_checks":["main-tripwire"]` | `"issue_url":"https://github.com/craigoley/remudero-ops/issues/2374"` |

Issue bodies and historical check logs were not read. The URLs alone cannot
supply an exception, failed assertion, check attempt, or repair outcome. The
extract contains PR metadata on 21 rows, which likewise does not identify the
31 follow-up rows or attribute their failures.

The authoritative task record was reopened through the connected GitHub reader
at `craigoley/remudero-ops`, path
`plan/tasks.d/W1-T15830-examine-the-31-failed-check-follow-up-rows-and-record-one-shared-cause-a.yaml`.
It supplied no source file:line citations to revalidate. This report's path is
absent on the locally stored `origin/main`, so none of its four acceptance
proofs already passes there. The current event producer was read directly,
rather than relying on a prior report's line number.

The missing evidence is the original cohort's 31 ledger row identifiers and
selection, together with the failed-check evidence associated with each row.
Without that join, this audit cannot truthfully claim the requested enumeration,
causal grouping, or repair scope. Existing escalation and PR dispositions have
not been reclassified.

## Acceptance status

Revalidation of the supplied extract reproduced the 147-row count and SHA-256
above. The reported fast-preflight failure is substantive: criterion (a)
requires an examined cohort of 31 rows, each named by ledger row ID. Neither
the cohort selector nor those IDs is present in the supplied evidence. Adding
the expected count as a purported finding would misrepresent what was read.
Historical source now establishes the approximate original window above, but
does not supply its rows. Re-extraction from the operator's historical ledger
and recovery of the original scout clock are still required; this session
cannot read the operator state path under its explicit filesystem restriction.

Criteria (b) and (c) also remain unestablished: the check-name groups are
observations, not causal groups or a justified production repair scope.
Criterion (d) remains unestablished for the requested cohort: the quoted
ledger fields are authentic, but the target rows' failed-check logs are absent.
The three section-heading matches do not establish those substantive claims.

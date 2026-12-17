# W1-T15830 failed-check evidence examination

The requested 31-row examination is blocked: the supplied export covers a later period.
No shared failure mechanism or production repair scope is established.

Examined on 2026-12-17 at checkout
`439c6b97a824f51e0f09beae0c252c4f8b055e05`. At re-examination, local `origin/main` was
`d1287fce964ace64fb08c06095f11cd9df0c3fad`, nine commits ahead. The target
document was absent from that ref, so none of its four acceptance greps already
passed. No production behavior or escalation disposition is changed by this report.

## Cohort and row identities

Rows examined in the supplied export: **148**. Historical cohort rows identified:
**0 of 31**; historical cohort rows examined: **0 verified**. These counts describe
evidence recovered by this examination, not an absence of historical events.
The supplied export does not identify those rows or provide their ledger row IDs.
The earlier draft included the expected count as a quoted, unverified acceptance
statement. That text match did not establish examination and has been removed.

All 148 JSON records were parsed, covering 125 distinct SHAs, 73 issue URLs and
70 daemon run IDs. Every record has `step: main.health.escalated`; none contains
an explicit ledger row ID, failed-job log, assertion diagnostic, or a reference
to the historical 31-row selection. Run IDs identify runs, not individual rows:
the first two records share a run ID and SHA but name different checks.
Export line numbers below are locators only, not invented ledger IDs.

The supplied coverage summary reports the half-open window
`2026-11-02T19:22:49.724Z` to `2026-12-17T19:22:49.724Z`, with one live source,
zero plain rotations and 369 gzip rotations read, and no unread archives.
The newest exported event is `2026-12-17T14:23:45.386Z`, leaving almost five
hours before the window end unobserved. These are extraction metadata, not a
claim that this session read the operator's ledger archives directly.

The original scout filing is visible in
[PR #12446](https://github.com/craigoley/remudero/pull/12446), created October 16,
2026. Its historical task snapshot can be inspected at
`1697ab4947d3d59de8b7bbf92a401ae14f373cc8` under
`plan/tasks.d/W1-T9939-scout-main-health-escalated.yaml`.
The supplied export begins after that filing; its 148 newer events cannot be
substituted for a historical cohort merely because they share the event name.
The recovered W1-T15830 task record supplies no individual row list or
source file:line citations to revalidate.

The original filing was independently read from commit
`e521080d455a1625e0f7c361aea021d6a5b00c5e`, dated `2026-10-16T21:22:58Z`,
at the same task path. The oldest supplied event is
`2026-11-02T20:43:33.812Z`. Thus this export cannot cover the seven days
preceding the October filing. No subset of its 148 rows has been established as
the requested cohort.

| Required evidence | Recovered evidence | Limit |
| --- | --- | --- |
| Identity of each historical row | No historical row IDs or selection mapping | Export positions and run IDs cannot identify the 31 |
| Failed-check diagnostics for each row | Check labels on 148 later events | Labels cannot establish assertions, components or causes |
| Repair files supported by those diagnostics | Reporting producer verified in source | An emitter location does not establish a repair target |

All 148 records were read as JSON, rather than searched only for expected words.
The union of their field names is `actor`, `actor_pid`, `branch`, `failing_checks`,
`host`, `issue_url`, `lane`, `met_prs`, `red_pr`, `run_id`, `sha`, `shared_paths`,
`step`, `task_id`, and `ts`. There is no row-ID or failed-job-log field in that
schema. The shared run ID in the first two quoted records below is a positive
control showing why assigning run IDs to individual rows would be incorrect.

## Shared cause

**Unknown.** The evidence does not establish either one shared cause or multiple
independent causes for the historical 31. The available check-label groups are:

| Label present in supplied row | Rows |
| --- | ---: |
| `ci` | 81 |
| `test-slow` | 72 |
| `coverage-ratchet` | 8 |
| `main-plan-guard` | 1 |
| `main-tripwire` | 1 |

These groups overlap: there are 163 label occurrences in 148 rows. They describe
reporting surfaces, not demonstrated causes. In particular, `ci` and `test-slow`
can aggregate failures from different components. A shared event name does not
justify suppressing escalations or changing a threshold.

## Production files

**Required fix files: UNKNOWN.** No production file is justified as a repair
target by the recovered evidence. The following existing files trace the reporting
path; they are not a proposed fix list:

- `src/cli/commands/daemon.ts:2270` supplies `readCiFailures` through
  `fetchCiFailuresAsync`, using the production owner, repository and rollup.
- `src/lib/main-health-rung.ts:3202` emits `main.health.escalated` after a repair
  has not handled the red and escalation returns an issue URL. Its payload names
  checks and the issue, without embedding failed-check diagnostics.

Both paths and these statements were checked at HEAD and local `origin/main`.
The emitter also exists at line 3031 in
`cf173187608bc0eea2d27610b82f661306179fcd`, read with `git show` from this checkout.
That source location proves where reporting occurs, not which component caused
any historical failure. The runtime diagnostic producer exists; the supplied
event export does not preserve its output.

## Evidence read

The local inputs were `.rmd-evidence/W1-T15830.ledger.ndjson` and its sibling
`W1-T15830.summary.json`. The ledger export SHA-256 is
`3e67c355d614f6d16426b9108eeeb06754eb225604709980f08c37d803f5c6f3`.
The raw export remains uncommitted.

Verbatim field excerpts from the export, rather than proposal text:

| Export line | Timestamp | Run ID | SHA | Quoted failed-check field | Issue |
| --- | --- | --- | --- | --- | --- |
| 1 | 2026-11-02T20:43:33.812Z | DAEMON-1793643571744 | 12783785aa7cb48b6cfefbe64c91ef2fd1994e1f | `"failing_checks":["test-slow"]` | [#16247](https://github.com/craigoley/remudero/issues/16247) |
| 2 | 2026-11-02T20:45:07.995Z | DAEMON-1793643571744 | 12783785aa7cb48b6cfefbe64c91ef2fd1994e1f | `"failing_checks":["coverage-ratchet"]` | [#16247](https://github.com/craigoley/remudero/issues/16247) |
| 148 | 2026-12-17T14:23:45.386Z | DAEMON-1797516452699 | 010b1c28178fe86a9f50f4d34593e270aa06ecb7 | `"failing_checks":["ci"]` | [ops #4778](https://github.com/craigoley/remudero-ops/issues/4778) |

These fields are the only failed-check evidence supplied, not failure logs.
The summary's `"rows": 148` and `"unreadArchives": []` provide controls for
parsing the supplied corpus; they do not prove coverage of the original cohort.
No exact-head failed-job diagnostics attributable to the historical 31 were
recovered, so no such diagnostic can honestly be quoted here.

The existing [W1-T9939 correlation report](../forensics/w1-t9939-escalation-check-repair-correlation.md)
also records missing original case evidence, but concerns a different run. It is
not used as a substitute case list or as failure evidence for this examination.

The common-cause hypothesis remains untested. Two identified original rows with
exact-head logs demonstrating independent mechanisms and separate successful
repairs would falsify it. Check labels alone cannot evaluate that falsifier.

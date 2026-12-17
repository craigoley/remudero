# W1-T9939 failed-check follow-up evidence audit

The supplied ledger extract does not identify the requested 31-row cohort. A shared cause and a production repair scope remain unestablished.

Inspection date: 2026-12-17 UTC. Source inspection uses checkout
`5dd528cebaab3f048f322f976656317c526efdea`. The locally available `origin/main`
was `6be9242462706583f60e6fc9ff503277191f67b5`, one commit ahead. The requested
document is absent from that main tree, so none of its four acceptance greps
already passes there. No source changes accompany this audit.

## Rows examined

Rows examined: 148 supplied escalation records; the requested 31 records are
not individually identified. This is an incomplete examination of the requested
cohort, not a claim that 31 rows were examined or that those rows do not exist.

Criterion (a) remains unverified. Completing it requires the operator's original
31-row ledger inventory, its row identifiers (or documented identity convention),
and the selector that relates that inventory to the follow-up cohort. The staged
November–December extract cannot establish the October inventory. Associated
failed-check logs must also be tied to those rows before assigning causes or
production repair files. An acceptance grep cannot replace that evidence.

Every JSON line in the staged extract was parsed. Its summary describes the
half-open interval `2026-11-02T10:46:02.484Z` through
`2026-12-17T10:46:02.484Z`: 1 live ledger, 0 plain rotations, 365 gzip rotations,
and no unread archives. There are 148 records, all with step
`main.health.escalated`. The oldest supplied timestamp is
`2026-11-02T16:37:42.669Z`; the newest is `2026-12-17T05:57:22.608Z`.
This verifies the supplied interval, not coverage of earlier records or the
operator's complete history.

The first row is a positive control: timestamp `2026-11-02T16:37:42.669Z`,
run `DAEMON-1793631896186`, SHA `b07c5d9b690433412058ade0490e4b9ef4c12711`,
issue [#16216](https://github.com/craigoley/remudero/issues/16216), and check
`test-slow`. The extract contains no October timestamps. The existing
[cohort observation report](../../reports/main-health-escalation-observation.md)
reconstructs 31 October observations from GitHub, while explicitly leaving their
ledger write timestamps unknown. Its issue/comment identifiers cannot supply
missing ledger row ids. That reconstruction is not substituted for the target
run's ledger inventory.

None of the 148 staged records contains an `id`, `row_id` or `ledger_id` field.
All contain `ts`, `host`, `actor_pid`, `run_id`, `task_id`, `step`, `lane`,
`branch`, `sha`, `failing_checks`, `issue_url` and `actor`; 22 additionally contain
`red_pr`, `met_prs` and `shared_paths`. A daemon run id can repeat across rows.
Extract line numbers are local positions, not established ledger row ids.
There is no supplied mapping selecting 31 of these records. Selecting the first
31, inventing ids or using a matching total from another interval would change
the population under examination.

## Shared cause

**Unknown: the available evidence does not establish either one shared cause
or a causal partition of the requested 31 rows.** Recurrence of an escalation
event alone is insufficient to choose a component to repair.

The supplied 148 records have these observable check-name groups:

| Reported failing check | Records naming it |
| --- | ---: |
| `ci` | 80 |
| `test-slow` | 73 |
| `coverage-ratchet` | 8 |
| `main-plan-guard` | 1 |
| `main-tripwire` | 1 |

These are overlapping groups: 163 check occurrences across 148 records. They
are not root-cause groups, nor counts for the unavailable 31-row cohort. The
extract contains no failing assertion, log excerpt, check-run id or repair
outcome. Check names alone cannot distinguish test defects, implementation
defects, infrastructure failures or different failed jobs inside `ci`.

The historical source at `cf173187608bc0eea2d27610b82f661306179fcd` was read
from this checkout. Its `src/lib/main-health-rung.ts:3031` emits
`main.health.escalated` after an escalation returns an issue URL. The same
producer exists at line 3202 at the inspection head and the inspected main ref.
It copies `observation.failingChecks` to `failing_checks`; it does not emit a
root-cause diagnosis or the failed-check logs in this event. Locating this
producer confirms the reporting path, not that it caused the failures.

## Production files

**Required repair files: unknown; no production repair is justified yet.**

`src/lib/main-health-rung.ts` exists on the inspected main ref and is the
verified escalation producer described above. It is an evidence location,
not an established fix target. The 22 rows' optional `shared_paths` describe
overlapping PR paths; overlap alone does not establish that those files need
repair. No new production file is declared by this audit.

## Evidence read

The following are verbatim field excerpts from the supplied ledger, not from
the task proposal. The local evidence files remain uncommitted.

| Extract line | Timestamp | SHA | Quoted failed-check field | Recorded issue |
| --- | --- | --- | --- | --- |
| 1 | `2026-11-02T16:37:42.669Z` | `b07c5d9b690433412058ade0490e4b9ef4c12711` | `"failing_checks":["test-slow"]` | [#16216](https://github.com/craigoley/remudero/issues/16216) |
| 2 | `2026-11-02T20:43:33.812Z` | `12783785aa7cb48b6cfefbe64c91ef2fd1994e1f` | `"failing_checks":["test-slow"]` | [#16247](https://github.com/craigoley/remudero/issues/16247) |
| 3 | `2026-11-02T20:45:07.995Z` | `12783785aa7cb48b6cfefbe64c91ef2fd1994e1f` | `"failing_checks":["coverage-ratchet"]` | [#16247](https://github.com/craigoley/remudero/issues/16247) |

Lines 2 and 3 share a SHA, run id and issue URL while naming different checks.
This demonstrates why neither a SHA nor an issue URL uniquely identifies a
ledger row. These quotes establish only the reported checks. The linked issues
were not read as failure logs in this examination, and no exact-head failure
signature is inferred from them.

The staged coverage summary also states:

```json
"rows": 148,
"sourcesRead": {
 "live": 1,
 "plain": 0,
 "gzip": 365
},
"unreadArchives": [],
"newestTs": "2026-12-17T05:57:22.608Z"
```

The absent target inventory prevents naming each of its ledger row ids. The
absent associated failure logs prevent quoting the evidence needed for a causal
finding or a justified repair-file list. This audit preserves those unknowns
and all existing incident dispositions.

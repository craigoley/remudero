# Failed-check follow-up row examination

The supplied evidence does not recover the original 31-row cohort, establish a shared cause,
or justify production repair files. This audit preserves the measured evidence and its limits.

## Rows examined

Actual rows examined: 147 supplied `main.health.escalated` records. Original cohort examined: UNKNOWN.
The requested 31 rows cannot be enumerated by ledger row id from this extract: none of its
147 records has an `id`, `row_id`, or `ledger_id` field, and no cohort membership list is supplied.
Extract line numbers are local positions, not recovered ledger identities.

Inspection HEAD: `3d760ea2672ad1ebcb4ab0d99a14362e4a6215bb`.
Local `origin/main`: `828e86e7cb`, one commit ahead of HEAD when checked.
The requested output path is absent on that ref, so none of its four acceptance greps
already passes there. No live remote-head equivalence is claimed.

The input files read were `.rmd-evidence/W1-T15830.ledger.ndjson` and its accompanying
`W1-T15830.summary.json`. They remain uncommitted. Parsing every nonempty NDJSON line produced:

| Measurement | Result |
| --- | --- |
| Parsed rows / rows with the selected step | 147 / 147 |
| Distinct issue URLs / distinct head SHAs | 72 / 124 |
| First / newest extracted timestamp | 2026-11-02T16:37:42.669Z / 2026-12-16T20:46:58.111Z |
| Requested extraction window | 2026-11-02T02:24:16.316Z inclusive to 2026-12-17T02:24:16.316Z exclusive |
| Sources read, as reported by extraction summary | 1 live, 0 plain, 362 gzip |
| Unread archives, as reported by extraction summary | 0 |

The 147 parsed step matches are the positive control for the field census, including the
absence of explicit row ids and failure-log fields. Archive coverage is reported by the
supplied extraction receipt; this worker did not independently open host archives.
The newest timestamp precedes the window end, so the receipt does not establish events
after December 16 at 20:46:58.111Z.

The original W1-T9939 record is readable in this checkout at
`1697ab4947d3d59de8b7bbf92a401ae14f373cc8:plan/tasks.d/W1-T9939-scout-main-health-escalated.yaml`.
It already describes the 31-row trailing-seven-day population and carries a November 3
refusal annotation. This establishes an earlier 31-row observation, but not that the
follow-up reused exactly those members. Selecting 31 recent rows, or all rows before
November 29, would not recover its membership. The extract's November 2 start cannot
cover the original scout's seven-day observation window.
Neither the original record nor the recovered follow-up record enumerates ledger row ids.

### Cohort boundary check

Filtering the parsed extract through the original scout's last recorded occurrence,
`2026-11-02T21:18:26.378Z` inclusive, yields only 10 records. The remaining 137 are later
observations and cannot fill that earlier observation's missing members. The 10 available
records are individually located below by extract line and timestamp; these locators
are not ledger row ids and do not establish original cohort membership.

| Extract line | Timestamp (UTC) | Failed checks | Issue |
| ---: | --- | --- | --- |
| 1 | 2026-11-02T16:37:42.669Z | test-slow | #16216 |
| 2 | 2026-11-02T20:43:33.812Z | test-slow | #16247 |
| 3 | 2026-11-02T20:45:07.995Z | coverage-ratchet | #16247 |
| 4 | 2026-11-02T20:47:45.933Z | coverage-ratchet | #16247 |
| 5 | 2026-11-02T20:49:43.748Z | coverage-ratchet | #16247 |
| 6 | 2026-11-02T20:54:22.430Z | coverage-ratchet | #16247 |
| 7 | 2026-11-02T20:57:27.619Z | coverage-ratchet | #16247 |
| 8 | 2026-11-02T21:00:04.197Z | coverage-ratchet | #16247 |
| 9 | 2026-11-02T21:04:10.998Z | coverage-ratchet | #16247 |
| 10 | 2026-11-02T21:18:26.378Z | coverage-ratchet, test-slow | #16247 |

The historical scout record also disagrees with itself: its title and rationale count
31 (3 older plus 28 newer), while its later risk ruling counts 32. Neither count supplies
identities. Choosing the first 31 extract lines would include later events and would
conceal this unresolved discrepancy.

## Shared cause

**Shared cause unproven.** The evidence does not establish either one common mechanism
or that no single mechanism fits. Check names support these provisional observation groups
across the supplied 147 rows, not causal groups for the unidentified 31:

| Failed-check label | Rows containing that label |
| --- | ---: |
| `ci` | 79 |
| `test-slow` | 73 |
| `coverage-ratchet` | 8 |
| `main-plan-guard` | 1 |
| `main-tripwire` | 1 |

These counts overlap: one row can name several checks. A shared event name or check label
does not identify a failing test, assertion, component, or repair. The extract contains no
failed-check output, check-run ids, or repair outcomes with which to resolve those questions.
The recurrence investigation doctrine requires preserving those unknowns and original
dispositions rather than converting a recurrence count into a diagnosis.

The boundary check does not resolve that diagnosis: eight of the 10 older available
records name `coverage-ratchet`, three name `test-slow`, and one names both. Those are
check labels, not independent causes. Even the repeated issue #16247 spans multiple
heads and both labels; grouping by issue would not establish one failure mechanism.

## Production files

**Required repair files: UNKNOWN; no production change is justified by this evidence.**

`src/lib/main-health-rung.ts` exists on the inspected `origin/main` and emits the event
at line 3202, after a repair attempt and a successful escalation returning an issue URL.
Its logged payload contains the branch, SHA, check names, issue URL and optional PR metadata.
It does not log the failure output in this event. At the earlier follow-up inspection SHA
`cf173187608bc0eea2d27610b82f661306179fcd`, read with `git show`, that emitter is at line 3031.
The current and historical symbols exist; the emitter's location identifies the reporting
surface, not the production component needing repair. It is therefore not a proposed fix file.

## Evidence read

These are verbatim fragments from actual extracted records, not proposal text or failure logs:

The union of keys across all 147 parsed records is `ts`, `host`, `actor_pid`, `run_id`,
`task_id`, `step`, `lane`, `branch`, `sha`, `failing_checks`, `issue_url`, `red_pr`,
`met_prs`, `shared_paths`, and `actor`. This field census confirms that the supplied
records carry neither explicit ledger identities nor failure output; the available
`run_id` identifies a daemon run, which can emit multiple records.

- Extract line 1: `"ts":"2026-11-02T16:37:42.669Z"`,
  `"sha":"b07c5d9b690433412058ade0490e4b9ef4c12711"`,
  `"failing_checks":["test-slow"]`,
  `"issue_url":"https://github.com/craigoley/remudero/issues/16216"`.
- Extract line 3: `"ts":"2026-11-02T20:45:07.995Z"`,
  `"sha":"12783785aa7cb48b6cfefbe64c91ef2fd1994e1f"`,
  `"failing_checks":["coverage-ratchet"]`,
  `"issue_url":"https://github.com/craigoley/remudero/issues/16247"`.
- Extract line 10: `"ts":"2026-11-02T21:18:26.378Z"`,
  `"sha":"116c844f7230149823baa29a9cf3b5efa5815b21"`,
  `"failing_checks":["coverage-ratchet","test-slow"]`,
  `"issue_url":"https://github.com/craigoley/remudero/issues/16247"`.

These quotations prove the available record shape and overlapping check groups. They do not
prove membership in the 31-row cohort or explain any failure. No failed-check log was supplied,
so no triggering assertion or error output can be quoted honestly.

The follow-up catalog record was recovered through the connected GitHub reader at ops tree
`a4d3eeff497c675de733c248d14b9b3ebf500b2c` (recursive response: `truncated: false`).
It contains no source file:line citations requiring revalidation and no cohort identifiers.
The related existing report `docs/forensics/w1-t9939-escalation-check-repair-correlation.md`
concerns a different December 2 run; its missing-corpus finding cannot substitute for this
cohort. Host ledger access is restricted in this worker environment and was not bypassed.

The remaining evidence needed to complete this examination is the original cohort's 31
ledger identities and records, its exact observation bounds, and the associated exact-head
failed-check output. Until those are supplied, criteria requiring an enumerated cohort,
a causal conclusion, required repair files, and quoted failure output remain unresolved.

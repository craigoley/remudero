# W1-T9939 failed-check follow-up evidence

The requested 31-row examination remains incomplete. The available extract contains
139 later escalation records, without ledger row IDs or failure logs. It does not
identify the original 31 rows. A shared cause and corrective production file list
cannot be established from this evidence.

Inspection date: 2026-12-18 UTC. Checkout HEAD and cached `origin/main` both resolve
to `e2de163ec753c02b376e9bcc9f0ce3d8d67a966d` (behind-count 0). The requested
document is absent from that main tree, so none of its four acceptance proofs
already passes. The task record was opened through the connected GitHub API;
it contains no source file:line citations to revalidate.

## Rows examined

**Requested cohort examined: unverified.** None of the original 31 follow-ups
can be named by ledger row ID from the supplied extract. The requested count
is not an observed result and is not reported as one.

Actual rows examined: 139 available `main.health.escalated` records; the requested
31-row cohort and its individual ledger row IDs are unavailable. No substitute
row IDs have been invented from timestamps, run IDs, SHAs or issue numbers.

The supplied, uncommitted evidence extract and coverage summary were both read.
Every NDJSON line parsed successfully. The coverage summary reports a window of
`2026-11-03T15:59:17.963Z` inclusive to `2026-12-18T15:59:17.963Z` exclusive,
with 1 live source, 0 plain archives, 375 gzip archives and 0 unread archives.
Observed timestamps range from `2026-11-03T18:40:03.363Z` to
`2026-12-17T21:03:08.053Z`; records are not globally timestamp-sorted.
There are 72 distinct issue URLs and 21 records carrying PR/path attribution.
Across all 139 records, neither `id` nor `row_id` is present. Their field union
also contains no failure-log or follow-up-disposition field. The 139 matching
step records are the positive control for this field inspection.

The complete top-level field union is `ts`, `host`, `actor_pid`, `run_id`,
`task_id`, `step`, `lane`, `branch`, `sha`, `failing_checks`, `issue_url`,
`actor`, `red_pr`, `met_prs`, and `shared_paths`. Repeated daemon run IDs
identify processes, and issue URLs identify escalation destinations; neither
establishes a unique original ledger row. Selecting 31 records from this
different population would not recover the requested cohort.

The reviewer-requested row-ID check was repeated against every parsed record,
not just the excerpts below: 139 records have the selected event name, zero
have an `id` field, and zero have a `row_id` field. This establishes the absence
of those fields in this extract only; it does not establish that the original
host records lack identifiers. No original cohort member has been verified.

The historical task at core commit
`1697ab4947d3d59de8b7bbf92a401ae14f373cc8` already names the 31-row symptom
and contains a refusal dated `2026-11-03T05:43:31.886Z`, before the extract's
window starts. Reading that committed record establishes a temporal mismatch;
it does not recover individual cases. The supplied rolling window cannot be
treated as the original cohort. The existing
[escalation correlation report](../forensics/w1-t9939-escalation-check-repair-correlation.md)
examines a different run and likewise supplies no case mapping for this audit.

## Shared cause

**Unknown.** The evidence establishes neither one common cause nor that no
single cause fits. The available records separate into the following observed
check-name groups, rather than proven root-cause groups:

| Failed checks, treated as an unordered set | Records |
| --- | ---: |
| `ci` | 68 |
| `test-slow` | 55 |
| `ci`, `test-slow` | 14 |
| `main-plan-guard` | 1 |
| `main-tripwire` | 1 |
| Total | 139 |

Different check names may share a cause; one check name may conceal unrelated
failures. Recurrence alone cannot distinguish those possibilities. Original
dispositions and reasons remain unknown, rather than being replaced by later
task refusals, issue reuse or eventual check success.

## Production files

**Corrective files: not established.** No production edit is justified by the
available records. In particular, locating an escalation emitter does not prove
that the emitter caused the failed checks.

Verified production observation point, present on main:

- `src/lib/main-health-rung.ts`: `main.health.escalated` is emitted at line 3202
  of the inspected HEAD. It records `branch`, `sha`, `failing_checks`,
  `issue_url` and conditional PR metadata after the repair/escalation path.
  This is an evidence producer, not a proposed fix location.

The corresponding emitter was also read directly from checkout history at
`cf173187608bc0eea2d27610b82f661306179fcd`: line 3031 has the same event
and payload fields. The historical symbol has not disappeared; its line moved.
Neither inspection identifies a failed test or a corrective component.

## Acceptance status

| Criterion | Evidence-supported result |
| --- | --- |
| 1: examine and identify the 31 rows | Unresolved: no original row IDs or cohort mapping recovered. |
| 2: shared cause or separate causal groups | Unresolved: check-name counts do not establish failure mechanisms. |
| 3: files required by the corrective fix | Unresolved: an emitter location does not identify corrective files. |
| 4: quote the failed-check evidence read | Field excerpts are quoted below, limited to the available extract. |

The first criterion's literal count proof intentionally has no match in this
document. The other three heading proofs match, but headings alone do not
establish the causal findings or corrective scope. This audit remains incomplete.

## Evidence read

Reinspection used these exact supplied artifacts (SHA-256):

| Artifact | Digest |
| --- | --- |
| Supplied ledger extract | `fabb6b24b75f1222584c6bc24b0ba4dbdf5334c3bbe2c5d79d6cb84540bdbbe2` |
| Supplied coverage summary | `769183491ac734bf517b30e88f76e402664252f25fadb81c20a99d6e2cc6d15c` |

The connected ops catalog was re-read at
`9ff18740d1e8f1c6cbc39d38279563790b27f931`. Its complete recursive tree
reported `truncated: false`; both the current task record and the W1-T9939
record were opened. Neither record enumerates the original ledger row IDs or
contains the failed-check logs. Their titles and scope refusals are discovery
evidence, not substitutes for the missing records. Local `git show` also
confirmed the historical emitter at line 3031 of
`cf173187608bc0eea2d27610b82f661306179fcd`; the current emitter remains at
line 3202. These reads do not establish a corrective production file.

The following are verbatim failed-check field excerpts from parsed ledger
records, identified here by their timestamps and issue URLs for traceability.
These locators are not ledger row IDs and do not claim membership in the missing
31-row cohort. No proposal text is used as failure evidence.

| Timestamp | Issue | Verbatim field |
| --- | --- | --- |
| `2026-11-03T18:40:03.363Z` | [#16588](https://github.com/craigoley/remudero/issues/16588) | `"failing_checks":["test-slow"]` |
| `2026-11-03T21:44:21.576Z` | [#16622](https://github.com/craigoley/remudero/issues/16622) | `"failing_checks":["ci"]` |
| `2026-11-15T08:16:05.654Z` | [#18636](https://github.com/craigoley/remudero/issues/18636) | `"failing_checks":["ci","test-slow"]` |
| `2026-11-09T18:18:38.030Z` | [#17539](https://github.com/craigoley/remudero/issues/17539) | `"failing_checks":["main-plan-guard"]` |
| `2026-12-02T04:16:08.599Z` | [ops #2374](https://github.com/craigoley/remudero-ops/issues/2374) | `"failing_checks":["main-tripwire"]` |

These excerpts support the check-group census only. They contain no failing
assertion, stack trace, check-run ID or repair outcome. Linked issue contents
were not read and are not asserted as supporting evidence. Host ledger access
is denied in this session; no attempt was made to bypass that restriction.
The extract remains uncommitted.

Completion requires an authorized export identifying all 31 original ledger
rows and their associated exact-head failure logs and original dispositions.
Until those inputs are available, the row-by-row examination, causal grouping
and corrective file list remain unresolved. Two recovered cases with independent
failure mechanisms would falsify attribution based solely on this shared event;
a common cause requires affirmative mechanism evidence across the actual cohort.

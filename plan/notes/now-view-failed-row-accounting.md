# Historical now-view failure row accounting

row-accounting total: 25 historical rows claimed in the filing; individual identities and dispositions remain unverified because the original extraction is unavailable.

row-accounting conclusion: UNKNOWN — the reproduced plan failures have not been shown to account for the historical 25-row population; its row identities and exact errors are unavailable here.

This is an evidence-boundary report, not a completed row-by-row attribution.
The historical claimed population is 25; rows from that population independently
examined in this run: **unmeasured**. Neither matches nor unmatched counts are
measured. In particular, unavailable evidence is not 25 demonstrated mismatches,
and a missing extraction is not a zero-row ledger query.

## Verification base

Inspected on 2026-12-21 at
`9f80cd58c313ffc76a624190684399961007606b`. Cached `origin/main` equals that
commit (ahead/behind 0/0); this does not establish live remote freshness.
The authoritative task was read before editing. Its requested output does not
exist at cached `origin/main`, so neither acceptance grep already passes there.
The cited reproduction commit
`06d15d5a8b18f38fc82992f468b42f19a08f0547` was read from this checkout,
including its source and fixture. It exists and the relevant symbols remain
inspectable; the obstacle is missing historical input, not a missing commit.

## Query source, coverage and controls

No `.rmd-evidence/` directory or worktree `state/` directory was supplied.
The host state directory is denied by this session's permission profile; it was
not opened. Therefore no query of the original ledger union was executed.

| Required original-corpus measure | Result |
| --- | --- |
| Live `state/ledger.ndjson` file coverage | Unmeasured; no permitted source supplied |
| Plain `state/ledger.*.ndjson` file coverage | Unmeasured; not an observed count of zero archives |
| Gzip `state/ledger.*.ndjson.gz` file coverage | Unmeasured; no permitted source supplied |
| Unread archives and deduplication overlap | Unmeasured |
| Exact historical query bounds | Unknown; filing preserves a trailing seven-day description |
| Newest timestamp in the full source corpus | Unknown |
| Positive control against the original corpus | Unavailable; no row corpus to read |
| Individual historical row identities and exact errors | Unavailable |

The [existing census](../../docs/research/recon-now-view-failure-census.md)
also reports unreadable host state, rather than supplying those rows.
The installed extraction implementation, `stageLedgerEvidence` in
[ledger-evidence.ts](../../src/lib/ledger-evidence.ts), records per-form
`sourcesRead` through `onSourceRead`. Its `newestTs` is updated only while
iterating selected rows. Even a supplied summary's newest selected timestamp
would not establish the newest timestamp of the full source corpus.

### Available secondary inventory: a different population

The permitted query source is the committed table in
[now-view-failed-episodes.md](../../docs/forensics/now-view-failed-episodes.md).
Its underlying extraction is not present here. The document reports the window
`[2026-11-16T09:27:44.063Z, 2026-12-16T09:27:44.063Z)`, selecting failures,
recoveries and daemon boots. It reports live/plain/gzip source counts **1/0/444**
and zero unread archives. These are inherited producer-reported controls,
not host coverage independently measured by this run.

An independent Python parse of every table line beginning
`| OBSERVED | 2026-` split the pipe-delimited cells, asserted six cells per row,
and counted tuples without deduplication. Results:

| Secondary-inventory query | Result |
| --- | ---: |
| Failure table rows | 33,448 |
| Distinct complete table tuples | 33,448 |
| `ops`, E1, recovery `NONE` | 3,254 |
| `oleyarcade`, E2, recovery `NONE` | 30,194 |
| Positive control: timestamp `2026-11-19T12:08:36.043Z` and error key E1 | 1 |

This positive control proves that this run read the secondary table and its
known first failure; it does not prove that the original 25-row corpus was seen.
The independently read first/newest failure timestamps are
`2026-11-19T12:08:36.043Z` / `2026-11-24T02:04:51.468Z`.
The document reports a newest selected row (a boot) at
`2026-12-16T09:18:58.589Z`; the full ledger's newest timestamp remains unknown.

The 25-row claim already appears in the public historical filing at
`a1e78d8bba048691cca08920e2642d7a16b52c13:plan/tasks.d/W1-T9519-scout-read-model-now-view-failed.yaml`
(2026-10-14). Its rationale records 10 rows in the older half and 15 in the
newer half of a trailing seven-day window, without timestamps or error texts.
Those counts are not row identities. The November–December extraction cannot
recover the earlier filing's population. Selecting its first or last 25 rows
would substitute a different population.

## Reproduction evidence and comparison limits

The historical fixture
`06d15d5a8b18f38fc82992f468b42f19a08f0547:test/scout-read-model-now-view-failed.test.ts`
contains `W1-T9519: read_model.now_view_failed no longer recurs`.
It writes malformed question-store values and a plan with a foreign task whose
dependency is absent, then exercises `createNowView` with the default plan
reader. Lines 50–62 assert a materialized body and partial question-store
diagnostics; lines 64–72 delete the plan and assert another body and no failure
events. These are fixture assertions inspected in git, not a fresh test run
or captured production errors from the 25 historical rows.

| Candidate reproduced condition | Inspected evidence | Historical row match |
| --- | --- | --- |
| Foreign task's unknown dependency rejected by strict plan parsing | `06d15d5a8b`, source default `readPlan` and fixture `EXT-T2` depending on `W1-T404`; `4d002893ea5f424598942dd77185466d1c49a7ca` subsequently tries `threadPlan` before the target-aware fallback | Unmeasured: no original row error or plan snapshot |
| Absent plan file | `06d15d5a8b`, `targetPlanAbsent` handling and fixture deletion of `planPath` | Unmeasured: no original row path, error or mount state |
| Malformed question-store values during projection | `57afb455e6ee96209d7f3e318b1b0d61fb0a256f` fixture; `06d15d5a8b` retains and extends that fixture | Unmeasured: fixture contents do not identify historical production rows |

For comparison only, the secondary inventory's E1 expands to
`task W1-T13722: depends_on unknown task 'W1-T10840'`.
That resembles the strict-dependency condition, but does not establish a foreign
dependency or identify any of the October rows. E2 names an ENOENT for the
oleyarcade `plan/tasks.yaml`; that resembles the absent-plan condition, but an
unmounted checkout can also produce ENOENT. No October row is assigned either
cause from these later errors.

GitHub's [PR #21139](https://github.com/craigoley/remudero/pull/21139) API
was read in this run: `state=closed`, `merged_at=null`, head
`c65ef6f3db428b2f80cc2fbde3a1fdbabbcc9c04`. Its closing comment says the symptom
was retired as fixed elsewhere. That is disposition evidence, not proof that
this branch shipped or that its reproduced conditions explain all 25 rows.
At this report's HEAD the actual failure emitter remains
[eachInstance](../../src/lib/now-view.ts#L1642), logging the caught message at
line 1653 and suppressing identical repeated class/message pairs. An event name
or a fixture's absence of logged failures cannot establish historical causation.

## Historical row dispositions

The unresolved set is **all rows underlying the original 25-row scout claim**.
Individual timestamp/run/instance/error identities are unknown, so individual
unmatched rows cannot honestly be named. No synthetic row identifiers or
placeholder timestamps have been substituted. The 10/15 aggregate split and
the 33,448 later rows do not supply a disposition for each original row.

Completion requires a permitted extraction of the original filing's selected
rows, its exact selection bounds, per-form file coverage and unread-source
accounting, a full-corpus newest timestamp, and a known-row positive control.
Each recovered row must retain its exact error and identity before matching it
against a reproduction; shared wording alone does not establish the same cause.
Until that input exists, full-population accounting remains unverified.

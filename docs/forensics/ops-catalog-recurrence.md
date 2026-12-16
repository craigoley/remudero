# Ops-catalog failure recurrence

Specific-failure recurrence is undetermined: the current catalog record is readable, but this checkout has no operational ledger extract.

OPS-CATALOG RECORD: W1-T10232, craigoley/remudero-ops/plan/tasks.d/W1-T10232-scout-feedback-landing-review-failed.yaml | revision: catalog commit 1f5a1d95fc6e9bc34cf677e6ad4755f4d69948a7; record blob 1f2e15925b0ce9f4541450de3352c878e5b93b26

LEDGER WINDOW: UTC trailing seven days | forms: gzip rotations, plain rotations, live NDJSON; none read | per-form coverage: gzip 0 opened / inventory unknown; plain 0 opened / inventory unknown; live 0 opened / inventory unknown | newest row ts: unmeasured

The requested interval is **[2026-12-09T08:46:17.000Z, 2026-12-16T08:46:17.000Z)**,
anchored to the UTC clock read during this inspection. It is a requested observation window,
not a completed scan. Zero files opened describes this inspection's coverage; it is not a
measurement of file availability or matching row counts.

## Record and checkout verification

The authenticated GitHub connection returned the ops catalog's recursive tree at the commit
above with `truncated: false` (4,431 entries). Reading the W1-T10232 shard at that pinned commit
returned the blob above and confirmed its identity. This was a targeted lookup, not validation
of every record in the catalog. Private task fields are not reproduced here.

The assignment record for W1-T15941 was also read from the current catalog; its blob was
`f123443ca4121ed74ba4e1a36f8e8796cb75dc23`. Its source lineage identifies W1-T10232 as the
record to inspect. The failure step under examination is exactly
`feedback.landing_review.failed`, rather than any error encountered while fetching the catalog.

The checkout's branch reference and GitHub's live `main` endpoint both resolved to
`91dc89d0f027e5ace799bc2822006265a9f96447` during this inspection: behind count 0 at that
observation. The report path was absent locally and returned HTTP 404 on remote `main`.
All three assignment proof searches therefore lacked their target file before this edit.
An authenticated read of the existing `docs/forensics/feedback-landing.md` at the same SHA
succeeded, providing a positive control for the repository read, not for ledger coverage.

At this checkout, the production producer remains
[makeLandingReviewRequest](../../src/run-task.ts#L11969). Its three emission arms are:

| Production event | Recorded failure field | Source line |
| --- | --- | --- |
| The requested PR URL cannot be parsed | `reason: "unparseable pull-request URL"` | `src/run-task.ts:11979` |
| The review command resolves with a nonzero code | `exit_code`, preserving the returned number | `src/run-task.ts:11988` |
| The review command rejects | `error`, derived from the rejection | `src/run-task.ts:11991` |

Each emission carries `pr_url`. The daemon constructs this callback with its real review
command at [daemon.ts:2367](../../src/cli/commands/daemon.ts#L2367) and passes it to the
feedback landing rungs as `requestReview` at line 2379. The older record citation to daemon
line 2385 has drifted; the callback and its production caller still exist.

## Corpus coverage and grouping

The required corpus is the union of `state/ledger.*.ndjson.gz`,
`state/ledger.*.ndjson`, and `state/ledger.ndjson`. The active permission profile explicitly
denies reads of `/home/node/Remudero/state`; no read or escalation was attempted against it.
The checkout's expected `.rmd-evidence` directory is absent, as are this task's staged rows
and coverage summary. Operational ledger rows were therefore unavailable to this inspection.

| Ledger form | Files opened | Files in corpus | Window rows | Read completeness |
| --- | --- | --- | --- | --- |
| Gzip rotations | 0 | Unknown | Unmeasured | Unverified |
| Plain rotations | 0 | Unknown | Unmeasured | Unverified |
| Live NDJSON | 0 | Unknown | Unmeasured | Unverified |

Positive control for the ledger: **unavailable**. No known operational row could be read
through the same corpus and selector. The newest corpus timestamp, unread archive count,
malformed row count, and seven-day matching total are all unmeasured. The successful catalog
and repository reads above do not establish ledger visibility or coverage of this interval.

Grouping by reason, exit_code, error, and count is unmeasured. The required group table has
no data rows because no ledger rows were available; an unavailable value is not an empty
string, a missing JSON property, or a measured zero.

| reason | exit_code | error | count |
| --- | --- | --- | --- |

For a completed measurement, select parsed rows whose `step` equals the failure step and
whose timestamp lies in the half-open interval above. Group on the exact three field values,
preserving property presence and JSON type: an absent property, `""`, `null`, `0`, and `"0"`
are distinct. Do not normalize error strings. Count rows in each group and retain their
timestamps and PR identities so separate dispositions remain distinguishable. A group total
must reconcile with the matching-row total from the same union read.

## Existing evidence and its limits

The already committed [landing review failure census](feedback-landing.md#landing-review-failures-ledger-census)
reports 163 matching rows over **2026-10-02T00:38:41.574Z through
2026-12-16T00:38:41.574Z**, from 1 live file, 0 plain rotations, and 519 gzip rotations,
with no unread archives. Its newest matching row is **2026-12-15T15:16:59.397Z**.
That timestamp falls inside this report's requested seven-day interval, so this secondary
evidence supports at least one occurrence of the failure class in the interval.

Those figures belong to the earlier census, not a scan performed here. Its interval is longer
and ends earlier than this report's interval. It does not attach the newest row's `reason`,
`exit_code`, or `error`, nor supply a seven-day grouping. Its file counts and newest matching
timestamp cannot substitute for this inspection's per-form coverage or newest corpus row.
The 163 rows must not be presented as this report's seven-day total.

The W1-T10232 regression test at
[scout-feedback-landing-review-failed.test.ts:20](../../test/gardeners/scout-feedback-landing-review-failed.test.ts#L20)
exercises suppression of concurrent reviews of the same PR. Its second case preserves failure
logging and later retries. The test's title does not establish absence of other operational
failure signatures, and source inspection cannot establish their current frequency.

RECURRENCE VERDICT: Specific-failure recurrence is UNDETERMINED because the seven-day ledger rows and their field groups are unavailable; existing secondary evidence supports persistence of the failure class within the interval, without identifying a recurring signature or a root cause.

Recurrence is a class signal, not a root-cause diagnosis. A nonzero review exit, a rejected
review, and an invalid URL can require different remedies. Neither the existing census nor
the current test proves that the concurrency defect addressed by W1-T10232 recurred.
Acceptance remains incomplete for measured corpus coverage, group counts, and a definitive
specific-failure recurrence conclusion.

## Review recheck: missing grouped counts

Finding class: a lexical proof can match report terminology while the required measured data is
absent (semantic downgrade). The existing staging-path coverage is
[`a-recon-task-that-names-ledger-steps-gets-their-rows.test.ts`](../../test/ledger/a-recon-task-that-names-ledger-steps-gets-their-rows.test.ts),
which verifies extraction of selected live and rotated rows and their coverage summary; it does
not supply this task's host rows or establish seven-day group counts. The corresponding input
class remains uncovered in this report because no extract was staged.

At **2026-12-16T08:58:23Z**, the current catalog read returned the same W1-T10232 record
blob, `1f2e15925b0ce9f4541450de3352c878e5b93b26`. The production emitter and daemon
callback cited above still exist at the cited checkout lines. The assignment record was
read again; the report still returns HTTP 404 on remote `main`. Locally, the three literal
proof searches match, but those matches do not substantiate the missing measurement.
In particular, the grouping table above contains **no measured groups or counts**.

The recheck found no `.rmd-evidence` directory in this checkout. The host state directory
remains explicitly denied by the active permission profile; this inspection did not attempt
to read it indirectly or request an exception. Criterion 2 remains blocked by unavailable
operational rows, not by a grouping implementation or a test failure. The older census's
marginal counts cannot reconstruct joint groups for this seven-day interval.

The existing authorized staging path is
[`prepareLedgerEvidenceBlock`](../../src/lib/ledger-evidence.ts), which calls
`stageLedgerEvidence` before dispatch and writes a task-specific NDJSON extract and JSON
coverage summary into `.rmd-evidence`. No production code change is needed to use that
path. A host-side staging must supply the exact `feedback.landing_review.failed` rows for
the requested interval, with their original field presence and values, plus per-form source
counts and unread-archive information. The raw extract must remain outside commits.

The installed staging summary's `newestTs` is computed **after step and window filtering**.
It therefore measures the newest selected row, not the newest row of the whole ledger
corpus. Completing this report also requires a host-side corpus freshness measurement and
a positive control through the same union reader; the selected-row timestamp alone cannot
prove that the corpus covers the window. Once those inputs are available, the joint group
counts must sum to the extract's matching-row total before any recurrence verdict changes.

This recheck supplies no additional operational observations. The observation interval and
undetermined verdict above remain unchanged; criterion 2 is not satisfied by this addendum.

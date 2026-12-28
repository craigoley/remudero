# W1-T16009 failure evidence

Run: `W1-T16009-1798256779788`

source-sha: `765df40bd627730ce0864bd0dcba5f3064c5b89d`

Status: **unresolved — original failing TAP not recovered**. The SHA is the
catalog-attributed source revision of the named worker run, not a verified
revision of an independently identified original failing test execution.

## Provenance and retrieval boundary

Retrieved on 2026-12-28 through the connected GitHub reader from the private
`craigoley/remudero-ops` catalog. Its
[W1-T19666 record](https://github.com/craigoley/remudero-ops/blob/741115871962f015238b9e1d60b01513812b9eaa/plan/tasks.d/W1-T19666-retrieve-w1-t16009-failure-evidence-from-the-private-ops-catalog.yaml)
associates the run with the source SHA above. The fetched record's blob SHA is
`34ab227ab67432bea7666fe30d5fbc43fadeb80f`. No other task fields are reproduced
here. `git show` verified that the source commit and its
`test/dispatch/product-plan-operation.test.ts` are available in this checkout.

The catalog's complete recursive tree rechecked at
`88e286f2b85813817c894f446e7e91b05fa8a9b2` returned 7,946 entries with
`truncated: false`. Filename inspection found the W1-T16009 task record and this
retrieval task's record, but no run-named TAP artifact. This is a filename
search, not a content census of every blob or a search of host logs. The tree
also contains no review-findings directory for PR #24208 or PR #21639, and no
file with a `.tap` or `.log` suffix. Other PRs' review-findings files are present;
this absence is scoped to the enumerated paths, not their possible contents.

Catalog code searches for the exact run ID and source SHA returned the retrieval
record, providing a positive control for those queries. Searching for W1-T16009
also retrieved its original task record; searching for
`product-plan-operation` retrieved related records and review findings. These
rechecked indexed results referenced catalog snapshot
`741115871962f015238b9e1d60b01513812b9eaa`, rather than the newer tree above;
they cannot establish absence from every current catalog blob. The original
task record was read directly at the newer revision as well. Neither retrieved
task record contains failing TAP or a retained-log locator.

The GitHub API connects the requested run to merged
[PR #24208](https://github.com/craigoley/remudero/pull/24208) through its head
branch `run-W1-T16009-1798256779788`. The final PR head is
`9edd9ea39b98115e626bac253a9c8c60064d8ceb`; that is distinct from the worker's
source SHA. The combined discussion reader returns two entries: a conversation
comment with review metadata and a review submission saying
"detailed evidence retained on host". Neither contains failing TAP or a host-log
locator. A passing review of the report does not identify the original failure.

The original diagnosis record was read again at the newer catalog revision
(blob `d349616e34f8aa4730dce69197ad5884e3533f78`). Its provenance leads to
[PR #21639](https://github.com/craigoley/remudero/pull/21639), an earlier incident,
rather than identifying a failing execution at the worker source revision.
That PR's combined discussion also contains review metadata and a review
submission, with no failing TAP. This establishes a provenance lead, not an
identity between that incident and the later replay. The report itself is absent
from the worker source commit, as expected for the report authored by that run.

## Verbatim failing TAP

**Unavailable in the retrieved evidence.** No original TAP block is included:
there are no recovered bytes to quote verbatim. In particular, a named
`not ok` result, its diagnostic block, the command/clock shift and the runner's
exit or complete summary have not been recovered for the initiating failure.
Reconstructing these from source assertions or report totals would fabricate
evidence.

The existing
[clock-shift report](../reports/product-plan-operation-clock-shift.md#measurement-boundary)
explicitly leaves the initiating TAP, shift and SHA unidentified at lines 16–18. It describes
a separate historical replay using a historical test/preload with current
runtime code. Its cleanup account at lines 170–173 says the disposable replay
logs were removed. The report retains an assertion, timestamps and TAP totals,
but those are neither verbatim failing TAP nor evidence that the replay was the
initiating incident. Its replay findings remain scoped to that replay.

## Candidate causes

| Candidate | Finding for the initiating failure | Evidence and remaining distinction |
| --- | --- | --- |
| Date drift | **Unresolved.** | The report's separate replay observed child ledger rows roughly seven days before the parent request and isolated a preload propagation mismatch. It explicitly distinguishes that from a fixed-date comparison. Without original TAP and timestamp inputs, neither mechanism can be attributed to the initiating failure. |
| Reader-start race | **Unresolved.** | At the source SHA, the bounded-read test already retries increasing budgets before asserting `never.reads.length === 1` (test lines 1077–1084). That establishes source behavior, not which assertion failed in the incident or whether a reader started. Original test diagnostics are missing. |
| Fixture deletion | **Unresolved.** | The report's replay read an existing ledger containing the proposal, excluding deletion for that replay only. No original `ENOENT`, fixture path or lifecycle evidence was recovered. Neither the standing boot-sweep warning nor nearby TAP from another suite proves deletion in this incident. |
| Wrapper timeout | **Unresolved.** | The replay report records a named assertion and complete summary; that distinguishes its replay from cancellation. No original runner exit, cancellation signal, wrapper deadline or complete TAP summary was recovered, so the initiating failure cannot be classified as a timeout or excluded from that class. |

Concurrent test output can interleave. Any future recovered diagnostic must be
traced to its own TAP test header before assigning a cause; proximity to another
suite's error is insufficient.

QUESTION: Where is the retained original failing TAP, with its command, shift and execution revision?
CURRENT_ASSUMPTION: The retrieved catalog records identify the worker source revision but do not supply the original failing execution; preserve all four incident findings as unresolved.
IMPACT_IF_WRONG: med

Completion remains blocked on recovering those original bytes through an
operator-accessible incident or retained-log surface. The `source-sha:` text
check alone proves the field exists; it does not prove the missing TAP was
retrieved or settle any candidate cause.

Criterion 1 remains incomplete after this retrieval recheck: the source SHA and
explicitly unresolved cause findings are recorded, but the required verbatim
failing TAP is still missing. The unresolved-findings clause does not replace
the requirement to retrieve that output.

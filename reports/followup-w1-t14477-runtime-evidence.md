# W1-T14477 task record and runtime evidence

Lookup date: 2026-12-19 UTC. Repository source baseline:
`85f147c720d5928da2c3e837d8a59d276cda98c4` (HEAD and cached `origin/main`,
with a behind-count of zero against that cached ref). A read-only remote check
returned main `9d4e355cc98fd40b2c198479c4b732aa46950d3e`; the cached ref is
therefore not a claim about current remote freshness.

## Task record

Task-record provenance: **located**, through the authenticated GitHub connector in the private ops catalog, not the public plan.

The pinned [W1-T14477 record](https://github.com/craigoley/remudero-ops/blob/ba19b2ea528aa46fd4acdd8b6438948a6181eabc/plan/tasks.d/W1-T14477-record-why-inbox-draft-and-cash-judge-calls-fail-with-no-recorded-cause.yaml)
was read successfully at ops main commit
`ba19b2ea528aa46fd4acdd8b6438948a6181eabc`, obtained from GitHub's branch-ref API.
Its blob is `1c2663a1709ad3d67d02cdee85ac93e51e927651`. The search-index hit at
`5f841549168472f2a51b5825d357f852d92ab835` was only discovery; a second read
at the API-pinned main commit returned the same blob and confirmed the task ID.
This was a targeted record lookup, not validation of the entire ops catalog.

Title, verbatim:

> Record why most inbox-draft calls on cash and Codex economy arms, and most DeepSeek risk-judge calls, fail with no recorded cause, and why the draft router keeps choosing those arms

The recovered acceptance criteria, verbatim:

1. the record gives the worker-call failure share per arm for the inbox-draft lane and the risk judge over the measured window, from worker.assignment rows joined to their terminal rows by selection_assignment_id
2. the record names the code path that writes a failed terminal row with no worker_failure for those arms, with its source symbol
3. the record states how chooseDraftDeployment (src/lib/draft-routing.ts) scores those failures and why it keeps sampling the failing arms, and proposes one follow-up

The public-plan search at HEAD covered `plan/tasks.yaml` and 5,350 task shards.
Neither W1-T14477 nor W1-T17413 matched the exact-ID search; positive controls
W1-T279 and W1-T9707 did match. That establishes a miss in this public tree,
not task absence. The installed `findTaskInCatalogs` in
[`task-lookup.ts`](../src/lib/task-lookup.ts) checks the public map first, then
the configured ops source, and distinguishes unreadable from absent outcomes.
No denied host configuration was read or inferred to execute this lookup.

Before editing, the current W1-T17413 contract was also read from its
[pinned ops record](https://github.com/craigoley/remudero-ops/blob/ba19b2ea528aa46fd4acdd8b6438948a6181eabc/plan/tasks.d/W1-T17413-locate-the-missing-w1-t14477-record-and-authorized-runtime-evidence.yaml),
blob `0f9d0360a386e2c1766061a1906cf238240261a4`. It cites no source line numbers.
Its three proof labels target this report. The file was absent from cached
`origin/main`; the GitHub contents lookup at the remote main SHA also returned
404. A merged-PR search for W1-T17413 found none; the known W1-T14477 PR was
successfully read as a control. No already-satisfied claim is made.
The recovered W1-T14477 criterion's `chooseDraftDeployment` symbol still exists
in `src/lib/draft-routing.ts:148` at HEAD.

## Runtime evidence and authorization

Runtime-evidence provenance: a published operator-audit aggregate is available in [the forensic report at commit 1c1078bce9f3d0960b087892473eafd0717cc73a](https://github.com/craigoley/remudero/blob/1c1078bce9f3d0960b087892473eafd0717cc73a/docs/forensics/draft-and-cash-judge-call-failures.md); raw assignment and terminal rows remain unavailable to this run.

Authorization basis: W1-T14477's recovered first acceptance criterion calls for
aggregate joined failure shares, and W1-T17413 authorizes locating and reporting
their provenance. [PR #22622](https://github.com/craigoley/remudero/pull/22622)
published that aggregate with the W1-T14477 trailer. GitHub's PR API confirms
`merged: true`, merge time `2026-12-17T03:41:46Z`, and merge commit
`1c1078bce9f3d0960b087892473eafd0717cc73a`. Its
[final review evidence](https://github.com/craigoley/remudero/pull/22622#issuecomment-7794105147)
accepted all three criteria at head `1b432c09492b45f152e62d3d24ce8acdd7bd7e25`.
This supports reusing the published aggregate; it grants no additional host access.

The commit and report were read from this checkout with `git show`, and the
report has no diff between that commit and HEAD. The report attributes its
measurement to an operator session's read-only ledger audit on December 17:
the live ledger plus 113 gzip rotations, none unreadable, with rows through
03:05Z. Its assignment window is **2026-12-10T00:00:00Z inclusive to
2026-12-17T00:00:00Z exclusive**. The join is
`worker_assignment.id = selection_assignment_id`, with no repeated IDs on
either side reported. Failure share uses failed / joined; unmatched assignments
are not successes. One successful risk-judge attempt without an assignment ID
was excluded. These are the earlier audit's statements, not a fresh ledger read.

The published results relevant to the original concern are:

| Lane and arm | Assigned | Joined | Failed | Failure share |
| --- | ---: | ---: | ---: | ---: |
| inbox-draft, cash gpt-oss-120b | 251 | 251 | 56 | 22.3% |
| inbox-draft, Codex gpt-6-luna | 117 | 116 | 0 | 0% |
| risk-judge, cash DeepSeek-V4-Flash | 32 | 32 | 0 | 0% |

Of the 56 gpt-oss draft failures, the audit reports 54 window skips before
transport. It reports four cash failures without `worker_failure` across the
two lanes, with `fetch failed` in their retained stderr. Cash Haiku and cash
Luna had no draft assignments in that window. The report separately records
123 router choices, all gpt-oss, and leaves the selector of the other 128
gpt-oss assignments unresolved. Those populations must not be conflated.

Raw-evidence limitation: the active permission profile denies host state and
configuration reads. No host ledger, rotations, or configuration were opened,
and no escalation was requested. A filename scan of this checkout, excluding
dependencies, Git metadata and test fixtures, found no W1-T14477 extract or
NDJSON ledger. That scan does not establish that historical staging never
existed. The published report does not supply a raw-extract locator, checksums,
or a separate count for plain NDJSON rotations, so this run cannot independently
verify corpus completeness, joins, deduplication, or the aggregate's arithmetic
against original rows. Fixtures and source code are not substitutes.

## Disposition

Conclusion: the task record is recovered and a reviewed historical runtime aggregate is located; the original assessment's live failure pattern and present provider health remain inconclusive.

The December 10–17 aggregate supports window skips as the dominant recorded
gpt-oss draft failure in that week. It does not establish the assessment's
broader claim about most arms failing, nor does it cover that assessment's
own dates. No new implementation or configuration change is recommended from
this lookup. Source inspection establishes possible code paths only; it does
not establish deployment identity, historical incidence, or a current outage.

## Validation

All three W1-T17413 proofs matched with the executor's `grep -arn --` invocation.
The new file passed a whitespace check against `/dev/null`.
`comment-load-signal` completed and `source-size-ratchet` reported OK, using
the explicit baseline SHA above to avoid its default Git-fetch mutation.
These signals measure committed source/comment populations; this saved Markdown
report changes neither. The installed `censusMembershipCommand` was run with
this report supplied as `changedPaths`, since the harness has not committed it.
It reported one path and no known census among 14 modelled, while retaining
unmodelled-census warnings. No full-suite or fresh-runtime validation is claimed.

## Follow-ups

research: If the original assessment still needs validation, obtain an operator-authorized extract or verified aggregate covering its exact UTC window, with a source locator and per-form ledger coverage; the recovered week's aggregate cannot answer that historical question.

# Seven-day recurrence evidence against W1-T15941

The published seven-day report supports recurrence of a finished review being withheld
because reviewer code was behind main. It reports 13 such outcomes among 23 failed landing
reviews. This inspection verifies the report's contract mapping and arithmetic; it cannot
independently verify its ledger coverage or reconstruct timestamped operational rows with
stable identities. Those measurements remain unknown here, rather than zero.

## WINDOW AND LIMITS

The authorized interval is **2026-12-09T08:46:17.000Z inclusive through
2026-12-16T08:46:17.000Z exclusive**, exactly 604,800 seconds. It is the historical interval
in the [published report](../forensics/ops-catalog-recurrence.md), not a new trailing window
ending at this inspection on 2026-12-18. The selected step is exactly
`feedback.landing_review.failed`.

The published **corpus newest timestamp is 2026-12-16T12:06:10.865Z**, later than the
requested end. This supports endpoint freshness as reported, but does not establish
continuous coverage, per-form timestamp bounds, or the completeness of any query here.
The newest selected failure, **2026-12-15T15:16:59.397Z**, is a different measurement.
Neither timestamp has been independently measured in this run.

All local source references below were checked at
`1eb500b1f2880bb0882e148cf703d9c095fcf9c9`; HEAD and the local `origin/main` ref are equal
(ahead/behind 0/0). This is not a measurement of current remote main. The published report
was also read directly from its introducing commit,
`64814aba19812396eece4b7dabfe6dfbf0bacbe7` (#22474). Neither the task record's status nor a
commit subject is used as proof of GitHub merge state.

## CONTRACT MATRIX

The authoritative contract title is **Determine whether a specific ops-catalog failure
still recurs**. Its three acceptance criteria below were read from the
[ops-catalog contract](https://github.com/craigoley/remudero-ops/blob/9bc996e39105dff4dc55844a37ffe2431f3e724a/plan/tasks.d/W1-T15941-determine-whether-a-specific-ops-catalog-failure-still-recurs.yaml),
blob `c27df989ab5d289131466870c1bb89adc1b3b455`. The recursive catalog tree was complete
(`truncated: false`, 4,885 entries). The directory listing alone returned only 1,000
entries and was not used as evidence of absence. Both task records were opened before
editing; neither contains a file:line citation to revalidate. This task's target report
was absent on local `origin/main`, so none of its four proof markers already passed there.

| W1-T15941 acceptance criterion (verbatim) | Evidence examined and sought | Result | Limitation |
| --- | --- | --- | --- |
| 1. The report identifies the inspected ops-catalog record and revision, ledger window, forms read, and corpus coverage. | Published report lines 5–25: record W1-T10232, catalog revision, exact interval, three forms, file counts, row counts and a positive control. Sought a source inventory and per-form bounds/controls to substantiate coverage. | Required identification and coverage statements are present; the original `OPS-CATALOG RECORD:` proof matches. | Counts are secondary evidence. No source manifest or ledger extract is available here; per-form bounds and controls are incomplete as detailed below. |
| 2. The report groups matching ledger rows by reason, exit_code, and error and records counts. | Published report lines 27–37: joint field groups, absent-value definition, counts and first/last timestamps. Sought original rows with exact field presence to reproduce the grouping. | Original `reason, exit_code, error, and count` proof matches. Two groups sum to 23; their PR counts sum to the reported 17. | Arithmetic is verified, not the underlying population, distinct PR count, deduplication or field-presence claims. No raw rows were opened. |
| 3. The report states whether a specific failure recurs and distinguishes that conclusion from a root-cause diagnosis. | Published report lines 39–69: companion-event attribution, PR dispositions and explicit recurrence caveat. Sought timestamped row pairs linking each failure to its review outcome. | Original `RECURRENCE VERDICT:` proof matches. The published verdict is yes: 13 finished reviews withheld for stale code across nine PRs; it explicitly leaves root cause unresolved. | The pairwise joins cannot be reproduced. A refusal records mechanism activity and does not by itself establish an incorrect guard decision or recurrence of the earlier concurrency defect. |

The three original grep proofs pass on the unchanged report at this HEAD. Literal marker
presence establishes document structure; it does not validate the operational claims.

## COVERAGE CONTROL

No `.rmd-evidence` directory exists in this checkout. The installed staging implementation,
[`stageLedgerEvidence`](../../src/lib/ledger-evidence.ts), writes selected rows and a summary
there when supplied by dispatch. No such input was supplied here. Reads of
`/home/node/Remudero/state` are explicitly denied; no direct or indirect read, or exception
request, was attempted. Therefore this inspection opened **zero operational ledger files**
of each form. That describes access performed, not an empty corpus.

The table transcribes only the authorized window's published counts. Source: published
report lines 14–25 at the pinned repository SHA above.

| Form | Published files opened / inventoried | Published window rows, any step / selected step | Timestamp bounds available | Positive control and independent verification |
| --- | --- | --- | --- | --- |
| `state/ledger.*.ndjson.gz` | 581 / 581; 0 unread | 2,341,257 / 23 | Per-form all-step minimum/maximum unknown. The selected groups collectively span 2026-12-10T17:47:57.250Z–2026-12-15T15:16:59.397Z and all 23 are attributed to gzip. | The report's known-row control is 2026-12-15T15:16:59.397Z. Its coverage table attributes all matches to gzip, but no filename, row identity or raw control is preserved. Here: 0 opened; inventory, counts, bounds and control unverified. |
| `state/ledger.*.ndjson` | 0 / 0; 0 unread | 0 / 0 | No bounds reported for the claimed empty form. | No positive row control is possible for an actually empty form; a verified empty inventory would be the applicable coverage control. The claimed 0/0 inventory cannot be rechecked here. Here: 0 opened; availability unknown, not confirmed empty. |
| `state/ledger.ndjson` | 1 / 1; 0 unread | 9,601 / 0 | Per-form all-step minimum/maximum unknown; selected bounds absent in the published scan. The reported union newest timestamp is not assigned to this form. | The nonzero all-step count is reported activity, but no known live row with timestamp and identity is preserved as a positive query control. Here: 0 opened; counts, bounds and control unverified. |

The published any-step counts sum to **2,350,858**, and selected counts sum to **23**.
Of the 581 gzip files, the report says 337 predating the window were searched only for this
step, while 244 were read in full. It does not supply the file inventory or per-file row
counts. Thus the any-step figure is a published tally, not independently established
complete union coverage. Its statement that no matching line was malformed or repeated
also remains unverified here.

The known-row control supports visibility of a selected gzip observation as reported. It
cannot substitute for controls of live input, plain-rotation inventory, or full-window
coverage. No historical all-ledger counts or wider-window census are added to this window.

## TIMESTAMPED EVIDENCE

The entries below preserve timestamped **secondary observations**, not reconstructed raw
ledger rows. Each source locator is stable within commit
`64814aba19812396eece4b7dabfe6dfbf0bacbe7`, path
`docs/forensics/ops-catalog-recurrence.md`. A document locator is not a ledger row identity.
No archive filename/line, original JSON bytes, row digest, or complete event identity is
available; no identity has been fabricated from a timestamp alone.

| Observation | UTC timestamp(s) preserved | Stable source locator | Operational identity and interpretation |
| --- | --- | --- | --- |
| 18 failures with absent `reason`, numeric `exit_code: 2`, absent `error` | First 2026-12-10T17:47:57.250Z; last 2026-12-15T15:16:59.397Z | Pinned report line 33 | Group boundaries, not 18 individually identified rows. PR and actor for each boundary are unknown. Exit 2 alone does not diagnose a violation. |
| Five failures with absent `reason` and `exit_code`, `error: "This operation was aborted"` | First 2026-12-11T15:03:33.108Z; last 2026-12-14T03:02:34.207Z | Pinned report line 34 | Four PRs reported; individual timestamps/actors unavailable. The abort cause remains unknown. |
| Most recent reported stale-code refusal after a finished review | 2026-12-15T15:16:59.397Z | Pinned report line 60; control at line 23 | The timestamp is also the selected-step newest observation. The report does not bind it to a unique PR/actor pair. It supports the reported recurrence signal, not an independently identified operational row. |

The published attribution method joins `pr_url` and `actor_pid` to a review outcome within
five seconds before the failure (lines 41–43). Neither the actual actor values nor the
paired rows are retained. Preserve the separate dispositions rather than treating all
23 failure-step emissions as violations of one invariant:

| Published disposition | Rows and PRs | Classification and unknowns |
| --- | --- | --- |
| `review.post_refused` for materially stale code, with `review.refused_after_finished_review` | 13; PRs 21994, 22022, 22069, 22146, 22167, 22173 (4), 22228, 22239 (2), 22348 | Repeated publication refusal and withheld completed work as reported; whether refusal was wrong and why code was stale remain unknown. |
| `review.post_refused`, `claim_lost` | 2; PRs 22014, 22099 | Claim-protection activity; earlier reviews reportedly posted success. No demonstrated defect from these rows alone. |
| `review.stood_down`, `head-write-in-flight` | 2; PR 22279 | Stand-down activity after an earlier successful review, not proof of recurrence of stale-code refusal. |
| `review.stood_down`, `pr_merged` | 1; PR 22266 | Stand-down after reported merge; no demonstrated violation. |
| Abort | 5 across four PRs; only PR 22033 is named | Four reportedly have `review.run_threw` companions. PR 22033 has none. Missing companions and abort causes remain unknown; no root cause is assigned. |

The first four counts reconcile to the 18 exit-code-2 rows (13 + 2 + 2 + 1).
The current producer, [`makeLandingReviewRequest`](../../src/run-task.ts#L11983), emits
`reason` for an unparseable URL, `exit_code` for a nonzero returned code, and `error` for a
rejection. This explains why field groups can represent different outcomes; source code
does not measure their frequency. The current
[`reviewerCodePublicationRefusal`](../../src/lib/review.ts#L15143) withholds terminal
publication for stale or unprovable freshness. Its existence does not prove a particular
operational refusal violated its contract.

## Conclusion within the authorized evidence

The published evidence supports its stated seven-day recurrence signal: 13 of 23 failures
were attributed to withheld finished reviews on nine PRs. Its group arithmetic and original
acceptance markers are internally consistent. Independent per-form coverage, timestamp
bounds, positive controls and stable operational row identities remain unmeasured in this
inspection. There is no measured absence of violations and no finding that the earlier
concurrent-review defect returned. No threshold, policy or repair change is proposed.

## MEASURED LEDGER COVERAGE

Appended 2026-12-24 (W1-T18497). The sections above record the earlier inspection, which had no
ledger extract. These four sections measure one that the daemon staged, and leave the earlier
matrix, verdict and timestamps unedited.

**OBSERVED.** The extract selects `feedback.landing_review.failed` from
2026-11-24T02:12:08.363Z (inclusive) to 2026-12-24T02:12:08.363Z (exclusive). It holds 65 rows,
all 65 lines distinct. This covers the whole published interval. Counting only
`ts >= 2026-12-09T08:46:17.000Z` and `ts < 2026-12-16T08:46:17.000Z`:

| Measure | Published | Measured | Result |
| --- | --- | --- | --- |
| In-window rows | 23 | 23 | Reproduced |
| First timestamp | 2026-12-10T17:47:57.250Z | 2026-12-10T17:47:57.250Z | Reproduced |
| Last timestamp | 2026-12-15T15:16:59.397Z | 2026-12-15T15:16:59.397Z | Reproduced |

**OBSERVED, outside the window and not added to it.** Two rows of the same step follow the
interval's end, both before the extract's end: 2026-12-19T14:48:38.172Z (PR 22865, `error` is a
failed `gh api` pull read ending `UND_ERR_SOCKET other side closed`) and
2026-12-23T06:53:19.529Z (PR 23376, `exit_code: 1`). The other 40 extracted rows precede the
interval (23 + 2 + 40 = 65).

**COULDN'T-VERIFY.** The host ledger itself was not opened, so these counts rest on the staged
extract being complete for its selection.

## MEASURED ROW GROUPS

**OBSERVED.** Regrouping the 23 in-window rows by field presence and value of `reason`,
`exit_code` and `error` gives exactly two groups. Both published groups are reproduced.

| Group | `reason` | `exit_code` | `error` | Rows | Distinct PRs | First | Last |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | absent | 2 | absent | 18 | 13 | 2026-12-10T17:47:57.250Z | 2026-12-15T15:16:59.397Z |
| B | absent | absent | `This operation was aborted` | 5 | 4 | 2026-12-11T15:03:33.108Z | 2026-12-14T03:02:34.207Z |

The two groups share no PR: 17 distinct PRs in total.

- Group A, one row each unless counted: 21994, 22014, 22022, 22069, 22099, 22146, 22167,
  22173 (4), 22228, 22239 (2), 22266, 22279 (2), 22348.
- Group B: 22033, 22077, 22201, 22209 (2).

**INFERRED.** The group A per-PR counts match the four exit-code-2 dispositions tabulated above
(13 + 2 + 2 + 1 = 18).

**COULDN'T-VERIFY.** The extract holds only the failure step, not the `review.*` companion rows.
The dispositions, including the 13 stale-code refusals on nine PRs, are therefore not reproduced
here, and neither is any cause.

## RECOVERED CONTRACT CHECK

**COULDN'T-VERIFY.** The pinned blob `c27df989ab5d289131466870c1bb89adc1b3b455` was not re-read,
so its three acceptance criteria were **not** compared with the CONTRACT MATRIX in this run.

**OBSERVED.** One fetch was attempted,
`gh api repos/craigoley/remudero-ops/git/blobs/c27df989ab5d289131466870c1bb89adc1b3b455`. The
host's deny-floor hook refused it before it ran (the 180 s floor between read-shaped `gh` calls,
W1-T3275) and it was not retried. The object is also not in this repository's local git store.

The matrix's wording therefore still rests on the earlier inspection's read alone. This is
neither a confirmed match nor a mismatch.

## MEASURED READ SOURCES

**OBSERVED.** The reader's own tally, from the staged summary:

- `sourcesRead`: 1 live, 0 plain, 338 gzip.
- `unreadArchives`: empty. No unread archive is reported, so the tally names no coverage gap of
  that kind.
- `newestTs`: 2026-12-23T06:53:19.529Z. This is the newest **selected** row, not the newest row
  in the ledger.

**OBSERVED, from source at `31b076710f924abfad39a8a0ac91c751eaac673f`.**
[`openLedgerUnion`](../../src/lib/ledger-union.ts) does not open, or count, a rotation whose
filename stamp precedes the requested window start. Its step filter discards lines inside an
opened file; no step-manifest skip of whole files was found on the path
[`stageLedgerEvidence`](../../src/lib/ledger-evidence.ts) uses by default.

**INFERRED.** The gzip tally of 338 against the published 581 reflects which files the reader
selected, chiefly that date cut, and is not evidence of unread archives. The two tallies count
different selections and are not comparable as coverage.

**COULDN'T-VERIFY.** The archive inventory was not listed, so the number of skipped rotations,
and whether the running daemon's code matches this source, are unknown.

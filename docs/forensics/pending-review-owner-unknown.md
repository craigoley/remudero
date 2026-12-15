# Classify stuck pending review holds by owner identity before choosing a remedy

The sweep gives the same wait reason for an incomplete owner record and an owner on another host.
Two retained incident timelines document three claim-to-post pairs. Measuring the split among stuck
holds requires joining fleet sweep decisions to the pending status and its owner record.

## How the sweep sees the owner

[`postReviewPending`](../../src/lib/review.ts) publishes the named pending status before writing
`review.pending_posted` with `run_id`, `head_sha`, `owner_pid`, and `owner_started_at`.
[`appendLedgerWhole`](../../src/lib/ledger.ts) supplies `host` from the writer's hostname.
`pendingReviewStatusRecord` decodes those three owner fields. The pending status itself names the run,
so a status without a matching claim row leaves the sweep without a record to assess.

[`assessPendingReviewOwner`](../../src/lib/review.ts) has two paths to `unknown`:

| Case | Condition at the assessment |
| --- | --- |
| **no-owner-identity** | The matching record lacks a decoded `ownerPid` or `ownerHost`, or `ownerStartedAt` is missing or unparseable. The function returns before any liveness probe. |
| **foreign-host** | All three fields are usable, `isHolderStale` did not prove the owner dead, and the recorded host differs from the assessing host. A foreign container identity can already return `dead` through the shared stale-holder predicate. |

The [PR view producer](../../src/lib/tick-read-worker.ts) sets `reviewPendingOwnerDead` from this
assessment only when the ledger claim matches the live pending status's run and head and the result
is `dead`. For the ordinary green-check pending path in [the sweep](../../src/lib/sweep.ts),
`unknown` and `active` share the same wait up to `pendingCeilingMinutes` (default 60 minutes).
A matching terminal post can end the wait earlier. At the ceiling the sweep can route to
`post-review`. An unreadable age can take that path immediately, a fresh heartbeat can suppress
staleness past the ceiling, and a separate recovery path can provide earlier evidence that the run
ended. The review writer's 42-minute claim TTL governs takeover by a writer.

## Measured controls and retained-ledger sample

The [retained review replay export](../../test/fixtures/review-replay/sample.ndjson) contains
853 verdict records dated 2026-09-15 00:34:23.812 UTC through 2026-12-13 15:13:15.194 UTC.
Its declared capture ends at 2026-12-13 16:19:13.219 UTC. The positive control is the verdict
class distribution: 568 posted, 22 refused and 263 withheld. Across all 853 records, zero
carry the `step`, `disposition`, `host`, `owner_pid` or `owner_started_at` fields; it cannot
measure owner identity. The retained ledger sample below is a separate source.

For a reproducible window, I read the 28 compressed `ledger.2026-12-12T*.ndjson.gz` rotations
in the retained `state-backup.2026-12-14T04-18-23-338Z` directory. They cover
2026-12-12 00:00:00.281 through 23:59:59.749 UTC (329,760 parsed rows). This is a single
day sample, not a fleet-wide lifetime total. Positive controls: the opened files contain
132 `review.pending_posted`, 125 `review.posted`, and 2,795 `sweep.disposed` rows. All 132
claim rows have nonempty `owner_pid`, `host`, and parseable `owner_started_at`.

The retained incident excerpts provide a separate control for the claim-to-post join.

| UTC observation window | Claim rows | Same-run terminal posts | What happened on the head |
| --- | ---: | ---: | --- |
| 2026-09-05 05:05:48–05:14:54.976, PR #4045 | 2 | 2 | A failure and a success, each after its own claim on the same head. The earlier sweep waits were for pending CI. |
| 2026-11-21 18:49:57.685–19:03:28.888, PR #19922 | 1 | 1 | The hand review posted PASS 13 minutes 31.203 seconds after its claim. An intervening fleet FAIL was the first terminal status after the pending post. |

The #4045 audit records distinct runs and input digests on the same head. The #19922 timeline
shows why a same-run terminal post and the first end of a live pending status are different
measurements. It also confirms that a status can be published from a ledger the fleet sweep
does not read. Keep that as an unmatched claim rather than assigning it to either owner class.
Neither excerpt exposes an attributable stuck wait with the tuple and sweep context needed to
classify it. [PR #4045 audit](../audits/pr-4045-stale-head-fix-race-2026-09.md),
[PR #19922 status timeline](../review-status-writers.md)

The stuck-wait cohort is the set of distinct PR URL + full head SHA pairs with at least one
`sweep.disposed` row in this window where `disposition=wait`, `blocker=awaiting-review`, and
`stage_stuck=true`. Repeated sweep ticks are one episode. Joining each episode to its preceding
claim by PR URL and full head SHA yields 15 episodes. In all 15, the claim has a complete owner
tuple and its host equals the host on the stuck sweep rows. Thus none of this measured cohort
falls into either `unknown` branch: the measured count is zero for missing identity and zero for
foreign host, with 15 complete same-host episodes outside those two classes. This does not infer
an owner classification from a missing claim or from absent fields in the replay export.

| Owner class among 15 stuck-wait episodes | Episodes | First observed end at ceiling | Later terminal post observed |
| --- | ---: | ---: | ---: |
| no-owner-identity | 0 | 0 | 0 |
| foreign-host | 0 | 0 | 0 |
| complete same-host tuple (outside the two unknown cases) | 15 | 15 | 14 |

For the 15 same-host episodes, each has a recorded `post-review` ceiling route; 14 also have a
later `review.posted` row on that PR/head. I count the ceiling route as the first end of the
pending wait when it precedes that retry post. The remaining episode has no later terminal post
in these opened rotations. These are ledger joins by PR/head, not exact GitHub status-ID joins:
the ledger rows do not preserve the pending status ID or full status history. Treat the counts
as a measured lower-bound cohort for the stated window, not as evidence that no other stuck
unknown-owner holds occurred outside the retained rows or failed the PR/head join.

## Counting from a retained ledger export

Use claim episodes whose first observed `sweep.disposed` row with `disposition=wait`,
`blocker=awaiting-review` and the review-in-flight reason falls in the capture window. Verify the
named `remudero-review` pending status for that pass. Report the `stage_stuck=true` subset by claim
and give the broader wait count as its denominator. Load enough pre-window history to identify
each starting claim and enough follow-up history to capture at least one ceiling and the
subsequent sweep pass. Read and deduplicate the compressed rotations, plain rotations and live
ledger. Report opened file counts for each form and the earliest and latest row timestamps.
Use known pending, terminal and sweep rows as positive controls.

1. Count each PR URL, full head SHA and pending status claim once. Bind the claim to the ledger
   row for the run named in GitHub's status history at the sweep decision. The full-sweep
   disposition row carries the PR, head, reason and ledger host. Its run ID names the sweep.
   Prefer the status ID and history ordering when several statuses can overlap the observed age.
   Use the PR number fallback only where the ledger establishes the same repository and PR.
   Keep repeated sweep ticks within the episode.
2. Use `owner_pid`, `host`, and `owner_started_at` from the claim and the assessing sweep process's
   hostname to apply the branch order above. Use the sweep row's host only when the owner
   assessment ran in that hostname namespace. Establish the at-the-time stale-holder result where
   a foreign container could already have been classified dead. Keep missing joins and unresolved
   host attribution unclassified and give their counts. Preserve missing keys in a matched
   claim as recorded and distinguish them from fields omitted when the data was exported.
3. Count the first confirmed end. A later current-head terminal post can be corroborated with a
   `review.posted` success or failure and status history. A ceiling route requires the sweep's
   dated `post-review` reason on that claim at or above the stated ceiling. The shared
   “ceiling, or unreadable” text also appears for undated routes, so check the age in the same
   reason. Separate undated routes, early
   recoveries, takeovers, head changes and closures. Keep episodes still pending at the end
   open in the tally. If a ceiling route precedes a terminal post, count the ceiling as the
   first end of the wait and record the later post as the retry outcome.

## Bounded remedies and falsifiers

- **no-owner-identity.** Audit one matched incomplete claim at its producer. If a current writer
  persisted the claim without its identity fields, repair that producer's identity recording for
  future claims. Keep the existing wait for claims without positive death evidence. The falsifier
  is a complete tuple on that same claim in the writer's ledger at decision time. If it is present,
  inspect the ledger selection or run/head match instead of changing the writer.
- **foreign-host.** For one matched foreign claim, obtain a read-only liveness observation from the
  named owner host, bound to the run, head, PID and start time. Retain the existing wait when that
  observation is unavailable. The falsifier is reproducible local proof from the same observation
  window that the owner was already dead, such as the container-replacement proof. That finding
  shifts the remedy to why the established dead-owner route missed the claim.

## Finding class and behavioral coverage

The review finding is a **measurement coverage class**: a term-only grep proof passed despite
the report lacking counts from retained claim and sweep rows. The report now names the opened
window, positive controls, owner-field coverage, distinct episode join, measured class split,
and later-post/ceiling outcomes. `test/a-re-run-review-takes-over-a-dead-owners-pending.test.ts`
covers the neighboring behavior class: default assessment of missing and foreign owner identity
holds, while an explicitly proven-dead owner is taken over. It is behavioral coverage for the
owner branches, not a test of this retained-ledger measurement.

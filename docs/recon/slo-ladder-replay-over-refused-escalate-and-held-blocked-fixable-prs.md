# SLO ladder replay over refused-escalate and held blocked-fixable PRs (W1-T10990)

**Recommendation: do not widen the entry gate.** Making both dispositions eligible adds no
refresh, no close-and-requeue and no digest in either window. The rule blocker on every held
`blocked-fixable` head is `own-red` or `review-failed`, which the fix lane owns, so
`decideSloRung` returns `none`.

## Windows

| Window (UTC, start inclusive, end exclusive) | `sweep.disposed` rows | Newest row read | Oldest seed row |
| --- | ---: | --- | --- |
| 2026-10-22T19:29:02Z to 2026-10-29T19:29:02Z | 25,443 | 2026-10-29T19:29:01.546Z | 2026-10-02T00:10:17.892Z |
| 2026-12-19T15:54:09Z to 2026-12-26T15:54:09Z | 42,576 | 2026-12-26T15:53:26.259Z | 2026-11-28T15:54:09.753Z |

The second window is the seven days before this run was dispatched. The rows were read on
2026-12-26 from the core ledger's gzip rotations and live file (573 rotations and 1 live file
at the start of the read, no plain rotations). Exact duplicates across rotations were dropped.
Terminal receipts came from every rotation, joined with the squash commits on `origin/main`.

### Method

- The selector is `decideSloRung` and the history reader is `sloRungHistory`, both imported from
  this tree ([selector](../../src/lib/pr-blocker.ts), [history](../../src/lib/strike-ladder.ts)).
  The gate that calls them is `sloRungDecision` in [sweep.ts](../../src/lib/sweep.ts#L32464).
- Eligibility is judged on the blocker **before** the terminal design and stand-down holds. A
  ledger row's `blocker` and `slo_blocker` hold the class after
  [`finalBlocker`](../../src/lib/pr-blocker.ts#L139), which can read `escalated` or
  `plan-proof-unrunnable` on a fixable red. Every `blocked-fixable` disposition rule yields
  `own-red` or `review-failed`
  ([rules](../../src/lib/sweep.ts#L16397)), so the replay recovers that value from the row and
  its reason, and carries it into a later `refused-escalate` row at the same head.
- Age is measured at the head, from the first held observation. Flips between the two
  dispositions, waits and review re-runs do not restart it. A `mergeable` row or a PR's
  terminal receipt does. `blocker_age_ms` is used only for the control.
- October rows carry no measured deadline, so that window uses the 45 minutes that applied then
  (`BLOCKER_SLO_MS`, since retired). December uses each poll's `slo_deadline_ms`, the measured
  p95 for its class. The December cohort still admits a fixable head past 45 minutes, as the
  task defines it.
- Plan filings take no rung, as in production. A refresh is assumed to be available.
- Caps are read from the ladder receipts before each poll: two rebuilds in a task's lifetime and
  one per task per UTC day. The receipts read begin at the oldest seed row.
- **Requeueable** is yes or no for every pair: an attributed task, the fleet App as PR author,
  a head branch that `fixHeadAcceptable` accepts for that task
  ([predicate](../../src/lib/sweep.ts#L1137)) and not a plan filing. The branch is the
  `headRefName` in the host's board snapshot cache of GitHub's PR list. The author is that
  snapshot's `authorLogin`; where it has none, a `run-task` `pr.opened` receipt (the App), then
  the author of the PR's squash commit on `main`. A plan filing is read from the sweep's
  classification receipts and the squash commit's files. GitHub's API was not queried for this
  run. As a check, these sources were compared with the 334 October pairs that an earlier, unmerged
  run of this replay verified against GitHub (commit `67916b1513`): 333 agree, 0 differ and
  1 could not be read locally. That one, #13673, keeps the earlier verified value.

## Results

| Widened ordinary gate | October | December |
| --- | ---: | ---: |
| PRs in the added cohort | 193 | 128 |
| PR and head pairs | 386 | 171 |
| Pairs seen in refused-escalate | 86 | 15 |
| Pairs with blocked-fixable past 45 minutes | 344 | 166 |
| Pairs past the deadline the selector read | 362 | 17 |
| Requeueable: yes | 240 | 137 |
| Requeueable: no | 146 | 34 |
| Pairs with the lifetime cap already reached | 0 | 0 |
| Pairs with a rebuild already run that UTC day | 0 | 3 |
| Added refreshes | 0 | 0 |
| Added closes and requeues | 0 | 0 |
| Added digests | 0 | 0 |

The October rows that do carry a climbing blocker are all in refused-escalate. Eleven pairs read
`plan-proof-unrunnable` and are plan filings, which take no rung, and one reads `escalated`
(#14367) but was observed once, inside the 45 minutes.

No rung was taken, so no cap decided any outcome. The cap rows only show receipts that already
existed.

## Positive control

The same script with today's gate (`blocked-ambiguous` only) over the first window:

| Measurement, 2026-10-22 to 10-29 | [Recon](https://github.com/craigoley/remudero/pull/15572) | Replay |
| --- | ---: | ---: |
| `blocked-ambiguous` PRs over 45 minutes | 6 | 6 |
| refused-escalate PRs over 45 minutes | 24 | 24 |
| blocked-fixable PRs over 45 minutes | 132 | 132 |
| `sweep.slo_rung` rows, both refresh | 2 | 2 |

The six PRs are #13629, #14168, #14793, #14817, #14824 and #15034. The bare selector asks for a
refresh on seven heads across them. Two refreshes ran, on #14793 and #15034. Under today's gate
in that window, **none was closed and requeued, two were only refreshed, and none was digested**.
The counts over 45 minutes group by recorded `blocker_age_ms`, as the recon did.

The same control over the December window finds 10 `blocked-ambiguous` PRs over 45
minutes, selects no rung, and finds no `sweep.slo_rung` row. All 10 were last read as
`awaiting-ci`, whose measured deadline is longer than 45 minutes. The same extract holds
`sweep.slo_rung` rows from before the window (the newest is #22837 at 2026-12-19T12:55:36Z), so
the query does see them.

### The routes added since the task was filed

The ledger holds 2 requeue receipts in the December window and no ladder
refresh or digest receipt. Both requeues came from a route other than the ordinary SLO gate
([#15620](https://github.com/craigoley/remudero/pull/15620) added the six-hour unanswered
escalation). The redesign gardener ([#15621](https://github.com/craigoley/remudero/pull/15621))
logged 18 `redesign.judged` rows in the window: 14 refused and 4 grill.

## Outcome per closed PR

**The widened gate would close no PR in either window**, so there is no added close to weigh
against a stall. What the existing routes closed in the December window:

| PR | Task | Closed by the ladder | What happened |
| --- | --- | --- | --- |
| [#22901](https://github.com/craigoley/remudero/pull/22901) | `W1-T14796` | 2026-12-20T10:42:36Z | Closed unmerged at 10:51:35Z. Its replacement #22941 was also closed unmerged, at 18:45:54Z. |
| [#23016](https://github.com/craigoley/remudero/pull/23016) | `W1-T13977` | 2026-12-21T09:54:09Z | Closed at 10:02:19Z, then recorded merged at 11:51:06Z. |

### Sensitivity: if the gate judged the recorded class instead

This is not the widening the task describes. It shows what would change if the gate also read the
post-hold, post-action class on the row. In December it selects nothing. In October it selects a
refresh on 65 heads of 43 PRs. A refresh closes nothing. A rebuild would be the
next rung only where a refresh could not be taken, so the table bounds what could be closed:
31 of these PRs were requeueable, and 21 of those later merged (median
5.4 hours from the first held observation at the head).
The progress judge could also turn a rebuild into a digest.

Outcome of each, with the wait in hours from the first held observation at its latest selected
head to the terminal receipt. A `closed` receipt does not say who closed the PR.

| PR | Task | Heads | Recorded class | Requeueable | Outcome | Ended (UTC) | Wait (h) |
| --- | --- | ---: | --- | --- | --- | --- | ---: |
| [#13631](https://github.com/craigoley/remudero/pull/13631) | `W1-T10333` | 1 | `escalated` | yes | merged | 2026-10-22T19:49 | 1.0 |
| [#13673](https://github.com/craigoley/remudero/pull/13673) | `main-repair-42b5ed52bcd1` | 1 | `plan-proof-unrunnable` | yes | closed | 2026-10-23T03:00 | 2.7 |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | 1 | `escalated` | yes | merged | 2026-10-25T16:41 | 41.3 |
| [#13877](https://github.com/craigoley/remudero/pull/13877) | `W1-T9499` | 1 | `escalated` | yes | merged | 2026-10-24T08:02 | 5.2 |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | 2 | `escalated` | yes | merged | 2026-10-25T14:08 | 8.2 |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | 1 | `escalated` | yes | merged | 2026-10-25T23:18 | 5.4 |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | 2 | `escalated` | no | merged | 2026-10-27T10:08 | 8.9 |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | 1 | `escalated` | no | merged | 2026-10-26T02:27 | 5.2 |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | 1 | `escalated` | yes | closed | 2026-10-26T12:46 | 11.1 |
| [#14271](https://github.com/craigoley/remudero/pull/14271) | `W1-T10398` | 1 | `escalated` | yes | closed | 2026-10-26T01:40 | 2.3 |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | 4 | `escalated` | yes | merged | 2026-10-27T04:19 | 2.3 |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | 2 | `escalated` | no | merged | 2026-10-27T06:10 | 8.2 |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | 2 | `escalated` | no | merged | 2026-10-27T07:55 | 10.0 |
| [#14495](https://github.com/craigoley/remudero/pull/14495) | `unfiled` | 1 | `plan-proof-unrunnable` | no | merged | 2026-10-26T20:45 | 2.7 |
| [#14522](https://github.com/craigoley/remudero/pull/14522) | `unfiled` | 1 | `escalated` | no | merged | 2026-10-26T21:37 | 2.5 |
| [#14530](https://github.com/craigoley/remudero/pull/14530) | `unfiled` | 1 | `escalated` | no | merged | 2026-10-27T01:18 | 5.0 |
| [#14567](https://github.com/craigoley/remudero/pull/14567) | `W1-T10411` | 1 | `escalated` | yes | merged | 2026-10-27T05:15 | 7.7 |
| [#14763](https://github.com/craigoley/remudero/pull/14763) | `W1-T10618` | 1 | `escalated` | no | merged | 2026-10-27T11:30 | 3.1 |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | 3 | `escalated` | yes | merged | 2026-10-30T14:20 | 29.6 |
| [#14809](https://github.com/craigoley/remudero/pull/14809) | `W1-T10797` | 1 | `escalated` | no | merged | 2026-10-27T18:22 | 6.4 |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | 1 | `escalated` | yes | merged | 2026-10-27T21:13 | 3.7 |
| [#14861](https://github.com/craigoley/remudero/pull/14861) | `W1-T10820` | 1 | `escalated` | yes | merged | 2026-10-27T23:15 | 7.5 |
| [#14897](https://github.com/craigoley/remudero/pull/14897) | `W1-T10750` | 1 | `escalated` | yes | merged | 2026-10-27T22:42 | 5.2 |
| [#14923](https://github.com/craigoley/remudero/pull/14923) | `W1-T10140` | 1 | `escalated` | yes | closed | 2026-10-27T21:09 | 2.1 |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | 1 | `escalated` | yes | merged | 2026-10-28T17:07 | 15.6 |
| [#15034](https://github.com/craigoley/remudero/pull/15034) | `W1-T10666` | 1 | `escalated` | yes | closed | 2026-10-28T13:45 | 4.7 |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | 4 | `escalated` | yes | merged | 2026-11-02T15:45 | 94.2 |
| [#15065](https://github.com/craigoley/remudero/pull/15065) | `W1-T10781` | 1 | `escalated` | yes | closed | 2026-11-02T17:36 | 129.4 |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | 2 | `escalated` | yes | merged | 2026-10-28T14:30 | 6.0 |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | 4 | `escalated` | yes | closed | 2026-10-30T17:50 | 25.3 |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | 1 | `escalated` | yes | merged | 2026-10-29T17:09 | 20.2 |
| [#15183](https://github.com/craigoley/remudero/pull/15183) | `W1-T10885` | 1 | `escalated` | no | merged | 2026-10-28T22:41 | 8.4 |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | 1 | `plan-proof-unrunnable` | no | merged | 2026-11-01T14:34 | 68.7 |
| [#15291](https://github.com/craigoley/remudero/pull/15291) | `W1-T9516` | 1 | `escalated` | yes | merged | 2026-10-29T00:41 | 2.4 |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | 4 | `escalated` | yes | closed | 2026-10-30T13:36 | 21.1 |
| [#15342](https://github.com/craigoley/remudero/pull/15342) | `W1-T10839` | 1 | `escalated` | yes | merged | 2026-10-29T06:33 | 4.8 |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | 3 | `escalated` | yes | merged | 2026-10-29T10:28 | 1.7 |
| [#15368](https://github.com/craigoley/remudero/pull/15368) | `W1-T10961` | 1 | `escalated` | yes | merged | 2026-11-02T21:28 | 112.5 |
| [#15380](https://github.com/craigoley/remudero/pull/15380) | `unfiled` | 2 | `escalated` | no | merged | 2026-10-29T17:45 | 10.6 |
| [#15384](https://github.com/craigoley/remudero/pull/15384) | `W1-T9735` | 1 | `escalated` | yes | merged | 2026-10-29T10:50 | 3.6 |
| [#15404](https://github.com/craigoley/remudero/pull/15404) | `W1-T10661` | 1 | `escalated` | yes | closed | 2026-10-30T11:37 | 26.3 |
| [#15419](https://github.com/craigoley/remudero/pull/15419) | `W1-T9966` | 1 | `escalated` | yes | closed | 2026-10-30T04:03 | 18.7 |
| [#15422](https://github.com/craigoley/remudero/pull/15422) | `W1-T10946` | 1 | `escalated` | yes | merged | 2026-10-29T13:42 | 1.7 |

### December refused-escalate PRs

None takes a rung. 9 merged, 3 were closed and 1 had no terminal receipt.

| PR | Task | Head | Blocker / owner | Outcome | Ended (UTC) | Wait (h) |
| --- | --- | --- | --- | --- | --- | ---: |
| [#22792](https://github.com/craigoley/remudero/pull/22792) | `W1-T9741` | `bf5f1aa9af54` | `review-failed` / `fix-lane` | merged | 2026-12-20T12:14 | 8.2 |
| [#22886](https://github.com/craigoley/remudero/pull/22886) | `W1-T14312` | `e4a7da4f55d9` | `review-failed` / `fix-lane` | merged | 2026-12-20T14:41 | 2.1 |
| [#22894](https://github.com/craigoley/remudero/pull/22894) | `W1-T14420` | `3c48548de309` | `own-red` / `fix-lane` | merged | 2026-12-20T17:58 | 18.8 |
| [#22901](https://github.com/craigoley/remudero/pull/22901) | `W1-T14796` | `dd62f32c8a9b` | `review-failed` / `fix-lane` | closed | 2026-12-20T11:24 | 10.6 |
| [#22941](https://github.com/craigoley/remudero/pull/22941) | `W1-T14796` | `f1d076250e2d` | `escalated` / `NONE` | closed | 2026-12-20T20:35 | 3.1 |
| [#23018](https://github.com/craigoley/remudero/pull/23018) | `W1-T13982` | `1b0f7e9b4775` | `review-failed` / `fix-lane` | merged | 2026-12-21T10:09 | 1.5 |
| [#23214](https://github.com/craigoley/remudero/pull/23214) | `W1-T17699` | `69c688481654` | `own-red` / `fix-lane` | closed | 2026-12-22T17:00 | 2.2 |
| [#24188](https://github.com/craigoley/remudero/pull/24188) | `W1-T15961` | `2359b0100ca5` | `own-red` / `fix-lane` | merged | 2026-12-26T08:09 | 5.2 |
| [#24196](https://github.com/craigoley/remudero/pull/24196) | `W1-T15959` | `9780a6413da7` | `own-red` / `fix-lane` | merged | 2026-12-26T07:33 | 3.2 |
| [#24198](https://github.com/craigoley/remudero/pull/24198) | `W1-T15976` | `9917e382a986` | `review-failed` / `fix-lane` | merged | 2026-12-26T06:51 | 3.5 |
| [#24272](https://github.com/craigoley/remudero/pull/24272) | `W1-T15548` | `94d098333c06` | `own-red` / `fix-lane` | merged | 2026-12-26T11:45 | 3.7 |
| [#24329](https://github.com/craigoley/remudero/pull/24329) | `W1-T16637` | `5c6e8e6f3422` | `own-red` / `fix-lane` | merged | 2026-12-26T15:02 | 2.3 |
| [#24380](https://github.com/craigoley/remudero/pull/24380) | `W1-T16481` | `033d64a47fb3` | `own-red` / `fix-lane` | open | — | — |

## Recommendation

**Make no change to the entry gate, for either disposition.**

- **blocked-fixable:** the gate would add nothing. Its blockers are lane-owned, and a non-climbing
  blocker with an owner gets `none` at any age.
- **refused-escalate:** nothing either. A hold rewrite keeps the lane-owned blocker underneath.
  The six-hour route already covers an unanswered hold.
- A real widening would also need the action arms for both dispositions to route a selected rung.
  Changing the predicate alone does not do that.
- The task's falsifier applies: the widened gate closes no PR.
- Widening it further, to the recorded class or past the owner test, would mostly act on PRs that
  merged anyway (the sensitivity table).

If held fixable PRs are still a stall worth ending, the place to look is the fix lane's own
dispatch of `own-red` and `review-failed`, which this replay does not measure.

This report changes no code, configuration or ledger.

## Per-head results

F is blocked-fixable and R is refused-escalate. Age is minutes at the head, at the longest
eligible observation, so a single refused observation can read 0.0. A head is shown to 12
characters.

### October 22–29

| PR | Task | Head | Disposition | Blocker / owner | Age (min) | Rung | Cap hit | Requeueable |
| --- | --- | --- | --- | --- | ---: | --- | --- | --- |
| [#13629](https://github.com/craigoley/remudero/pull/13629) | unattributed | `10524cdd7815` | R | `plan-proof-unrunnable` / `operator` | 11.2 | none | — | no |
| [#13631](https://github.com/craigoley/remudero/pull/13631) | `W1-T10333` | `c05db4f67260` | R | `review-failed` / `fix-lane` | 49.4 | none | — | yes |
| [#13649](https://github.com/craigoley/remudero/pull/13649) | `W1-T10283` | `3547e731f2b5` | F | `own-red` / `fix-lane` | 123.4 | none | — | no |
| [#13649](https://github.com/craigoley/remudero/pull/13649) | `W1-T10283` | `bf3486852d3d` | F | `own-red` / `fix-lane` | 114.9 | none | — | no |
| [#13651](https://github.com/craigoley/remudero/pull/13651) | `W1-T3829` | `38dc9ea80e8b` | F | `own-red` / `fix-lane` | 46.9 | none | — | yes |
| [#13651](https://github.com/craigoley/remudero/pull/13651) | `W1-T3829` | `cf5b1a0e4899` | F | `own-red` / `fix-lane` | 152.5 | none | — | yes |
| [#13651](https://github.com/craigoley/remudero/pull/13651) | `W1-T3829` | `eec3dc3cbab9` | F | `own-red` / `fix-lane` | 62.1 | none | — | yes |
| [#13652](https://github.com/craigoley/remudero/pull/13652) | `unfiled` | `4a69831d1cd6` | F | `own-red` / `fix-lane` | 173.2 | none | — | no |
| [#13657](https://github.com/craigoley/remudero/pull/13657) | `W1-T10141` | `99475de89591` | F | `own-red` / `fix-lane` | 58.9 | none | — | yes |
| [#13663](https://github.com/craigoley/remudero/pull/13663) | `unfiled` | `6ffad93e876d` | F | `own-red` / `fix-lane` | 172.5 | none | — | no |
| [#13668](https://github.com/craigoley/remudero/pull/13668) | `unfiled` | `946a72a7be23` | F | `own-red` / `fix-lane` | 201.8 | none | — | no |
| [#13669](https://github.com/craigoley/remudero/pull/13669) | `unfiled` | `148c41722b27` | F | `own-red` / `fix-lane` | 203.9 | none | — | no |
| [#13673](https://github.com/craigoley/remudero/pull/13673) | `main-repair-42b5ed52bcd1` | `f9bda5a0a424` | R | `own-red` / `fix-lane` | 151.9 | none | — | yes |
| [#13735](https://github.com/craigoley/remudero/pull/13735) | unattributed | `711b8a31b30a` | R | `plan-proof-unrunnable` / `operator` | 7.9 | none | — | no |
| [#13736](https://github.com/craigoley/remudero/pull/13736) | `W1-T8945` | `447f72b042e0` | F | `own-red` / `fix-lane` | 45.2 | none | — | yes |
| [#13776](https://github.com/craigoley/remudero/pull/13776) | `W1-T9119` | `860bfb9940c0` | F | `own-red` / `fix-lane` | 51.4 | none | — | yes |
| [#13789](https://github.com/craigoley/remudero/pull/13789) | `W1-T10228` | `54e7ea38c107` | F | `own-red` / `fix-lane` | 54.6 | none | — | yes |
| [#13836](https://github.com/craigoley/remudero/pull/13836) | unattributed | `a9ea16df0419` | F | `own-red` / `fix-lane` | 70.7 | none | — | no |
| [#13839](https://github.com/craigoley/remudero/pull/13839) | `unfiled` | `129c35e35d11` | F | `own-red` / `fix-lane` | 80.7 | none | — | no |
| [#13842](https://github.com/craigoley/remudero/pull/13842) | `W1-T10430` | `93517adbba84` | F | `own-red` / `fix-lane` | 91.3 | none | — | no |
| [#13845](https://github.com/craigoley/remudero/pull/13845) | `W1-T10287` | `710449a815a4` | F | `own-red` / `fix-lane` | 49.8 | none | — | no |
| [#13848](https://github.com/craigoley/remudero/pull/13848) | `W1-T9931` | `b4411556abed` | F | `own-red` / `fix-lane` | 70.5 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `129cfaf435be` | F | `review-failed` / `fix-lane` | 183.4 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `1313f0122b14` | F | `review-failed` / `fix-lane` | 98.1 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `266931201899` | F | `review-failed` / `fix-lane` | 198.7 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `7024ace5224c` | F | `review-failed` / `fix-lane` | 311.1 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `7ecddddd77f9` | R | `own-red` / `fix-lane` | 271.0 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `ab652246e254` | F | `own-red` / `fix-lane` | 89.1 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `dc14cef23f3d` | F | `review-failed` / `fix-lane` | 81.9 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `e5ca749530fb` | F | `own-red` / `fix-lane` | 125.2 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `16248d4d9da4` | F | `review-failed` / `fix-lane` | 491.3 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `1f1d72ddffcf` | F | `review-failed` / `fix-lane` | 256.6 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `5ae657376957` | F | `review-failed` / `fix-lane` | 226.8 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `7f39702250f6` | F | `review-failed` / `fix-lane` | 373.4 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `b3af8f7dbd52` | F | `own-red` / `fix-lane` | 167.7 | none | — | yes |
| [#13876](https://github.com/craigoley/remudero/pull/13876) | `W1-T8267` | `50343e2abf5d` | F | `own-red` / `fix-lane` | 52.5 | none | — | yes |
| [#13876](https://github.com/craigoley/remudero/pull/13876) | `W1-T8267` | `675e3c77a80a` | F | `own-red` / `fix-lane` | 49.9 | none | — | yes |
| [#13877](https://github.com/craigoley/remudero/pull/13877) | `W1-T9499` | `2f8dd2aadaaf` | F | `review-failed` / `fix-lane` | 152.8 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `01c23f57c961` | F | `own-red` / `fix-lane` | 439.9 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `1bf7f813ff9c` | F | `own-red` / `fix-lane` | 285.0 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `3b467d4ea989` | F | `review-failed` / `fix-lane` | 117.3 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `5c23064748c7` | F | `own-red` / `fix-lane` | 46.6 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `dada4c15634e` | F | `review-failed` / `fix-lane` | 217.1 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `dd9420a7a577` | F | `own-red` / `fix-lane` | 440.1 | none | — | yes |
| [#13907](https://github.com/craigoley/remudero/pull/13907) | `W1-T9031` | `5bc42cfad701` | F | `own-red` / `fix-lane` | 62.2 | none | — | yes |
| [#13907](https://github.com/craigoley/remudero/pull/13907) | `W1-T9031` | `82aa0f2e5c45` | F | `own-red` / `fix-lane` | 49.2 | none | — | yes |
| [#13909](https://github.com/craigoley/remudero/pull/13909) | `W1-T10507` | `94196849b65d` | F | `own-red` / `fix-lane` | 51.2 | none | — | yes |
| [#13910](https://github.com/craigoley/remudero/pull/13910) | `unfiled` | `2c727e9abda5` | F | `own-red` / `fix-lane` | 70.5 | none | — | no |
| [#13910](https://github.com/craigoley/remudero/pull/13910) | `unfiled` | `dc5d13d116b8` | F | `review-failed` / `fix-lane` | 65.2 | none | — | no |
| [#13913](https://github.com/craigoley/remudero/pull/13913) | `W1-T9545` | `b7cbce8e0820` | F | `review-failed` / `fix-lane` | 130.5 | none | — | yes |
| [#13919](https://github.com/craigoley/remudero/pull/13919) | `unfiled` | `87a4c308fb2f` | F | `own-red` / `fix-lane` | 65.4 | none | — | no |
| [#13920](https://github.com/craigoley/remudero/pull/13920) | `W1-T9585` | `e293545ceba5` | F | `own-red` / `fix-lane` | 349.6 | none | — | yes |
| [#13922](https://github.com/craigoley/remudero/pull/13922) | `unfiled` | `82ac03873eda` | F | `own-red` / `fix-lane` | 48.2 | none | — | no |
| [#13938](https://github.com/craigoley/remudero/pull/13938) | `W1-T10511` | `0b00870b5739` | F | `review-failed` / `fix-lane` | 140.4 | none | — | yes |
| [#13939](https://github.com/craigoley/remudero/pull/13939) | `W1-T9454` | `a8455410d76e` | F | `own-red` / `fix-lane` | 153.1 | none | — | yes |
| [#13945](https://github.com/craigoley/remudero/pull/13945) | `unfiled` | `f31afd04dfa1` | F | `review-failed` / `fix-lane` | 52.3 | none | — | no |
| [#13946](https://github.com/craigoley/remudero/pull/13946) | `W1-T10512` | `47f9c6907823` | F | `own-red` / `fix-lane` | 48.6 | none | — | yes |
| [#13952](https://github.com/craigoley/remudero/pull/13952) | `W1-T9578` | `189e996ca0f0` | F | `review-failed` / `fix-lane` | 213.8 | none | — | yes |
| [#13952](https://github.com/craigoley/remudero/pull/13952) | `W1-T9578` | `4abb445663e3` | F | `own-red` / `fix-lane` | 107.8 | none | — | yes |
| [#13952](https://github.com/craigoley/remudero/pull/13952) | `W1-T9578` | `54d1050996d5` | F | `own-red` / `fix-lane` | 79.5 | none | — | yes |
| [#13958](https://github.com/craigoley/remudero/pull/13958) | `W1-T9772` | `006d133b903a` | R | `own-red` / `fix-lane` | 88.9 | none | — | no |
| [#13958](https://github.com/craigoley/remudero/pull/13958) | `W1-T9772` | `226fecf39916` | R | `plan-proof-unrunnable` / `operator` | 39.2 | none | — | no |
| [#13959](https://github.com/craigoley/remudero/pull/13959) | `unfiled` | `4bc7fbc872c1` | F | `review-failed` / `fix-lane` | 87.4 | none | — | no |
| [#13992](https://github.com/craigoley/remudero/pull/13992) | `unfiled` | `c073a05c9f44` | F | `own-red` / `fix-lane` | 51.3 | none | — | no |
| [#13992](https://github.com/craigoley/remudero/pull/13992) | `unfiled` | `c1536efde412` | F | `review-failed` / `fix-lane` | 122.7 | none | — | no |
| [#13992](https://github.com/craigoley/remudero/pull/13992) | `unfiled` | `eaefddb4f0bb` | F | `review-failed` / `fix-lane` | 69.6 | none | — | no |
| [#13996](https://github.com/craigoley/remudero/pull/13996) | `W1-T10558` | `03ced59c4ce7` | F | `review-failed` / `fix-lane` | 618.1 | none | — | no |
| [#13996](https://github.com/craigoley/remudero/pull/13996) | `W1-T10558` | `2739c776bd02` | F | `review-failed` / `fix-lane` | 79.7 | none | — | no |
| [#13996](https://github.com/craigoley/remudero/pull/13996) | `W1-T10558` | `c69aefa404ee` | F | `own-red` / `fix-lane` | 65.1 | none | — | no |
| [#14002](https://github.com/craigoley/remudero/pull/14002) | unattributed | `c9a8786957c7` | R | `plan-proof-unrunnable` / `operator` | 12.9 | none | — | no |
| [#14003](https://github.com/craigoley/remudero/pull/14003) | `W1-T9918` | `ae055ba7bce4` | F | `review-failed` / `fix-lane` | 134.4 | none | — | yes |
| [#14003](https://github.com/craigoley/remudero/pull/14003) | `W1-T9918` | `f22dd324c90a` | F | `own-red` / `fix-lane` | 147.1 | none | — | yes |
| [#14004](https://github.com/craigoley/remudero/pull/14004) | `unfiled` | `5d6773e28662` | F | `own-red` / `fix-lane` | 184.6 | none | — | no |
| [#14004](https://github.com/craigoley/remudero/pull/14004) | `unfiled` | `672b64c30884` | F | `own-red` / `fix-lane` | 46.6 | none | — | no |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `0dc6f808a95f` | F | `own-red` / `fix-lane` | 209.5 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `35ed8050c060` | F | `own-red` / `fix-lane` | 255.7 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `cc0a3902842b` | F | `own-red` / `fix-lane` | 64.4 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `d19244cf7b06` | F | `own-red` / `fix-lane` | 244.0 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `db8f2754fc63` | F | `own-red` / `fix-lane` | 265.1 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `f4bdf691164a` | F | `own-red` / `fix-lane` | 171.8 | none | — | yes |
| [#14012](https://github.com/craigoley/remudero/pull/14012) | unattributed | `fd33bdf80ea4` | R | `plan-proof-unrunnable` / `operator` | 12.4 | none | — | no |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `37887e7a390f` | F | `own-red` / `fix-lane` | 105.2 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `694a778b0dfc` | F | `own-red` / `fix-lane` | 103.1 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `6b1a9d502457` | F | `review-failed` / `fix-lane` | 187.2 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `724e8e9cf460` | F | `review-failed` / `fix-lane` | 53.9 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `f5493467950e` | F | `review-failed` / `fix-lane` | 273.1 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `f6f0f4ae7592` | F | `own-red` / `fix-lane` | 168.8 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `fb0cfeee8fcf` | F | `own-red` / `fix-lane` | 255.0 | none | — | yes |
| [#14066](https://github.com/craigoley/remudero/pull/14066) | `W1-T10306` | `6258ed5d8ecf` | F | `own-red` / `fix-lane` | 55.4 | none | — | yes |
| [#14066](https://github.com/craigoley/remudero/pull/14066) | `W1-T10306` | `f87708fe680c` | F | `own-red` / `fix-lane` | 168.6 | none | — | yes |
| [#14074](https://github.com/craigoley/remudero/pull/14074) | unattributed | `97d48d2b9fee` | R | `plan-proof-unrunnable` / `operator` | 0.0 | none | — | no |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | `56f26dbd3d4a` | F | `review-failed` / `fix-lane` | 134.0 | none | — | yes |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | `868b610564f4` | R | `review-failed` / `fix-lane` | 87.0 | none | — | yes |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | `e0663af480e1` | F | `own-red` / `fix-lane` | 173.8 | none | — | yes |
| [#14133](https://github.com/craigoley/remudero/pull/14133) | `W1-T5875` | `2e6ecb38a7be` | F | `own-red` / `fix-lane` | 61.5 | none | — | yes |
| [#14133](https://github.com/craigoley/remudero/pull/14133) | `W1-T5875` | `45f487f5da07` | F | `own-red` / `fix-lane` | 185.2 | none | — | yes |
| [#14160](https://github.com/craigoley/remudero/pull/14160) | unattributed | `e95a2742f8c7` | R | `own-red` / `fix-lane` | 39.0 | none | — | no |
| [#14173](https://github.com/craigoley/remudero/pull/14173) | `W1-T10576` | `2580a79db060` | F | `review-failed` / `fix-lane` | 105.7 | none | — | no |
| [#14173](https://github.com/craigoley/remudero/pull/14173) | `W1-T10576` | `521f8721c4ca` | F | `own-red` / `fix-lane` | 114.8 | none | — | no |
| [#14173](https://github.com/craigoley/remudero/pull/14173) | `W1-T10576` | `c11d42a04ea6` | F | `review-failed` / `fix-lane` | 72.3 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `00827de3e254` | F | `own-red` / `fix-lane` | 142.7 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `080422772829` | F | `review-failed` / `fix-lane` | 95.4 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `21c519d00063` | R | `own-red` / `fix-lane` | 48.6 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `5a92ec070ffb` | F | `own-red` / `fix-lane` | 149.9 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `af360fd53b71` | F | `review-failed` / `fix-lane` | 99.5 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `d175c661bc9c` | R | `own-red` / `fix-lane` | 419.0 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `d6a699fc5d78` | F | `review-failed` / `fix-lane` | 145.3 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `db550385af26` | F | `own-red` / `fix-lane` | 95.5 | none | — | no |
| [#14180](https://github.com/craigoley/remudero/pull/14180) | `W1-T10614` | `0f13faefde7e` | F | `own-red` / `fix-lane` | 117.1 | none | — | no |
| [#14180](https://github.com/craigoley/remudero/pull/14180) | `W1-T10614` | `829d07642b93` | F | `own-red` / `fix-lane` | 53.4 | none | — | no |
| [#14195](https://github.com/craigoley/remudero/pull/14195) | `W1-T10431` | `243e14ee6b4a` | F | `review-failed` / `fix-lane` | 94.1 | none | — | no |
| [#14195](https://github.com/craigoley/remudero/pull/14195) | `W1-T10431` | `4f36a6b65ea1` | F | `review-failed` / `fix-lane` | 78.8 | none | — | no |
| [#14195](https://github.com/craigoley/remudero/pull/14195) | `W1-T10431` | `5c01a485db11` | F | `review-failed` / `fix-lane` | 422.9 | none | — | no |
| [#14196](https://github.com/craigoley/remudero/pull/14196) | `unfiled` | `544d07913965` | F | `own-red` / `fix-lane` | 69.0 | none | — | no |
| [#14196](https://github.com/craigoley/remudero/pull/14196) | `unfiled` | `6106f56ce207` | F | `own-red` / `fix-lane` | 297.5 | none | — | no |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | `84c5d791850c` | F | `own-red` / `fix-lane` | 90.7 | none | — | no |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | `85b74fbb27db` | F | `own-red` / `fix-lane` | 241.5 | none | — | no |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | `fc92158516f2` | F | `own-red` / `fix-lane` | 117.5 | none | — | no |
| [#14208](https://github.com/craigoley/remudero/pull/14208) | `W1-T10612` | `3fbd410d9c49` | F | `own-red` / `fix-lane` | 92.6 | none | — | no |
| [#14208](https://github.com/craigoley/remudero/pull/14208) | `W1-T10612` | `656eb82f836f` | F | `own-red` / `fix-lane` | 64.6 | none | — | no |
| [#14208](https://github.com/craigoley/remudero/pull/14208) | `W1-T10612` | `dc5cb0c40b0e` | F | `own-red` / `fix-lane` | 129.9 | none | — | no |
| [#14209](https://github.com/craigoley/remudero/pull/14209) | `unfiled` | `599841d21db1` | F | `own-red` / `fix-lane` | 141.0 | none | — | no |
| [#14209](https://github.com/craigoley/remudero/pull/14209) | `unfiled` | `f338fa20a1d5` | F | `own-red` / `fix-lane` | 263.0 | none | — | no |
| [#14214](https://github.com/craigoley/remudero/pull/14214) | unattributed | `3dc5dd10b54f` | R | `plan-proof-unrunnable` / `operator` | 5.3 | none | — | no |
| [#14215](https://github.com/craigoley/remudero/pull/14215) | unattributed | `73efa43ce093` | R | `own-red` / `fix-lane` | 279.3 | none | — | no |
| [#14217](https://github.com/craigoley/remudero/pull/14217) | `unfiled` | `409e894a7f6e` | F | `own-red` / `fix-lane` | 63.3 | none | — | no |
| [#14217](https://github.com/craigoley/remudero/pull/14217) | `unfiled` | `4ec1cb698140` | F | `own-red` / `fix-lane` | 92.7 | none | — | no |
| [#14217](https://github.com/craigoley/remudero/pull/14217) | `unfiled` | `ceb90ec37ddc` | F | `own-red` / `fix-lane` | 116.8 | none | — | no |
| [#14235](https://github.com/craigoley/remudero/pull/14235) | `unfiled` | `f82de3ce75c2` | F | `review-failed` / `fix-lane` | 96.4 | none | — | no |
| [#14247](https://github.com/craigoley/remudero/pull/14247) | `W1-T10267` | `a2ab0dd12b48` | F | `own-red` / `fix-lane` | 100.4 | none | — | yes |
| [#14247](https://github.com/craigoley/remudero/pull/14247) | `W1-T10267` | `e91037b757bd` | F | `review-failed` / `fix-lane` | 75.5 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `1f4c040078f4` | F | `review-failed` / `fix-lane` | 314.4 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `2a49de1f8062` | R | `own-red` / `fix-lane` | 89.1 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `6bd0c891adc1` | F | `own-red` / `fix-lane` | 194.0 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `c7b2005681ce` | F | `own-red` / `fix-lane` | 86.6 | none | — | yes |
| [#14255](https://github.com/craigoley/remudero/pull/14255) | unattributed | `2c73e74d556d` | R | `plan-proof-unrunnable` / `operator` | 0.0 | none | — | no |
| [#14271](https://github.com/craigoley/remudero/pull/14271) | `W1-T10398` | `4aa46b2f2f23` | R | `review-failed` / `fix-lane` | 76.0 | none | — | yes |
| [#14281](https://github.com/craigoley/remudero/pull/14281) | `unfiled` | `c88805f84ec3` | F | `own-red` / `fix-lane` | 127.2 | none | — | no |
| [#14284](https://github.com/craigoley/remudero/pull/14284) | `W1-T10339` | `0653e60331c3` | F | `own-red` / `fix-lane` | 80.9 | none | — | yes |
| [#14284](https://github.com/craigoley/remudero/pull/14284) | `W1-T10339` | `7d26978f006f` | F | `review-failed` / `fix-lane` | 216.6 | none | — | yes |
| [#14284](https://github.com/craigoley/remudero/pull/14284) | `W1-T10339` | `9a69c3ffe2b8` | F | `own-red` / `fix-lane` | 102.9 | none | — | yes |
| [#14287](https://github.com/craigoley/remudero/pull/14287) | `unfiled` | `72b147f6fc61` | F | `own-red` / `fix-lane` | 93.0 | none | — | no |
| [#14287](https://github.com/craigoley/remudero/pull/14287) | `unfiled` | `9069a5f97bcc` | F | `own-red` / `fix-lane` | 71.5 | none | — | no |
| [#14291](https://github.com/craigoley/remudero/pull/14291) | `unfiled` | `383faf1e58dc` | F | `review-failed` / `fix-lane` | 71.8 | none | — | no |
| [#14312](https://github.com/craigoley/remudero/pull/14312) | `W1-T10635` | `f06a32fedc10` | F | `own-red` / `fix-lane` | 72.4 | none | — | no |
| [#14314](https://github.com/craigoley/remudero/pull/14314) | `W1-T10407` | `0a96a2821d0d` | F | `own-red` / `fix-lane` | 68.5 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `4ae31aa67652` | F | `own-red` / `fix-lane` | 113.2 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `4fc7a477416f` | F | `review-failed` / `fix-lane` | 122.1 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `55c2167c82c3` | R | `review-failed` / `fix-lane` | 128.6 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `7ae2b8eba1fb` | F | `review-failed` / `fix-lane` | 171.5 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `895354f02b51` | R | `review-failed` / `fix-lane` | 103.7 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `bd1bee9288e8` | R | `review-failed` / `fix-lane` | 484.9 | none | — | yes |
| [#14332](https://github.com/craigoley/remudero/pull/14332) | `W1-T10350` | `03a834818c21` | F | `review-failed` / `fix-lane` | 102.6 | none | — | yes |
| [#14332](https://github.com/craigoley/remudero/pull/14332) | `W1-T10350` | `61fc0b1ef6c3` | F | `own-red` / `fix-lane` | 71.5 | none | — | yes |
| [#14350](https://github.com/craigoley/remudero/pull/14350) | `unfiled` | `06755416c142` | F | `review-failed` / `fix-lane` | 55.2 | none | — | no |
| [#14350](https://github.com/craigoley/remudero/pull/14350) | `unfiled` | `3a00b1c0455c` | F | `own-red` / `fix-lane` | 113.2 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `50627e43bb5f` | R | `own-red` / `fix-lane` | 249.0 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `9dc839cd4b85` | F | `own-red` / `fix-lane` | 228.4 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `a718e54209c6` | F | `own-red` / `fix-lane` | 70.4 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `fa94f25e59aa` | R | `own-red` / `fix-lane` | 233.4 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `17489e47069d` | F | `review-failed` / `fix-lane` | 205.5 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `1f3f8b96527a` | F | `review-failed` / `fix-lane` | 106.0 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `3cde39fb11d4` | F | `own-red` / `fix-lane` | 113.9 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `426c9aaff78d` | R | `own-red` / `fix-lane` | 359.2 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `7af725ee56d1` | R | `own-red` / `fix-lane` | 182.8 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `7d53efb6c34f` | F | `review-failed` / `fix-lane` | 97.7 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `d0a5d8452e3a` | R | `escalated` / `NONE` | 0.0 | none | — | no |
| [#14383](https://github.com/craigoley/remudero/pull/14383) | `W1-T10613` | `49229ce43ef2` | F | `own-red` / `fix-lane` | 83.6 | none | — | no |
| [#14391](https://github.com/craigoley/remudero/pull/14391) | unattributed | `314f5613df52` | F | `own-red` / `fix-lane` | 61.5 | none | — | no |
| [#14392](https://github.com/craigoley/remudero/pull/14392) | unattributed | `9c9e3193ae84` | R | `plan-proof-unrunnable` / `operator` | 8.5 | none | — | no |
| [#14393](https://github.com/craigoley/remudero/pull/14393) | `W1-T10675` | `ef538a82a457` | F | `own-red` / `fix-lane` | 98.7 | none | — | no |
| [#14394](https://github.com/craigoley/remudero/pull/14394) | `W1-T10683` | `c37811b77668` | F | `own-red` / `fix-lane` | 109.6 | none | — | no |
| [#14418](https://github.com/craigoley/remudero/pull/14418) | `W1-T10239` | `927371ab4a85` | F | `review-failed` / `fix-lane` | 88.0 | none | — | yes |
| [#14428](https://github.com/craigoley/remudero/pull/14428) | `W1-T10662` | `ad671808ec90` | F | `own-red` / `fix-lane` | 81.6 | none | — | no |
| [#14428](https://github.com/craigoley/remudero/pull/14428) | `W1-T10662` | `c54ea691f0de` | F | `review-failed` / `fix-lane` | 114.7 | none | — | no |
| [#14428](https://github.com/craigoley/remudero/pull/14428) | `W1-T10662` | `f572e4495849` | F | `review-failed` / `fix-lane` | 51.6 | none | — | no |
| [#14465](https://github.com/craigoley/remudero/pull/14465) | `W1-T10135` | `7b0bc7ec1c2c` | F | `own-red` / `fix-lane` | 49.8 | none | — | no |
| [#14465](https://github.com/craigoley/remudero/pull/14465) | `W1-T10135` | `adf8c2712af8` | F | `own-red` / `fix-lane` | 84.8 | none | — | no |
| [#14465](https://github.com/craigoley/remudero/pull/14465) | `W1-T10135` | `d2a850b14cd8` | F | `own-red` / `fix-lane` | 85.4 | none | — | no |
| [#14467](https://github.com/craigoley/remudero/pull/14467) | `W1-T10075` | `333178109671` | F | `own-red` / `fix-lane` | 279.8 | none | — | yes |
| [#14474](https://github.com/craigoley/remudero/pull/14474) | `unfiled` | `d9efa401bbec` | F | `own-red` / `fix-lane` | 116.0 | none | — | no |
| [#14495](https://github.com/craigoley/remudero/pull/14495) | `unfiled` | `51429a66add3` | F | `own-red` / `fix-lane` | 132.1 | none | — | no |
| [#14522](https://github.com/craigoley/remudero/pull/14522) | `unfiled` | `c35591b9c276` | R | `own-red` / `fix-lane` | 125.8 | none | — | no |
| [#14530](https://github.com/craigoley/remudero/pull/14530) | `unfiled` | `44f55be59c2b` | F | `review-failed` / `fix-lane` | 273.6 | none | — | no |
| [#14531](https://github.com/craigoley/remudero/pull/14531) | `W1-T10615` | `4cfb73ed7eb3` | F | `review-failed` / `fix-lane` | 62.8 | none | — | yes |
| [#14531](https://github.com/craigoley/remudero/pull/14531) | `W1-T10615` | `58af942b1bb8` | F | `review-failed` / `fix-lane` | 63.9 | none | — | yes |
| [#14543](https://github.com/craigoley/remudero/pull/14543) | `W1-T10726` | `bd171137b777` | F | `review-failed` / `fix-lane` | 93.9 | none | — | yes |
| [#14561](https://github.com/craigoley/remudero/pull/14561) | `unfiled` | `be4ee7be67d0` | F | `own-red` / `fix-lane` | 60.5 | none | — | no |
| [#14566](https://github.com/craigoley/remudero/pull/14566) | unattributed | `7042701d7ff8` | R | `plan-proof-unrunnable` / `operator` | 0.0 | none | — | no |
| [#14567](https://github.com/craigoley/remudero/pull/14567) | `W1-T10411` | `27886fc9f50c` | F | `own-red` / `fix-lane` | 379.0 | none | — | yes |
| [#14579](https://github.com/craigoley/remudero/pull/14579) | `W1-T9950` | `498b2383d2b0` | F | `own-red` / `fix-lane` | 79.7 | none | — | yes |
| [#14579](https://github.com/craigoley/remudero/pull/14579) | `W1-T9950` | `710c0b1d8245` | F | `own-red` / `fix-lane` | 100.0 | none | — | yes |
| [#14579](https://github.com/craigoley/remudero/pull/14579) | `W1-T9950` | `f6c1d782c9db` | F | `own-red` / `fix-lane` | 48.7 | none | — | yes |
| [#14587](https://github.com/craigoley/remudero/pull/14587) | `unfiled` | `594bc82a9767` | F | `own-red` / `fix-lane` | 93.2 | none | — | no |
| [#14587](https://github.com/craigoley/remudero/pull/14587) | `unfiled` | `a5e95dac7a58` | R | `own-red` / `fix-lane` | 11.3 | none | — | no |
| [#14617](https://github.com/craigoley/remudero/pull/14617) | `W1-T9865` | `39cc3f69406c` | F | `own-red` / `fix-lane` | 79.5 | none | — | yes |
| [#14618](https://github.com/craigoley/remudero/pull/14618) | `W1-T10257` | `a041492065f0` | F | `own-red` / `fix-lane` | 104.7 | none | — | yes |
| [#14620](https://github.com/craigoley/remudero/pull/14620) | `unfiled` | `adfe3779cfe9` | F | `review-failed` / `fix-lane` | 73.3 | none | — | no |
| [#14620](https://github.com/craigoley/remudero/pull/14620) | `unfiled` | `edb5f130c523` | F | `own-red` / `fix-lane` | 49.0 | none | — | no |
| [#14652](https://github.com/craigoley/remudero/pull/14652) | `unfiled` | `f24787be28b8` | F | `own-red` / `fix-lane` | 46.3 | none | — | no |
| [#14654](https://github.com/craigoley/remudero/pull/14654) | `W1-T9235` | `d0d290dea116` | R | `own-red` / `fix-lane` | 21.9 | none | — | yes |
| [#14658](https://github.com/craigoley/remudero/pull/14658) | `W1-T9940` | `cfedd8f0d959` | F | `own-red` / `fix-lane` | 186.9 | none | — | no |
| [#14683](https://github.com/craigoley/remudero/pull/14683) | `W1-T9754` | `12f7da7c9a92` | F | `review-failed` / `fix-lane` | 80.7 | none | — | yes |
| [#14683](https://github.com/craigoley/remudero/pull/14683) | `W1-T9754` | `774af50eb7bc` | F | `own-red` / `fix-lane` | 78.1 | none | — | yes |
| [#14691](https://github.com/craigoley/remudero/pull/14691) | `unfiled` | `3803eb7c4c21` | R | `own-red` / `fix-lane` | 100.7 | none | — | no |
| [#14729](https://github.com/craigoley/remudero/pull/14729) | `W1-T10789` | `6f5eb4942556` | R | `own-red` / `fix-lane` | 6.7 | none | — | no |
| [#14763](https://github.com/craigoley/remudero/pull/14763) | `W1-T10618` | `50628d6f807f` | R | `own-red` / `fix-lane` | 45.4 | none | — | no |
| [#14763](https://github.com/craigoley/remudero/pull/14763) | `W1-T10618` | `7ded8067cf27` | F | `own-red` / `fix-lane` | 89.9 | none | — | no |
| [#14778](https://github.com/craigoley/remudero/pull/14778) | `W1-T10772` | `8b42b243d6e2` | F | `own-red` / `fix-lane` | 63.9 | none | — | yes |
| [#14788](https://github.com/craigoley/remudero/pull/14788) | `unfiled` | `550de9c8dcfc` | F | `review-failed` / `fix-lane` | 75.4 | none | — | no |
| [#14789](https://github.com/craigoley/remudero/pull/14789) | `W1-T9951` | `09af4eb4e950` | F | `own-red` / `fix-lane` | 85.8 | none | — | yes |
| [#14789](https://github.com/craigoley/remudero/pull/14789) | `W1-T9951` | `7e6747017010` | F | `own-red` / `fix-lane` | 91.0 | none | — | yes |
| [#14789](https://github.com/craigoley/remudero/pull/14789) | `W1-T9951` | `7fc13dbc31fb` | F | `own-red` / `fix-lane` | 66.8 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `01bb21193fc7` | F | `review-failed` / `fix-lane` | 98.2 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `0bcc230651b8` | F | `review-failed` / `fix-lane` | 80.9 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `11eca924e02a` | F | `review-failed` / `fix-lane` | 108.2 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `1260fa49996b` | F | `review-failed` / `fix-lane` | 206.8 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `201c16ae1aef` | F | `own-red` / `fix-lane` | 106.5 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `632bde3cbf1a` | R | `review-failed` / `fix-lane` | 50.3 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `730fa6d18ba4` | R | `review-failed` / `fix-lane` | 63.7 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `ba11fc085c8f` | F | `review-failed` / `fix-lane` | 103.8 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `ccd2e06aa8f0` | F | `own-red` / `fix-lane` | 151.4 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `cf7bde8fb765` | R | `review-failed` / `fix-lane` | 123.9 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `fc0588679ed7` | F | `own-red` / `fix-lane` | 110.0 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `feed7245064c` | F | `own-red` / `fix-lane` | 46.1 | none | — | yes |
| [#14806](https://github.com/craigoley/remudero/pull/14806) | `W1-T10574` | `97256c84944d` | F | `review-failed` / `fix-lane` | 81.6 | none | — | yes |
| [#14809](https://github.com/craigoley/remudero/pull/14809) | `W1-T10797` | `008f13c21bad` | R | `own-red` / `fix-lane` | 275.5 | none | — | no |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `416250953ee7` | R | `own-red` / `fix-lane` | 22.2 | none | — | yes |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `8b2a5741cde4` | F | `own-red` / `fix-lane` | 87.4 | none | — | yes |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `9bdb1b136582` | R | `own-red` / `fix-lane` | 29.6 | none | — | yes |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `b56e1437a507` | F | `own-red` / `fix-lane` | 57.7 | none | — | yes |
| [#14818](https://github.com/craigoley/remudero/pull/14818) | `unfiled` | `31bec469c785` | F | `own-red` / `fix-lane` | 102.4 | none | — | no |
| [#14832](https://github.com/craigoley/remudero/pull/14832) | `W1-T10752` | `69024a98693e` | F | `own-red` / `fix-lane` | 90.7 | none | — | yes |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | `a8cbe170dfa4` | R | `own-red` / `fix-lane` | 75.3 | none | — | yes |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | `c6bdc0b78dc4` | F | `review-failed` / `fix-lane` | 101.6 | none | — | yes |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | `d32c6bb859c8` | F | `own-red` / `fix-lane` | 133.5 | none | — | yes |
| [#14861](https://github.com/craigoley/remudero/pull/14861) | `W1-T10820` | `5c66113ea6d9` | R | `own-red` / `fix-lane` | 254.1 | none | — | yes |
| [#14861](https://github.com/craigoley/remudero/pull/14861) | `W1-T10820` | `d15ee7bb64fb` | F | `own-red` / `fix-lane` | 71.6 | none | — | yes |
| [#14862](https://github.com/craigoley/remudero/pull/14862) | `unfiled` | `38b9977c8969` | F | `own-red` / `fix-lane` | 181.6 | none | — | no |
| [#14874](https://github.com/craigoley/remudero/pull/14874) | unattributed | `6351cea38c45` | R | `plan-proof-unrunnable` / `operator` | 186.5 | none | — | no |
| [#14897](https://github.com/craigoley/remudero/pull/14897) | `W1-T10750` | `178f3abec973` | F | `review-failed` / `fix-lane` | 72.9 | none | — | yes |
| [#14897](https://github.com/craigoley/remudero/pull/14897) | `W1-T10750` | `d2a74a49d6b8` | R | `own-red` / `fix-lane` | 75.3 | none | — | yes |
| [#14923](https://github.com/craigoley/remudero/pull/14923) | `W1-T10140` | `4766118038db` | R | `review-failed` / `fix-lane` | 56.3 | none | — | yes |
| [#14942](https://github.com/craigoley/remudero/pull/14942) | `unfiled` | `dd971eb4573f` | F | `own-red` / `fix-lane` | 61.8 | none | — | no |
| [#14957](https://github.com/craigoley/remudero/pull/14957) | `unfiled` | `31b5f511448c` | F | `own-red` / `fix-lane` | 128.0 | none | — | no |
| [#14957](https://github.com/craigoley/remudero/pull/14957) | `unfiled` | `7b8e3ce6d6d6` | F | `own-red` / `fix-lane` | 55.4 | none | — | no |
| [#14962](https://github.com/craigoley/remudero/pull/14962) | unattributed | `28c2bacdfe7e` | F | `own-red` / `fix-lane` | 49.5 | none | — | no |
| [#14986](https://github.com/craigoley/remudero/pull/14986) | `W1-T10562` | `0ee2e1b7ceed` | F | `own-red` / `fix-lane` | 85.2 | none | — | no |
| [#14986](https://github.com/craigoley/remudero/pull/14986) | `W1-T10562` | `a2950f602e59` | F | `own-red` / `fix-lane` | 151.1 | none | — | no |
| [#14986](https://github.com/craigoley/remudero/pull/14986) | `W1-T10562` | `eb2679b5e73c` | F | `own-red` / `fix-lane` | 68.3 | none | — | no |
| [#15002](https://github.com/craigoley/remudero/pull/15002) | `W1-T10875` | `9e10daa44827` | F | `review-failed` / `fix-lane` | 80.0 | none | — | yes |
| [#15018](https://github.com/craigoley/remudero/pull/15018) | `unfiled` | `d51ecbca659d` | F | `review-failed` / `fix-lane` | 130.2 | none | — | no |
| [#15018](https://github.com/craigoley/remudero/pull/15018) | `unfiled` | `ebf9169944fd` | F | `review-failed` / `fix-lane` | 66.9 | none | — | no |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `12aaea0c6425` | F | `own-red` / `fix-lane` | 102.1 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `32f41334a314` | F | `review-failed` / `fix-lane` | 49.9 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `5f0f35f5454e` | F | `own-red` / `fix-lane` | 71.9 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `6530d415e3d4` | R | `own-red` / `fix-lane` | 208.1 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `ad4560530647` | F | `review-failed` / `fix-lane` | 65.5 | none | — | yes |
| [#15027](https://github.com/craigoley/remudero/pull/15027) | `W1-T10843` | `d60d2898add3` | R | `review-failed` / `fix-lane` | 25.5 | none | — | yes |
| [#15030](https://github.com/craigoley/remudero/pull/15030) | unattributed | `8cf29e6d06b8` | F | `own-red` / `fix-lane` | 86.5 | none | — | no |
| [#15034](https://github.com/craigoley/remudero/pull/15034) | `W1-T10666` | `25bdf6ae8a6d` | R | `review-failed` / `fix-lane` | 206.5 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `070c2b8b1ce8` | F | `own-red` / `fix-lane` | 85.0 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `9be99cd1cd12` | F | `own-red` / `fix-lane` | 46.7 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `bc873a0b9ad2` | F | `review-failed` / `fix-lane` | 163.4 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `db9c3893d7b0` | F | `own-red` / `fix-lane` | 54.4 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `e9a790f1ddfa` | F | `own-red` / `fix-lane` | 47.5 | none | — | yes |
| [#15043](https://github.com/craigoley/remudero/pull/15043) | `W1-T4787` | `7d21f9068698` | F | `own-red` / `fix-lane` | 74.8 | none | — | no |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `3638bc8c7012` | R | `own-red` / `fix-lane` | 107.0 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `7fd1ed0df19b` | F | `own-red` / `fix-lane` | 931.1 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `96b7fd4a5def` | F | `own-red` / `fix-lane` | 856.9 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `98f7c7b712c1` | R | `own-red` / `fix-lane` | 140.1 | none | — | yes |
| [#15047](https://github.com/craigoley/remudero/pull/15047) | `unfiled` | `a6e6059e4772` | F | `review-failed` / `fix-lane` | 85.2 | none | — | no |
| [#15059](https://github.com/craigoley/remudero/pull/15059) | `W1-T10856` | `27426b2b13a9` | F | `own-red` / `fix-lane` | 46.3 | none | — | yes |
| [#15059](https://github.com/craigoley/remudero/pull/15059) | `W1-T10856` | `82b481615918` | F | `own-red` / `fix-lane` | 60.4 | none | — | yes |
| [#15059](https://github.com/craigoley/remudero/pull/15059) | `W1-T10856` | `c7d1d100660e` | F | `review-failed` / `fix-lane` | 213.7 | none | — | yes |
| [#15065](https://github.com/craigoley/remudero/pull/15065) | `W1-T10781` | `7c6f773a757d` | R | `review-failed` / `fix-lane` | 1954.0 | none | — | yes |
| [#15065](https://github.com/craigoley/remudero/pull/15065) | `W1-T10781` | `b230236c5c82` | F | `review-failed` / `fix-lane` | 93.5 | none | — | yes |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | `067059e0d447` | F | `own-red` / `fix-lane` | 164.1 | none | — | yes |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | `97024f279cb2` | F | `own-red` / `fix-lane` | 177.5 | none | — | yes |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | `c20fa9247b95` | F | `own-red` / `fix-lane` | 71.0 | none | — | yes |
| [#15074](https://github.com/craigoley/remudero/pull/15074) | `W1-T10851` | `f1d12051ba78` | F | `review-failed` / `fix-lane` | 140.7 | none | — | yes |
| [#15078](https://github.com/craigoley/remudero/pull/15078) | `W1-T10880` | `560be5a3a656` | F | `review-failed` / `fix-lane` | 1071.9 | none | — | no |
| [#15078](https://github.com/craigoley/remudero/pull/15078) | `W1-T10880` | `c10b221d86bd` | F | `own-red` / `fix-lane` | 1124.7 | none | — | no |
| [#15083](https://github.com/craigoley/remudero/pull/15083) | `W1-T5434` | `3500080f2e41` | F | `review-failed` / `fix-lane` | 85.9 | none | — | yes |
| [#15102](https://github.com/craigoley/remudero/pull/15102) | `W1-T10383` | `567cc7704e12` | F | `review-failed` / `fix-lane` | 132.9 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `5f3fd76866cf` | F | `review-failed` / `fix-lane` | 60.6 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `6416e8d28b90` | F | `review-failed` / `fix-lane` | 1029.7 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `7051d0a6a694` | R | `review-failed` / `fix-lane` | 32.7 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `7f479f03915e` | F | `own-red` / `fix-lane` | 92.8 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `93aff7b021d3` | F | `review-failed` / `fix-lane` | 102.5 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `b36be4da1527` | F | `review-failed` / `fix-lane` | 54.5 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `be8c81edcae3` | F | `review-failed` / `fix-lane` | 57.9 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `e34e183ad0ec` | F | `own-red` / `fix-lane` | 49.3 | none | — | yes |
| [#15112](https://github.com/craigoley/remudero/pull/15112) | `W1-T5892` | `e760619300cb` | F | `own-red` / `fix-lane` | 71.8 | none | — | no |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `0ffcf83855de` | F | `review-failed` / `fix-lane` | 194.6 | none | — | yes |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `63aa54b2645a` | F | `own-red` / `fix-lane` | 108.4 | none | — | yes |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `66afff38acb8` | F | `review-failed` / `fix-lane` | 186.0 | none | — | yes |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `984de6b1d95d` | R | `review-failed` / `fix-lane` | 18.9 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `335d023a1ffe` | F | `own-red` / `fix-lane` | 106.2 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `3ee01e90e30a` | F | `review-failed` / `fix-lane` | 170.2 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `79bad06c9402` | F | `own-red` / `fix-lane` | 94.0 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `c5580fc2c5fe` | R | `own-red` / `fix-lane` | 625.8 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `d23cec4bee3c` | F | `review-failed` / `fix-lane` | 529.8 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `ec0ba0045bc3` | R | `review-failed` / `fix-lane` | 162.6 | none | — | yes |
| [#15145](https://github.com/craigoley/remudero/pull/15145) | unattributed | `0c0ef1432e3e` | F | `own-red` / `fix-lane` | 81.3 | none | — | no |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `15c4e84d2194` | F | `own-red` / `fix-lane` | 72.6 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `50eb30cc1759` | F | `own-red` / `fix-lane` | 52.0 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `5818a137953e` | F | `own-red` / `fix-lane` | 691.2 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `a4f9e945e9c1` | F | `own-red` / `fix-lane` | 585.8 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `a97b83b797d9` | F | `own-red` / `fix-lane` | 74.0 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `f30f39aabb55` | F | `review-failed` / `fix-lane` | 163.9 | none | — | yes |
| [#15158](https://github.com/craigoley/remudero/pull/15158) | `W1-T9515` | `a1987334fd5d` | F | `own-red` / `fix-lane` | 121.3 | none | — | yes |
| [#15158](https://github.com/craigoley/remudero/pull/15158) | `W1-T9515` | `f076c6ab1fea` | F | `own-red` / `fix-lane` | 159.3 | none | — | yes |
| [#15160](https://github.com/craigoley/remudero/pull/15160) | `W1-T10830` | `b8db47a7c434` | F | `own-red` / `fix-lane` | 78.3 | none | — | yes |
| [#15160](https://github.com/craigoley/remudero/pull/15160) | `W1-T10830` | `ff2aa6873d4e` | F | `own-red` / `fix-lane` | 91.4 | none | — | yes |
| [#15175](https://github.com/craigoley/remudero/pull/15175) | `W1-T10920` | `447e619c47d6` | F | `review-failed` / `fix-lane` | 107.2 | none | — | no |
| [#15181](https://github.com/craigoley/remudero/pull/15181) | unattributed | `e207c8f1ebeb` | F | `own-red` / `fix-lane` | 109.9 | none | — | no |
| [#15183](https://github.com/craigoley/remudero/pull/15183) | `W1-T10885` | `4564285c44f0` | R | `review-failed` / `fix-lane` | 288.8 | none | — | no |
| [#15183](https://github.com/craigoley/remudero/pull/15183) | `W1-T10885` | `a42f4d467977` | F | `review-failed` / `fix-lane` | 94.8 | none | — | no |
| [#15186](https://github.com/craigoley/remudero/pull/15186) | `W1-T10382` | `3b00f93db140` | F | `review-failed` / `fix-lane` | 289.3 | none | — | yes |
| [#15189](https://github.com/craigoley/remudero/pull/15189) | `W1-T10897` | `ede736ab82fb` | F | `own-red` / `fix-lane` | 65.4 | none | — | yes |
| [#15232](https://github.com/craigoley/remudero/pull/15232) | `PR-15232` | `ddb9d87ca7da` | F | `review-failed` / `fix-lane` | 1475.0 | none | — | no |
| [#15240](https://github.com/craigoley/remudero/pull/15240) | `W1-T10387` | `92f2e5a1b281` | F | `review-failed` / `fix-lane` | 140.8 | none | — | yes |
| [#15244](https://github.com/craigoley/remudero/pull/15244) | `W1-T10829` | `edcf5d1dfbfa` | F | `review-failed` / `fix-lane` | 193.2 | none | — | yes |
| [#15245](https://github.com/craigoley/remudero/pull/15245) | `W1-T10620` | `56f296f7a8d8` | F | `own-red` / `fix-lane` | 101.7 | none | — | yes |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | `0e4612536aba` | F | `own-red` / `fix-lane` | 115.0 | none | — | no |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | `400bc53dfa10` | F | `own-red` / `fix-lane` | 87.8 | none | — | no |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | `e2ded25c6866` | F | `own-red` / `fix-lane` | 1222.8 | none | — | no |
| [#15270](https://github.com/craigoley/remudero/pull/15270) | `W1-T10741` | `cec2e8cfab7d` | F | `review-failed` / `fix-lane` | 72.8 | none | — | yes |
| [#15274](https://github.com/craigoley/remudero/pull/15274) | `W1-T10838` | `bc24a5cb517f` | F | `own-red` / `fix-lane` | 96.2 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `0a265c524117` | F | `review-failed` / `fix-lane` | 128.1 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `0b74d5fc391e` | R | `own-red` / `fix-lane` | 29.7 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `68eca5f6f3d6` | F | `own-red` / `fix-lane` | 114.9 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `98494019eb6b` | F | `review-failed` / `fix-lane` | 62.0 | none | — | yes |
| [#15291](https://github.com/craigoley/remudero/pull/15291) | `W1-T9516` | `f47475f81efa` | R | `review-failed` / `fix-lane` | 115.7 | none | — | yes |
| [#15312](https://github.com/craigoley/remudero/pull/15312) | `W1-T10462` | `9e31d828c6ff` | F | `own-red` / `fix-lane` | 115.9 | none | — | yes |
| [#15312](https://github.com/craigoley/remudero/pull/15312) | `W1-T10462` | `b8656b67f26d` | F | `review-failed` / `fix-lane` | 97.2 | none | — | yes |
| [#15312](https://github.com/craigoley/remudero/pull/15312) | `W1-T10462` | `e9de1d337095` | R | `own-red` / `fix-lane` | 15.7 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `21028b98d175` | R | `own-red` / `fix-lane` | 53.0 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `6341e3395136` | R | `review-failed` / `fix-lane` | 170.0 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `915040e236a2` | F | `review-failed` / `fix-lane` | 145.2 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `a35d38801afe` | R | `review-failed` / `fix-lane` | 324.4 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `a42c2d3e7f83` | R | `own-red` / `fix-lane` | 120.0 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `c1101bb9cb0a` | F | `review-failed` / `fix-lane` | 51.8 | none | — | yes |
| [#15322](https://github.com/craigoley/remudero/pull/15322) | `W1-T9814` | `7061f5c5c6fe` | F | `review-failed` / `fix-lane` | 49.8 | none | — | yes |
| [#15322](https://github.com/craigoley/remudero/pull/15322) | `W1-T9814` | `b0cb27f3e947` | F | `review-failed` / `fix-lane` | 260.3 | none | — | yes |
| [#15332](https://github.com/craigoley/remudero/pull/15332) | `W1-T9734` | `057fa48bcce6` | F | `review-failed` / `fix-lane` | 104.2 | none | — | yes |
| [#15332](https://github.com/craigoley/remudero/pull/15332) | `W1-T9734` | `83965be728d2` | R | `own-red` / `fix-lane` | 17.9 | none | — | yes |
| [#15332](https://github.com/craigoley/remudero/pull/15332) | `W1-T9734` | `bf736388b7b2` | F | `own-red` / `fix-lane` | 108.5 | none | — | yes |
| [#15335](https://github.com/craigoley/remudero/pull/15335) | `W1-T10935` | `6400aee75970` | F | `own-red` / `fix-lane` | 113.9 | none | — | no |
| [#15335](https://github.com/craigoley/remudero/pull/15335) | `W1-T10935` | `8621f15403f5` | F | `review-failed` / `fix-lane` | 59.4 | none | — | no |
| [#15335](https://github.com/craigoley/remudero/pull/15335) | `W1-T10935` | `dbd375ec4d24` | F | `review-failed` / `fix-lane` | 80.9 | none | — | no |
| [#15342](https://github.com/craigoley/remudero/pull/15342) | `W1-T10839` | `2183e109c3dc` | F | `review-failed` / `fix-lane` | 87.5 | none | — | yes |
| [#15342](https://github.com/craigoley/remudero/pull/15342) | `W1-T10839` | `a07aa529b429` | R | `own-red` / `fix-lane` | 98.7 | none | — | yes |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | `2199787271df` | R | `own-red` / `fix-lane` | 74.4 | none | — | yes |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | `571333506432` | R | `own-red` / `fix-lane` | 69.8 | none | — | yes |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | `682bbd855adc` | R | `review-failed` / `fix-lane` | 50.3 | none | — | yes |
| [#15368](https://github.com/craigoley/remudero/pull/15368) | `W1-T10961` | `c0f339b81f77` | F | `own-red` / `fix-lane` | 861.8 | none | — | yes |
| [#15380](https://github.com/craigoley/remudero/pull/15380) | `unfiled` | `74359b2a3d46` | R | `own-red` / `fix-lane` | 537.3 | none | — | no |
| [#15380](https://github.com/craigoley/remudero/pull/15380) | `unfiled` | `7b422bbbaada` | F | `own-red` / `fix-lane` | 125.0 | none | — | no |
| [#15382](https://github.com/craigoley/remudero/pull/15382) | `W1-T9911` | `71e5199ec67e` | F | `review-failed` / `fix-lane` | 84.9 | none | — | yes |
| [#15382](https://github.com/craigoley/remudero/pull/15382) | `W1-T9911` | `a39180bbeae5` | F | `review-failed` / `fix-lane` | 136.3 | none | — | yes |
| [#15382](https://github.com/craigoley/remudero/pull/15382) | `W1-T9911` | `c8fdbdc31b29` | F | `own-red` / `fix-lane` | 103.6 | none | — | yes |
| [#15384](https://github.com/craigoley/remudero/pull/15384) | `W1-T9735` | `912b96a3a65a` | R | `own-red` / `fix-lane` | 92.7 | none | — | yes |
| [#15384](https://github.com/craigoley/remudero/pull/15384) | `W1-T9735` | `c9bbb2154f15` | F | `own-red` / `fix-lane` | 116.2 | none | — | yes |
| [#15396](https://github.com/craigoley/remudero/pull/15396) | `W1-T9815` | `22d768c5c912` | F | `own-red` / `fix-lane` | 191.7 | none | — | yes |
| [#15404](https://github.com/craigoley/remudero/pull/15404) | `W1-T10661` | `36227c92e034` | F | `own-red` / `fix-lane` | 72.1 | none | — | yes |
| [#15404](https://github.com/craigoley/remudero/pull/15404) | `W1-T10661` | `e3802f8a7abe` | F | `own-red` / `fix-lane` | 51.1 | none | — | yes |
| [#15404](https://github.com/craigoley/remudero/pull/15404) | `W1-T10661` | `f4a25ce82040` | R | `review-failed` / `fix-lane` | 600.1 | none | — | yes |
| [#15419](https://github.com/craigoley/remudero/pull/15419) | `W1-T9966` | `77de72b0f78b` | R | `review-failed` / `fix-lane` | 600.1 | none | — | yes |
| [#15422](https://github.com/craigoley/remudero/pull/15422) | `W1-T10946` | `07f0a1b083e2` | F | `own-red` / `fix-lane` | 67.2 | none | — | yes |
| [#15422](https://github.com/craigoley/remudero/pull/15422) | `W1-T10946` | `cf01599059f0` | R | `review-failed` / `fix-lane` | 67.4 | none | — | yes |
| [#15423](https://github.com/craigoley/remudero/pull/15423) | `W1-T10841` | `376de3820514` | F | `own-red` / `fix-lane` | 54.4 | none | — | yes |
| [#15434](https://github.com/craigoley/remudero/pull/15434) | `W1-T10186` | `90977c311bcb` | F | `own-red` / `fix-lane` | 576.8 | none | — | yes |
| [#15438](https://github.com/craigoley/remudero/pull/15438) | `W1-T10840` | `5dd7ab1ac0ce` | F | `review-failed` / `fix-lane` | 146.8 | none | — | yes |
| [#15444](https://github.com/craigoley/remudero/pull/15444) | `unfiled` | `3e622c29e8b8` | F | `own-red` / `fix-lane` | 102.9 | none | — | no |
| [#15472](https://github.com/craigoley/remudero/pull/15472) | `W1-T9801` | `b5e2bd476616` | F | `own-red` / `fix-lane` | 74.2 | none | — | yes |
| [#15477](https://github.com/craigoley/remudero/pull/15477) | `W1-T10866` | `023ba7f11786` | F | `review-failed` / `fix-lane` | 311.3 | none | — | yes |
| [#15477](https://github.com/craigoley/remudero/pull/15477) | `W1-T10866` | `92ff0d5aad84` | F | `review-failed` / `fix-lane` | 86.3 | none | — | yes |
| [#15479](https://github.com/craigoley/remudero/pull/15479) | `W1-T9705` | `f6ee8df594b0` | R | `own-red` / `fix-lane` | 27.5 | none | — | yes |
| [#15483](https://github.com/craigoley/remudero/pull/15483) | `W1-T9733` | `f9277a2633b8` | F | `own-red` / `fix-lane` | 244.3 | none | — | yes |
| [#15488](https://github.com/craigoley/remudero/pull/15488) | `W1-T9732` | `47198c3587db` | F | `own-red` / `fix-lane` | 312.3 | none | — | yes |
| [#15493](https://github.com/craigoley/remudero/pull/15493) | `W1-T9713` | `1a12870cda80` | F | `own-red` / `fix-lane` | 101.8 | none | — | yes |
| [#15493](https://github.com/craigoley/remudero/pull/15493) | `W1-T9713` | `725fb61a626a` | F | `own-red` / `fix-lane` | 57.8 | none | — | yes |
| [#15520](https://github.com/craigoley/remudero/pull/15520) | `W1-T10842` | `e5323f3fb077` | F | `own-red` / `fix-lane` | 75.0 | none | — | yes |
| [#15532](https://github.com/craigoley/remudero/pull/15532) | `W1-T10573` | `72ca8c9e685f` | F | `own-red` / `fix-lane` | 69.6 | none | — | no |

### December 19–26

| PR | Task | Head | Disposition | Blocker / owner | Age (min) | Rung | Cap hit | Requeueable |
| --- | --- | --- | --- | --- | ---: | --- | --- | --- |
| [#22792](https://github.com/craigoley/remudero/pull/22792) | `W1-T9741` | `50ff5ad9eac1` | F | `review-failed` / `fix-lane` | 397.1 | none | — | yes |
| [#22792](https://github.com/craigoley/remudero/pull/22792) | `W1-T9741` | `bf5f1aa9af54` | R | `review-failed` / `fix-lane` | 409.3 | none | — | yes |
| [#22808](https://github.com/craigoley/remudero/pull/22808) | `W1-T14538` | `2a8fc775f495` | F | `own-red` / `fix-lane` | 160.1 | none | — | yes |
| [#22808](https://github.com/craigoley/remudero/pull/22808) | `W1-T14538` | `91e80fa53448` | F | `review-failed` / `fix-lane` | 307.4 | none | — | yes |
| [#22808](https://github.com/craigoley/remudero/pull/22808) | `W1-T14538` | `e61f693e2deb` | F | `own-red` / `fix-lane` | 78.7 | none | — | yes |
| [#22819](https://github.com/craigoley/remudero/pull/22819) | `W1-T14183` | `b88acf7a1667` | F | `own-red` / `fix-lane` | 595.2 | none | — | yes |
| [#22844](https://github.com/craigoley/remudero/pull/22844) | `W1-T14946` | `6b31676a166c` | F | `review-failed` / `fix-lane` | 100.1 | none | — | yes |
| [#22853](https://github.com/craigoley/remudero/pull/22853) | `W1-T14646` | `eb5001997553` | F | `own-red` / `fix-lane` | 59.1 | none | — | yes |
| [#22866](https://github.com/craigoley/remudero/pull/22866) | `W1-T14316` | `59cf3a43fa1c` | F | `own-red` / `fix-lane` | 72.0 | none | — | yes |
| [#22870](https://github.com/craigoley/remudero/pull/22870) | `W1-T17059` | `845ea22250fd` | F | `own-red` / `fix-lane` | 122.4 | none | — | yes |
| [#22870](https://github.com/craigoley/remudero/pull/22870) | `W1-T17059` | `8b5cfc9adf48` | F | `review-failed` / `fix-lane` | 218.9 | none | — | yes |
| [#22880](https://github.com/craigoley/remudero/pull/22880) | `W1-T17031` | `dc52292faa46` | F | `own-red` / `fix-lane` | 129.5 | none | — | yes |
| [#22884](https://github.com/craigoley/remudero/pull/22884) | `W1-T17487` | `9bccbed614df` | F | `own-red` / `fix-lane` | 50.7 | none | — | no |
| [#22886](https://github.com/craigoley/remudero/pull/22886) | `W1-T14312` | `0917c008c330` | F | `own-red` / `fix-lane` | 70.9 | none | — | yes |
| [#22886](https://github.com/craigoley/remudero/pull/22886) | `W1-T14312` | `6d9f8728541d` | R | `own-red` / `fix-lane` | 163.5 | none | — | yes |
| [#22886](https://github.com/craigoley/remudero/pull/22886) | `W1-T14312` | `c1c77428f5b4` | F | `review-failed` / `fix-lane` | 452.2 | none | — | yes |
| [#22886](https://github.com/craigoley/remudero/pull/22886) | `W1-T14312` | `e4a7da4f55d9` | R | `review-failed` / `fix-lane` | 90.8 | none | — | yes |
| [#22888](https://github.com/craigoley/remudero/pull/22888) | `W1-T14811` | `698b543c4e26` | F | `own-red` / `fix-lane` | 46.4 | none | — | yes |
| [#22891](https://github.com/craigoley/remudero/pull/22891) | `W1-T14416` | `1012276e61d2` | F | `own-red` / `fix-lane` | 176.8 | none | — | yes |
| [#22891](https://github.com/craigoley/remudero/pull/22891) | `W1-T14416` | `54e1f7b2362f` | F | `review-failed` / `fix-lane` | 130.2 | none | — | yes |
| [#22894](https://github.com/craigoley/remudero/pull/22894) | `W1-T14420` | `167dee5e3058` | F | `own-red` / `fix-lane` | 174.1 | none | — | yes |
| [#22894](https://github.com/craigoley/remudero/pull/22894) | `W1-T14420` | `32944f2d6ab3` | R | `own-red` / `fix-lane` | 290.2 | none | — | yes |
| [#22894](https://github.com/craigoley/remudero/pull/22894) | `W1-T14420` | `3c48548de309` | R | `own-red` / `fix-lane` | 324.0 | none | — | yes |
| [#22894](https://github.com/craigoley/remudero/pull/22894) | `W1-T14420` | `b9b45c2fcc96` | F | `own-red` / `fix-lane` | 73.6 | none | — | yes |
| [#22901](https://github.com/craigoley/remudero/pull/22901) | `W1-T14796` | `dd62f32c8a9b` | R | `review-failed` / `fix-lane` | 602.2 | none | UTC day | yes |
| [#22910](https://github.com/craigoley/remudero/pull/22910) | `W1-T14813` | `d0996bd1b7c5` | F | `own-red` / `fix-lane` | 97.0 | none | — | yes |
| [#22912](https://github.com/craigoley/remudero/pull/22912) | `W1-T15095` | `11ded6703e78` | F | `review-failed` / `fix-lane` | 152.6 | none | — | yes |
| [#22912](https://github.com/craigoley/remudero/pull/22912) | `W1-T15095` | `f8e447b631ad` | F | `own-red` / `fix-lane` | 112.0 | none | — | yes |
| [#22913](https://github.com/craigoley/remudero/pull/22913) | `W1-T14812` | `87a856424480` | F | `review-failed` / `fix-lane` | 163.2 | none | — | yes |
| [#22913](https://github.com/craigoley/remudero/pull/22913) | `W1-T14812` | `ed34cf2877c1` | F | `own-red` / `fix-lane` | 182.3 | none | — | yes |
| [#22913](https://github.com/craigoley/remudero/pull/22913) | `W1-T14812` | `fae882bbb519` | F | `review-failed` / `fix-lane` | 194.5 | none | — | yes |
| [#22916](https://github.com/craigoley/remudero/pull/22916) | `W1-T15091` | `762cca3fa77f` | F | `own-red` / `fix-lane` | 206.0 | none | — | yes |
| [#22916](https://github.com/craigoley/remudero/pull/22916) | `W1-T15091` | `a45ab5430289` | F | `review-failed` / `fix-lane` | 94.6 | none | — | yes |
| [#22916](https://github.com/craigoley/remudero/pull/22916) | `W1-T15091` | `e8e1de7638b6` | F | `own-red` / `fix-lane` | 57.0 | none | — | yes |
| [#22924](https://github.com/craigoley/remudero/pull/22924) | `W1-T17489` | `9774c000cd21` | F | `own-red` / `fix-lane` | 112.1 | none | — | yes |
| [#22937](https://github.com/craigoley/remudero/pull/22937) | `W1-T15142` | `6f8e929be426` | F | `review-failed` / `fix-lane` | 216.8 | none | — | yes |
| [#22937](https://github.com/craigoley/remudero/pull/22937) | `W1-T15142` | `e2fcefb1312d` | F | `review-failed` / `fix-lane` | 51.9 | none | — | yes |
| [#22941](https://github.com/craigoley/remudero/pull/22941) | `W1-T14796` | `d4b2381eb309` | F | `own-red` / `fix-lane` | 68.9 | none | UTC day | yes |
| [#22941](https://github.com/craigoley/remudero/pull/22941) | `W1-T14796` | `f1d076250e2d` | R | `escalated` / `NONE` | 81.3 | none | UTC day | yes |
| [#22944](https://github.com/craigoley/remudero/pull/22944) | `W1-T17496` | `0814597d8c40` | F | `own-red` / `fix-lane` | 107.9 | none | — | yes |
| [#22944](https://github.com/craigoley/remudero/pull/22944) | `W1-T17496` | `6ee4a351c73a` | F | `own-red` / `fix-lane` | 51.8 | none | — | yes |
| [#22944](https://github.com/craigoley/remudero/pull/22944) | `W1-T17496` | `b37efa6a84f3` | F | `own-red` / `fix-lane` | 129.4 | none | — | yes |
| [#22947](https://github.com/craigoley/remudero/pull/22947) | `W1-T17162` | `2e3ede7be1a7` | F | `own-red` / `fix-lane` | 112.3 | none | — | yes |
| [#22947](https://github.com/craigoley/remudero/pull/22947) | `W1-T17162` | `60fe6bebee02` | F | `own-red` / `fix-lane` | 81.1 | none | — | yes |
| [#22949](https://github.com/craigoley/remudero/pull/22949) | `W1-T17160` | `e8cc24d4fed0` | F | `own-red` / `fix-lane` | 113.4 | none | — | yes |
| [#22954](https://github.com/craigoley/remudero/pull/22954) | `W1-T17161` | `e0b78e444b49` | F | `review-failed` / `fix-lane` | 181.0 | none | — | yes |
| [#22961](https://github.com/craigoley/remudero/pull/22961) | `W1-T17208` | `a18df17be465` | F | `own-red` / `fix-lane` | 194.2 | none | — | yes |
| [#22961](https://github.com/craigoley/remudero/pull/22961) | `W1-T17208` | `c826572ab52d` | F | `own-red` / `fix-lane` | 246.1 | none | — | yes |
| [#22963](https://github.com/craigoley/remudero/pull/22963) | `W1-T14119` | `049da3bf02ed` | F | `own-red` / `fix-lane` | 86.9 | none | — | yes |
| [#22963](https://github.com/craigoley/remudero/pull/22963) | `W1-T14119` | `d2dec8519408` | F | `own-red` / `fix-lane` | 137.2 | none | — | yes |
| [#22969](https://github.com/craigoley/remudero/pull/22969) | `W1-T14034` | `8210db2facf7` | F | `own-red` / `fix-lane` | 153.1 | none | — | yes |
| [#22969](https://github.com/craigoley/remudero/pull/22969) | `W1-T14034` | `92642bcc2022` | F | `own-red` / `fix-lane` | 99.3 | none | — | yes |
| [#22973](https://github.com/craigoley/remudero/pull/22973) | `W1-T17575` | `e69bfbe53b9d` | F | `own-red` / `fix-lane` | 114.2 | none | — | no |
| [#22977](https://github.com/craigoley/remudero/pull/22977) | `W1-T15237` | `9bfb60d565aa` | F | `own-red` / `fix-lane` | 78.7 | none | — | yes |
| [#22977](https://github.com/craigoley/remudero/pull/22977) | `W1-T15237` | `b68a0688ee33` | F | `own-red` / `fix-lane` | 72.4 | none | — | yes |
| [#22985](https://github.com/craigoley/remudero/pull/22985) | `W1-T17582` | `312ceec91ecf` | F | `review-failed` / `fix-lane` | 65.8 | none | — | no |
| [#22994](https://github.com/craigoley/remudero/pull/22994) | `W1-T14139` | `cbd0aa00050d` | F | `own-red` / `fix-lane` | 231.3 | none | — | yes |
| [#23013](https://github.com/craigoley/remudero/pull/23013) | `W1-T17335` | `7446758dc156` | F | `own-red` / `fix-lane` | 89.0 | none | — | yes |
| [#23014](https://github.com/craigoley/remudero/pull/23014) | `W1-T13976` | `346247521ce3` | F | `own-red` / `fix-lane` | 83.3 | none | — | yes |
| [#23014](https://github.com/craigoley/remudero/pull/23014) | `W1-T13976` | `9d137475e4db` | F | `own-red` / `fix-lane` | 172.5 | none | — | yes |
| [#23015](https://github.com/craigoley/remudero/pull/23015) | `W1-T14151` | `bbe41f1fe426` | F | `own-red` / `fix-lane` | 70.7 | none | — | yes |
| [#23016](https://github.com/craigoley/remudero/pull/23016) | `W1-T13977` | `64b4c48dfd8f` | F | `review-failed` / `fix-lane` | 232.8 | none | — | yes |
| [#23018](https://github.com/craigoley/remudero/pull/23018) | `W1-T13982` | `1b0f7e9b4775` | F | `review-failed` / `fix-lane` | 48.0 | none | — | yes |
| [#23018](https://github.com/craigoley/remudero/pull/23018) | `W1-T13982` | `79ce37d3b78d` | F | `own-red` / `fix-lane` | 117.8 | none | — | yes |
| [#23026](https://github.com/craigoley/remudero/pull/23026) | `W1-T13416` | `15c62e00186a` | F | `own-red` / `fix-lane` | 58.2 | none | — | yes |
| [#23026](https://github.com/craigoley/remudero/pull/23026) | `W1-T13416` | `873aac98ce39` | F | `own-red` / `fix-lane` | 111.3 | none | — | yes |
| [#23026](https://github.com/craigoley/remudero/pull/23026) | `W1-T13416` | `bc17273cdd3a` | F | `own-red` / `fix-lane` | 53.3 | none | — | yes |
| [#23031](https://github.com/craigoley/remudero/pull/23031) | `W1-T16140` | `62c8cca2d7a3` | F | `own-red` / `fix-lane` | 397.8 | none | — | yes |
| [#23065](https://github.com/craigoley/remudero/pull/23065) | `W1-T16182` | `5676baa41995` | F | `own-red` / `fix-lane` | 126.2 | none | — | yes |
| [#23086](https://github.com/craigoley/remudero/pull/23086) | `W1-T17656` | `a2ccb92c298e` | F | `own-red` / `fix-lane` | 62.2 | none | — | yes |
| [#23087](https://github.com/craigoley/remudero/pull/23087) | `W1-T17681` | `3e66b646cdbc` | F | `own-red` / `fix-lane` | 78.1 | none | — | no |
| [#23098](https://github.com/craigoley/remudero/pull/23098) | `W1-T16705` | `6cb71cb38087` | F | `own-red` / `fix-lane` | 86.2 | none | — | no |
| [#23099](https://github.com/craigoley/remudero/pull/23099) | `W1-T14507` | `951558b57f0e` | F | `own-red` / `fix-lane` | 71.9 | none | — | no |
| [#23106](https://github.com/craigoley/remudero/pull/23106) | `W1-T14414` | `2763eabddd3f` | F | `own-red` / `fix-lane` | 152.3 | none | — | yes |
| [#23125](https://github.com/craigoley/remudero/pull/23125) | `W1-T17740` | `2245214bb6de` | F | `review-failed` / `fix-lane` | 88.6 | none | — | no |
| [#23143](https://github.com/craigoley/remudero/pull/23143) | `W1-T17738` | `596f1ad51b75` | F | `own-red` / `fix-lane` | 62.3 | none | — | no |
| [#23143](https://github.com/craigoley/remudero/pull/23143) | `W1-T17738` | `e9668af2f5c7` | F | `own-red` / `fix-lane` | 66.2 | none | — | no |
| [#23163](https://github.com/craigoley/remudero/pull/23163) | `W1-T17788` | `b35f58e6238a` | F | `own-red` / `fix-lane` | 45.3 | none | — | no |
| [#23180](https://github.com/craigoley/remudero/pull/23180) | `W1-T17819` | `a72eac1265b9` | F | `review-failed` / `fix-lane` | 82.6 | none | — | no |
| [#23200](https://github.com/craigoley/remudero/pull/23200) | `W1-T11114` | `4d7f0d6af1b0` | F | `own-red` / `fix-lane` | 68.8 | none | — | yes |
| [#23204](https://github.com/craigoley/remudero/pull/23204) | `W1-T17853` | `fb52bc993191` | F | `own-red` / `fix-lane` | 63.7 | none | — | no |
| [#23213](https://github.com/craigoley/remudero/pull/23213) | `W1-T10779` | `7e450c8dca10` | F | `own-red` / `fix-lane` | 67.8 | none | — | yes |
| [#23214](https://github.com/craigoley/remudero/pull/23214) | `W1-T17699` | `69c688481654` | R | `own-red` / `fix-lane` | 83.4 | none | — | yes |
| [#23215](https://github.com/craigoley/remudero/pull/23215) | `W1-T17881` | `9a844775c706` | F | `own-red` / `fix-lane` | 63.6 | none | — | yes |
| [#23216](https://github.com/craigoley/remudero/pull/23216) | `W1-T16877` | `7e12fd69d03c` | F | `own-red` / `fix-lane` | 74.3 | none | — | yes |
| [#23231](https://github.com/craigoley/remudero/pull/23231) | `W1-T10786` | `b13e99710e76` | F | `own-red` / `fix-lane` | 85.9 | none | — | yes |
| [#23297](https://github.com/craigoley/remudero/pull/23297) | `W1-T17482` | `c76dd19d5024` | F | `own-red` / `fix-lane` | 129.7 | none | — | yes |
| [#23341](https://github.com/craigoley/remudero/pull/23341) | `W1-T17714` | `4a5eafa01a29` | F | `review-failed` / `fix-lane` | 106.3 | none | — | no |
| [#23366](https://github.com/craigoley/remudero/pull/23366) | `W1-T18131` | `69dd09678c95` | F | `own-red` / `fix-lane` | 50.8 | none | — | no |
| [#23376](https://github.com/craigoley/remudero/pull/23376) | unattributed | `65f4d76eff62` | F | `own-red` / `fix-lane` | 51.1 | none | — | no |
| [#23376](https://github.com/craigoley/remudero/pull/23376) | unattributed | `b86823696051` | F | `own-red` / `fix-lane` | 78.6 | none | — | no |
| [#23376](https://github.com/craigoley/remudero/pull/23376) | unattributed | `ba6079cffdb1` | F | `own-red` / `fix-lane` | 51.6 | none | — | no |
| [#23511](https://github.com/craigoley/remudero/pull/23511) | `PR-23511` | `1148b8daac67` | F | `own-red` / `fix-lane` | 78.8 | none | — | no |
| [#23528](https://github.com/craigoley/remudero/pull/23528) | `W1-T9117` | `2e58b7959c52` | F | `own-red` / `fix-lane` | 89.3 | none | — | yes |
| [#23622](https://github.com/craigoley/remudero/pull/23622) | unattributed | `445a2da718c1` | F | `own-red` / `fix-lane` | 63.5 | none | — | no |
| [#23627](https://github.com/craigoley/remudero/pull/23627) | `W1-T18553` | `e7fb7448f8f4` | F | `own-red` / `fix-lane` | 52.8 | none | — | no |
| [#23693](https://github.com/craigoley/remudero/pull/23693) | `W1-T18492` | `950eae214e03` | F | `own-red` / `fix-lane` | 65.4 | none | — | yes |
| [#23847](https://github.com/craigoley/remudero/pull/23847) | `W1-T17609` | `b78bb9c3f3c3` | F | `own-red` / `fix-lane` | 46.3 | none | — | yes |
| [#23878](https://github.com/craigoley/remudero/pull/23878) | `W1-T18777` | `10875a507506` | F | `own-red` / `fix-lane` | 45.4 | none | — | yes |
| [#23942](https://github.com/craigoley/remudero/pull/23942) | `W1-T15605` | `87769da43d8a` | F | `review-failed` / `fix-lane` | 46.1 | none | — | yes |
| [#23950](https://github.com/craigoley/remudero/pull/23950) | `W1-T18720` | `3c3fba36c529` | F | `own-red` / `fix-lane` | 46.4 | none | — | yes |
| [#23959](https://github.com/craigoley/remudero/pull/23959) | `W1-T15688` | `dfcf77d86061` | F | `own-red` / `fix-lane` | 53.3 | none | — | yes |
| [#23978](https://github.com/craigoley/remudero/pull/23978) | `W1-T18729` | `8037fd4e56f4` | F | `own-red` / `fix-lane` | 61.3 | none | — | yes |
| [#24018](https://github.com/craigoley/remudero/pull/24018) | `W1-T15732` | `4b588e9680bd` | F | `own-red` / `fix-lane` | 87.7 | none | — | yes |
| [#24021](https://github.com/craigoley/remudero/pull/24021) | `W1-T15846` | `74d972d53ba0` | F | `review-failed` / `fix-lane` | 61.3 | none | — | yes |
| [#24026](https://github.com/craigoley/remudero/pull/24026) | `W1-T18941` | `6a22f90b156a` | F | `review-failed` / `fix-lane` | 59.4 | none | — | no |
| [#24037](https://github.com/craigoley/remudero/pull/24037) | `W1-T18896` | `7dab7bde4591` | F | `own-red` / `fix-lane` | 66.1 | none | — | yes |
| [#24039](https://github.com/craigoley/remudero/pull/24039) | `W1-T18731` | `17efe9e3f4c5` | F | `review-failed` / `fix-lane` | 94.3 | none | — | yes |
| [#24041](https://github.com/craigoley/remudero/pull/24041) | `W1-T18954` | `1f55e38a5c33` | F | `review-failed` / `fix-lane` | 47.2 | none | — | no |
| [#24042](https://github.com/craigoley/remudero/pull/24042) | `W1-T15806` | `483d687de84c` | F | `review-failed` / `fix-lane` | 75.5 | none | — | yes |
| [#24058](https://github.com/craigoley/remudero/pull/24058) | `W1-T18732` | `e25dad9a8d76` | F | `own-red` / `fix-lane` | 87.4 | none | — | yes |
| [#24063](https://github.com/craigoley/remudero/pull/24063) | `W1-T18725` | `2c185ee0a61e` | F | `own-red` / `fix-lane` | 59.3 | none | — | yes |
| [#24085](https://github.com/craigoley/remudero/pull/24085) | `W1-T15457` | `92d2cdd1c92b` | F | `own-red` / `fix-lane` | 54.4 | none | — | yes |
| [#24085](https://github.com/craigoley/remudero/pull/24085) | `W1-T15457` | `c4dd975e20fd` | F | `review-failed` / `fix-lane` | 56.4 | none | — | yes |
| [#24087](https://github.com/craigoley/remudero/pull/24087) | `W1-T15449` | `7aff7cfd2938` | F | `review-failed` / `fix-lane` | 59.7 | none | — | yes |
| [#24088](https://github.com/craigoley/remudero/pull/24088) | `W1-T18961` | `e52c710a047b` | F | `own-red` / `fix-lane` | 52.1 | none | — | yes |
| [#24104](https://github.com/craigoley/remudero/pull/24104) | `W1-T15596` | `078006d2308e` | F | `own-red` / `fix-lane` | 58.7 | none | — | yes |
| [#24111](https://github.com/craigoley/remudero/pull/24111) | `W1-T18880` | `4fb534943fdb` | F | `own-red` / `fix-lane` | 102.0 | none | — | yes |
| [#24111](https://github.com/craigoley/remudero/pull/24111) | `W1-T18880` | `86f41870f87a` | F | `own-red` / `fix-lane` | 58.2 | none | — | yes |
| [#24112](https://github.com/craigoley/remudero/pull/24112) | `W1-T18297` | `e2d5be545078` | F | `own-red` / `fix-lane` | 50.5 | none | — | yes |
| [#24119](https://github.com/craigoley/remudero/pull/24119) | `W1-T18950` | `ba73a9c19cd3` | F | `own-red` / `fix-lane` | 73.7 | none | — | yes |
| [#24120](https://github.com/craigoley/remudero/pull/24120) | `W1-T15936` | `08e031979cd4` | F | `own-red` / `fix-lane` | 170.7 | none | — | yes |
| [#24120](https://github.com/craigoley/remudero/pull/24120) | `W1-T15936` | `13cf71425629` | F | `own-red` / `fix-lane` | 76.3 | none | — | yes |
| [#24131](https://github.com/craigoley/remudero/pull/24131) | `W1-T16594` | `24caef3e8f4f` | F | `own-red` / `fix-lane` | 52.9 | none | — | yes |
| [#24138](https://github.com/craigoley/remudero/pull/24138) | `W1-T17715` | `0ff2b9f965d1` | F | `own-red` / `fix-lane` | 67.9 | none | — | yes |
| [#24138](https://github.com/craigoley/remudero/pull/24138) | `W1-T17715` | `19c817a9b6f2` | F | `own-red` / `fix-lane` | 104.5 | none | — | yes |
| [#24139](https://github.com/craigoley/remudero/pull/24139) | `W1-T15436` | `69a85b17cb99` | F | `own-red` / `fix-lane` | 169.6 | none | — | yes |
| [#24140](https://github.com/craigoley/remudero/pull/24140) | `W1-T15570` | `c6fa78904797` | F | `review-failed` / `fix-lane` | 123.8 | none | — | yes |
| [#24152](https://github.com/craigoley/remudero/pull/24152) | `W1-T18307` | `996bac810a82` | F | `own-red` / `fix-lane` | 54.8 | none | — | yes |
| [#24152](https://github.com/craigoley/remudero/pull/24152) | `W1-T18307` | `c08738b9e008` | F | `own-red` / `fix-lane` | 116.1 | none | — | yes |
| [#24155](https://github.com/craigoley/remudero/pull/24155) | `W1-T17336` | `09d499f1e4e7` | F | `own-red` / `fix-lane` | 171.5 | none | — | yes |
| [#24161](https://github.com/craigoley/remudero/pull/24161) | `W1-T15611` | `0ecf0bcd250b` | F | `own-red` / `fix-lane` | 168.2 | none | — | yes |
| [#24164](https://github.com/craigoley/remudero/pull/24164) | unattributed | `c7fbc08de838` | F | `own-red` / `fix-lane` | 149.5 | none | — | no |
| [#24165](https://github.com/craigoley/remudero/pull/24165) | `W1-T15540` | `1a01ea5ec09c` | F | `own-red` / `fix-lane` | 156.3 | none | — | yes |
| [#24166](https://github.com/craigoley/remudero/pull/24166) | `W1-T15569` | `d4a46bef8906` | F | `own-red` / `fix-lane` | 156.6 | none | — | yes |
| [#24172](https://github.com/craigoley/remudero/pull/24172) | `W1-T15889` | `0363940662ab` | F | `own-red` / `fix-lane` | 92.6 | none | — | yes |
| [#24177](https://github.com/craigoley/remudero/pull/24177) | `unfiled` | `c9a7800a2d3d` | F | `review-failed` / `fix-lane` | 64.4 | none | — | no |
| [#24180](https://github.com/craigoley/remudero/pull/24180) | `W1-T15758` | `07c35574263e` | F | `own-red` / `fix-lane` | 73.9 | none | — | yes |
| [#24188](https://github.com/craigoley/remudero/pull/24188) | `W1-T15961` | `003bd0b7df01` | F | `own-red` / `fix-lane` | 49.0 | none | — | yes |
| [#24188](https://github.com/craigoley/remudero/pull/24188) | `W1-T15961` | `2359b0100ca5` | R | `own-red` / `fix-lane` | 71.8 | none | — | yes |
| [#24188](https://github.com/craigoley/remudero/pull/24188) | `W1-T15961` | `24d191e44484` | F | `own-red` / `fix-lane` | 46.6 | none | — | yes |
| [#24196](https://github.com/craigoley/remudero/pull/24196) | `W1-T15959` | `9780a6413da7` | R | `own-red` / `fix-lane` | 73.5 | none | — | yes |
| [#24198](https://github.com/craigoley/remudero/pull/24198) | `W1-T15976` | `9917e382a986` | R | `review-failed` / `fix-lane` | 59.8 | none | — | yes |
| [#24204](https://github.com/craigoley/remudero/pull/24204) | `W1-T19059` | `50f16abe3ad6` | F | `review-failed` / `fix-lane` | 52.8 | none | — | no |
| [#24213](https://github.com/craigoley/remudero/pull/24213) | `W1-T15572` | `29140ae24c16` | F | `own-red` / `fix-lane` | 97.4 | none | — | yes |
| [#24218](https://github.com/craigoley/remudero/pull/24218) | `W1-T19065` | `6cf3b31b17b5` | F | `own-red` / `fix-lane` | 100.3 | none | — | no |
| [#24228](https://github.com/craigoley/remudero/pull/24228) | `W1-T16013` | `13a44a489ed5` | F | `own-red` / `fix-lane` | 65.2 | none | — | yes |
| [#24233](https://github.com/craigoley/remudero/pull/24233) | `unfiled` | `5a63e5ecd6c8` | F | `review-failed` / `fix-lane` | 78.3 | none | — | no |
| [#24268](https://github.com/craigoley/remudero/pull/24268) | `W1-T18752` | `fda1342cc93f` | F | `own-red` / `fix-lane` | 47.7 | none | — | no |
| [#24272](https://github.com/craigoley/remudero/pull/24272) | `W1-T15548` | `94d098333c06` | R | `own-red` / `fix-lane` | 55.6 | none | — | yes |
| [#24272](https://github.com/craigoley/remudero/pull/24272) | `W1-T15548` | `b00886292f72` | F | `own-red` / `fix-lane` | 66.8 | none | — | yes |
| [#24273](https://github.com/craigoley/remudero/pull/24273) | `W1-T19097` | `5e9c7e640deb` | F | `own-red` / `fix-lane` | 46.0 | none | — | no |
| [#24275](https://github.com/craigoley/remudero/pull/24275) | `W1-T14006` | `db9a144bc23e` | F | `own-red` / `fix-lane` | 84.6 | none | — | yes |
| [#24276](https://github.com/craigoley/remudero/pull/24276) | `unfiled` | `65e1896d4b4c` | F | `own-red` / `fix-lane` | 97.5 | none | — | no |
| [#24281](https://github.com/craigoley/remudero/pull/24281) | `W1-T15550` | `b59d2aed9e8c` | F | `own-red` / `fix-lane` | 52.0 | none | — | yes |
| [#24282](https://github.com/craigoley/remudero/pull/24282) | `unfiled` | `44899936ac3a` | F | `own-red` / `fix-lane` | 67.6 | none | — | no |
| [#24285](https://github.com/craigoley/remudero/pull/24285) | `unfiled` | `77a7d0318d43` | F | `own-red` / `fix-lane` | 46.5 | none | — | no |
| [#24291](https://github.com/craigoley/remudero/pull/24291) | `W1-T16506` | `69d0a57a3c28` | F | `own-red` / `fix-lane` | 68.3 | none | — | yes |
| [#24291](https://github.com/craigoley/remudero/pull/24291) | `W1-T16506` | `c4fd5a547380` | F | `own-red` / `fix-lane` | 82.1 | none | — | yes |
| [#24302](https://github.com/craigoley/remudero/pull/24302) | unattributed | `a23450865749` | F | `own-red` / `fix-lane` | 45.4 | none | — | no |
| [#24312](https://github.com/craigoley/remudero/pull/24312) | `W1-T16580` | `2757d88a99e5` | F | `own-red` / `fix-lane` | 74.2 | none | — | yes |
| [#24321](https://github.com/craigoley/remudero/pull/24321) | `W1-T19088` | `4aada83ec814` | F | `own-red` / `fix-lane` | 60.2 | none | — | yes |
| [#24323](https://github.com/craigoley/remudero/pull/24323) | `W1-T19098` | `998288c1b38c` | F | `review-failed` / `fix-lane` | 106.7 | none | — | yes |
| [#24329](https://github.com/craigoley/remudero/pull/24329) | `W1-T16637` | `5c6e8e6f3422` | R | `own-red` / `fix-lane` | 114.8 | none | — | yes |
| [#24329](https://github.com/craigoley/remudero/pull/24329) | `W1-T16637` | `74612a8aa4a2` | F | `own-red` / `fix-lane` | 61.2 | none | — | yes |
| [#24342](https://github.com/craigoley/remudero/pull/24342) | `W1-T19108` | `4acb52f191df` | F | `own-red` / `fix-lane` | 69.9 | none | — | yes |
| [#24342](https://github.com/craigoley/remudero/pull/24342) | `W1-T19108` | `f5ef9a07c67a` | F | `own-red` / `fix-lane` | 69.9 | none | — | yes |
| [#24364](https://github.com/craigoley/remudero/pull/24364) | `W1-T15748` | `ad7dfea599c7` | F | `own-red` / `fix-lane` | 108.8 | none | — | yes |
| [#24372](https://github.com/craigoley/remudero/pull/24372) | `W1-T19139` | `1564a806ebf6` | F | `review-failed` / `fix-lane` | 64.0 | none | — | no |
| [#24378](https://github.com/craigoley/remudero/pull/24378) | `W1-T19113` | `389208f34eb2` | F | `own-red` / `fix-lane` | 71.3 | none | — | yes |
| [#24380](https://github.com/craigoley/remudero/pull/24380) | `W1-T16481` | `033d64a47fb3` | F | `own-red` / `fix-lane` | 71.0 | none | — | yes |

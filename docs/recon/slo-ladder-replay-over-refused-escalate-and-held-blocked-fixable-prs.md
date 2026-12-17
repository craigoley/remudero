# SLO ladder replay over refused-escalate and held blocked-fixable PRs

Keep the `blocked-ambiguous` entry gate for both proposed dispositions.
The replay found one additional refresh in October, no substantiated additional rebuild or digest
in either measured window, and one December rebuild through the existing six-hour
route. Most held heads had `own-red` or `review-failed` blockers owned by the fix lane.

## Windows and corpus

| Window | Start (UTC, inclusive) | End (UTC, exclusive) | Ledger coverage |
| --- | --- | --- | --- |
| October control and counterfactual | 2026-10-22 19:29:02 | 2026-10-29 19:29:02 | 25,443 `sweep.disposed` rows. Newest projected ledger fact in the window was `2026-10-29T19:29:01.546Z`. |
| Seven days before this dispatch | 2026-12-10 08:50:31.443 | 2026-12-17 08:50:31.443 | 28,823 `sweep.disposed` rows. Newest projected ledger fact in the window was `2026-12-17T08:50:26.186Z`. |

Both windows were rescanned in a read-only transaction on the core ledger
projection. Its source checkpoints listed **447 gzip rotations**, **0 plain
rotations**, and **1 live file**. These counts describe projector inputs. The
checkout restricts direct access to the live ledger and rotations. The first
disposition facts after each cutoff were at `2026-10-29T19:34:06.690Z` and
`2026-12-17T08:50:54.961Z`, respectively. The latter establishes coverage past
the current dispatch cutoff. The scan used prior observations to seed episodes
and excluded later facts from every decision. [Ledger projector](../../src/lib/ledger-projector.ts)

The original October recon separately counted **714 gzip rotations**, **0 plain
rotations**, and **1 live file**, with newest row **2026-10-29T19:28:34Z**.
The saved replay used a December host snapshot covering **445 gzip rotations**,
**0 plain rotations**, and **1 live file**, with newest contemporaneous row
**2026-12-17T04:18:08.118Z**. The saved replay adds historical blocker
reconstruction, fix handoffs and GitHub metadata to the observations in the
projection. For newly recovered heads, this replay checks GitHub author and head
branch and reads the exact-head diff in Git. [October recon counts](https://github.com/craigoley/remudero/pull/15572) ·
[Saved replay](https://github.com/craigoley/remudero/blob/670804ea698865db45abc95e443da72ab869aad3/docs/recon/slo-ladder-replay-over-refused-escalate-and-held-blocked-fixable-prs.md)

## How the replay makes a decision

- October used the 45-minute cutoff from the October tree.
  The December cohort uses the same 45-minute threshold for inclusion. December rung selection
  uses the deadline recorded in `slo_deadline_ms`, including an unmeasured deadline. The
  deployed policy measures dwell by blocker class. [October selector](https://github.com/craigoley/remudero/blob/8f587c4fe86d2ca60776f7a1a25cc261f41463a2/src/lib/pr-blocker.ts#L185)
  [Deadline change](https://github.com/craigoley/remudero/pull/21343)
- Order `sweep.disposed` by timestamp within each exact PR and head. Overlapping
  passes can emit rows for different heads out of head order. A row for another
  head therefore leaves this head's episode alone, and elapsed time never
  transfers from one head to another. Within the head, measure from the first
  qualifying observation through the latest qualifying observation in that
  episode. `blocked-fixable` and `refused-escalate` share the hold clock.
  A same-head departure ends the episode. The extended calculation bridges a
  memory-admission wait during an observed hold and recognizes exact-head design
  or contract-amendment rewrites carrying an own-red or review-failed SLO clock.
  The October control uses the recon's original `blocker_age_ms > 45 min` filter.
- For the counterfactual, the recorded disposition identifies the cohort. The disposition and
  blocker **before** the hold decide admission. The two ladder predicates precede the terminal
  design and stand-down rewrites. December usually preserves the pre-hold blocker via its SLO
  clock. For October the replay uses same-head evidence, the original rule's reason, or the
  exact-head clarification's red-check or unmet-review evidence. The early redesign hold in
  December returns before the regular SLO gate. [Sweep order](../../src/lib/sweep.ts#L30909)
  [Terminal design hold](../../src/lib/sweep.ts#L31514)
  [Early redesign route](../../src/lib/sweep.ts#L30585)
- `decideSloRung` reads the owner, deadline, reason class and prior rung history. Refresh
  history is keyed to PR and main tip, digest history to PR and head, and rebuild history to
  task. The table shows the original two-rebuild lifetime and one-per-UTC-day backstops.
  Where the progress judge is wired, the action path passes rebuild history to that judge
  and a proposed rebuild still requires its decision and a fresh open PR at the same head.
  A historical refresh receipt also gives stronger evidence than a simulated selector choice
  where a past GitHub compare or live read is missing. [Selector](../../src/lib/pr-blocker.ts#L345)
  [Rung history](../../src/lib/strike-ladder.ts#L98)
  [Availability and live checks](../../src/lib/sweep.ts#L29208)
- October's selector allows `plan-proof-unrunnable` to climb with a named owner. The
  plan-only red route can record that blocker on a `refused-escalate` row after starting
  from `blocked-fixable`. For those cases the per-head result shows the rung for the
  recorded proof blocker if admitted. The effective action count retains the existing
  plan-filing exclusion in the ordinary SLO predicate. [October selector](https://github.com/craigoley/remudero/blob/8f587c4fe86d2ca60776f7a1a25cc261f41463a2/src/lib/pr-blocker.ts#L194)
  [October plan-only red route](https://github.com/craigoley/remudero/blob/8f587c4fe86d2ca60776f7a1a25cc261f41463a2/src/lib/sweep.ts#L19719)
  [October action predicates](https://github.com/craigoley/remudero/blob/8f587c4fe86d2ca60776f7a1a25cc261f41463a2/src/lib/sweep.ts#L19567)
- The disposition switch calls the regular ladder from the `blocked-ambiguous` arm.
  The counterfactual grants equivalent action routing to the added eligible dispositions.
  Changing the two predicates alone would leave that action branch in place.
  [Action branch](../../src/lib/sweep.ts#L34565)

## Positive control and widened gate

The replay applies the `blocked-ambiguous` entry test as a control. It recovers
the original October count of six overdue PRs and the two matching refresh
receipts in the projected ledger, with zero requeues. The two `sweep.slo_rung`
events come from the contemporaneous recon. The sweep logs that event separately
from the refresh receipt it appends to the ledger. [October recon](https://github.com/craigoley/remudero/pull/15572) ·
[October event and receipt writers](https://github.com/craigoley/remudero/blob/8f587c4fe86d2ca60776f7a1a25cc261f41463a2/src/lib/sweep.ts#L18665)

| Control measure | October recon | October replay | December replay |
| --- | ---: | ---: | ---: |
| Distinct blocked-ambiguous PRs past 45 min | 6 | 6 | 7 |
| Distinct blocked-ambiguous PR and head pairs past 45 min | — | 7 | 7 |
| `sweep.slo_rung` events in the contemporaneous recon | 2, both refresh | 2 matched by PR and rung | — |
| Completed ordinary ladder refreshes | 2 | 2 | 0 |
| Ordinary ladder digests | 0 | 0 | 0 |
| Ordinary ladder closes and requeues | 0 | 0 | 0 |
| All `sweep.strike_ladder.requeued` rows, including the six-hour route | 0 | 0 | 1 |

In October, [#14793](https://github.com/craigoley/remudero/pull/14793) and
[#15034](https://github.com/craigoley/remudero/pull/15034) received refreshes on October 28.
The recon gives `sweep.slo_rung` timestamps of 00:47:42.334Z and 07:58:04.699Z.
The projected `sweep.strike_ladder.refreshed` receipts for the same two PRs and
their refreshed heads are stamped 00:29:09.929Z and 07:35:03.733Z.
The selector also had a refresh available on #14793's later head `ecdc8ea1568a` and on
[#14817](https://github.com/craigoley/remudero/pull/14817) at `32fa7b1cdd44`. The available
matching rows for those opportunities were light or review-only passes and there are no
completed refresh receipts at those heads in the window. December's analogous selector-only
refresh was [#22058](https://github.com/craigoley/remudero/pull/22058), at
`07eeeb3d28ec`, on a review-only interphase pass. No control PR was digested.
The October comparison also reproduces the original broader counts of 24 refused-escalate
and 132 blocked-fixable PRs with any recorded blocker age above 45 minutes.

| Added cohort, one result per PR and head | October | December |
| --- | ---: | ---: |
| Distinct PRs in the per-head tables | 173 | 66 |
| Pairs qualifying on blocked-fixable or refused-escalate observations | 318 | 83 |
| Additional pairs when identifiable waits count toward the hold | 16 | 9 |
| Total pairs in the per-head tables | 334 | 92 |
| Added selector refresh if admitted | 5 | 0 |
| Added selector rebuild if admitted | 0 | 0 |
| Added selector digest with reconstructed refresh availability | 0 | 0 |
| Digest fallback if refresh is unavailable, among the four filings | 4 | 0 |
| Effective added refresh / rebuild / digest with filing guard | 1 / 0 / 0 | 0 / 0 / 0 |
| No ordinary SLO rung selected | 329 | 92 |
| Requeueable | 211 | 58 |

| Effective ordinary ladder action | October control | October widened | December control | December widened |
| --- | ---: | ---: | ---: | ---: |
| Refresh | 2 | 3 | 0 | 0 |
| Close and requeue | 0 | 0 | 0 | 0 |
| Digest | 0 | 0 | 0 | 0 |

The projection evaluates recorded heads. A hypothetical refresh could create a
different head and change later decisions. Totals count actions supported by the
recorded inputs and the reconstructed refresh availability.

The effective widened October gate would refresh #13673 at `f9bda5a0a424`, alongside
the two control refreshes on #14793 and #15034. It would add no digest or close
and requeue. On October 23 at 00:20:47Z and 00:24:49Z, `sweep.disposed` recorded
`blocked-fixable` and `plan-proof-unrunnable` at #13673's head. Later polls carried
the same blocker through the design hold. At the first overdue poll, 01:09:42Z
after 48.9 minutes at one head, the October selector takes `refresh` with no prior
rung or cap hit. The reconstructed main tip `174cd8aa3d80` was ahead of merge base
`f0a5ad1dd95d`, and the head changed two test files. The fleet App's branch was requeueable.
The App closed the PR at 02:51:03Z, about 2h 30m after the first observed hold.
The last disposed row was logged at 02:52:43Z, giving the table's 151.9-minute age.
Whether refreshing would have resolved the proof failure remains unknown.
The GitHub PR record confirms the fleet App author and the task-matched
`run-main-repair-42b5ed52bcd1-1792713742738` branch. The historical Git diff at
that head confirms the two changed files are both tests. [PR #13673](https://github.com/craigoley/remudero/pull/13673)

The other four October selector results are [#13958](https://github.com/craigoley/remudero/pull/13958)
at `006d133b903a`, [#14215](https://github.com/craigoley/remudero/pull/14215)
at `73efa43ce093`, [#14691](https://github.com/craigoley/remudero/pull/14691)
at `3803eb7c4c21`, and [#14874](https://github.com/craigoley/remudero/pull/14874)
at `6351cea38c45`. For each head, the merge base predates the first-parent main tip
at its last `plan-proof-unrunnable` observation. The historical Git comparison
uses the last first-parent commit on `origin/main` before the row timestamp.
The October selector returns `refresh`
with that comparison and no prior refresh at the tip. With refresh unavailable,
it returns `digest` for the same four heads. There was no prior digest at those
heads, and rebuild was unavailable because each diff was a plan filing. The filing
guard excludes all four heads from the effective action count.

Grouping by exact head recovered nine October and two December ordinary
blocked-fixable heads that were missing inside the earlier replay windows.
Examples include #14986 at `a2950f602e59` (101.7 min), #14957 at
`31b5f511448c` (79.5 min), #14897 at `178f3abec973` (72.9 min), #22161 at
`460dfe92d013` (59.1 min), and #22278 at `ab2a543af651` (49.9 min). Their
blockers belong to the fix lane and select no rung. Counting identifiable
waits adds the rows marked †, also with no additional rung.

Advancing the December cutoff adds #22641 and #22646 and drops the earlier
observation of #21959 at `e76d7379e78c` from the seven-day cohort. #22641
entered an early design hold after a same-head review failure. #22646
remained fix-lane owned on its own red checks. The December tail adds no
overdue blocked-ambiguous head or ladder receipt.

The historical blocked-fixable rows for #13895, #14202, and two heads of #15071
recorded `escalated` after a dispatch hold. Their rule reasons identify review failure
or own red before the hold, both fix-lane owned. Running the selector over those
pre-hold blockers gives `none`. In December, #22579's `plan-proof-unrunnable`
head held for 58.9 minutes against its measured 77.6-minute deadline.

The named owners explain why additional heads do not translate into ladder
actions. In both versions, `decideSloRung` leaves `own-red` and `review-failed`
with the fix lane and `base-red` with main health, even beyond 45 minutes.
The same action totals hold when including the † rows.

## Close outcomes and the December mechanisms

The widened ordinary gate would close no PR in either window. On #15065,
the same-head ledger rows record `blocked-fixable` and `review-failed`
at 08:12 UTC on October 28, before the terminal design hold at 08:22.
Subsequent `blocked-fixable` polls and the final handoff-unavailable `wait`
still carry `review-failed`. The historical sweep calculates SLO eligibility
before checking the terminal design handoff. This blocker stays with the fix
lane. GitHub confirms the operator later closed the PR without a merge.
[Historical handoff check](https://github.com/craigoley/remudero/blob/8f587c4fe86d2ca60776f7a1a25cc261f41463a2/src/lib/sweep.ts#L19943)

| PR and head | Actual outcome | Time from terminal design hold to closure |
| --- | --- | ---: |
| [#15065](https://github.com/craigoley/remudero/pull/15065) `7c6f773a757d` | Closed by the operator at 2026-11-02 13:28:04Z. October has a terminal design hold followed by a missing handoff context. | 5d 5h 06m |

The existing six-hour route closed and requeued
[#21961](https://github.com/craigoley/remudero/pull/21961) at `59fa884ffa50` on
December 10. The requeue receipt and rebuild judge were stamped 10:21:15.091Z.
GitHub recorded closure by the fleet App at 10:23:43Z, about 5h 55m after the first
continuous hold observation. The escalation's own clock was already over six hours.
The recorded pre-hold blocker was `own-red`, and widening would leave it with the
fix lane. Its UTC-day history flag appeared only in a disposed row written after the
actual closure. No new candidate was refused by either cap.
[Six-hour route](https://github.com/craigoley/remudero/pull/15620)

The December window contains seven `redesign.judged` receipts, all `refused`. Four name exact heads
across [#22135](https://github.com/craigoley/remudero/pull/22135),
[#22283](https://github.com/craigoley/remudero/pull/22283), and
[#22476](https://github.com/craigoley/remudero/pull/22476). Those four heads have matching
delivered escalation markers and no redesign-triggered rebuild receipt. All three PRs
subsequently merged. The redesign path can open an escalation even when its proposed task
amendment cannot land. In this sample, it did so on those heads and the PRs resolved before
that escalation needed a rebuild. [Redesign gardener](https://github.com/craigoley/remudero/pull/15621)

## Per-head replay

The sweep reads the author from the pull request's GitHub `user.login`. The PR
links identify the source for that value and the branch. Requeueable requires the
fleet App author, an acceptable branch for the task, and a non-filing diff. The
saved replay checked plan scope from local Git blobs at each head against the
historical merge base. [Author input](../../src/lib/sweep.ts#L4975)
[Requeueability check](../../src/lib/sweep.ts#L29181)
The table uses 12-character head IDs. Age is the longest observed hold at the head,
rounded to 0.1 min. A † means the head is eligible only when counting an identifiable
wait in its hold. Its age includes that wait. The other ages use the ordinary
disposition observations. The disposition column lists the qualifying dispositions
and identifies the pre-hold disposition where it differs. Blocker and owner
describe the inputs to the selector. When the ordinary gate was bypassed or the
pre-hold input is unresolved, the table uses the best available same-head evidence.
`D*` marks the UTC-day history observed after an actual close, and `—` means neither cap
was seen.
`refresh (digest fallback)` gives the October selector result for a held proof
blocker if admitted and the fallback when refresh is unavailable. These four
plan filings are excluded from the effective action count.

### October

| PR | Task | Head | Disposition | Blocker / owner | Age (min) | Added rung | Cap | Requeueable |
| --- | --- | --- | --- | --- | ---: | --- | --- | --- |
| [#13629](https://github.com/craigoley/remudero/pull/13629) | unattributed | `10524cdd7815` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 9.9 | none | — | no |
| [#13631](https://github.com/craigoley/remudero/pull/13631) | `W1-T10333` | `c05db4f67260` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 49.4 | none | — | yes |
| [#13649](https://github.com/craigoley/remudero/pull/13649) | `W1-T10283` | `3547e731f2b5` | `blocked-fixable` | `own-red` / `fix-lane` | 123.4 | none | — | no |
| [#13649](https://github.com/craigoley/remudero/pull/13649) | `W1-T10283` | `bf3486852d3d` | `blocked-fixable` | `own-red` / `fix-lane` | 114.9 | none | — | no |
| [#13651](https://github.com/craigoley/remudero/pull/13651) | `W1-T3829` | `cf5b1a0e4899` | `blocked-fixable` | `own-red` / `fix-lane` | 142.1 | none | — | yes |
| [#13651](https://github.com/craigoley/remudero/pull/13651) | `W1-T3829` | `eec3dc3cbab9` | `blocked-fixable` | `own-red` / `fix-lane` | 62.1 | none | — | yes |
| [#13652](https://github.com/craigoley/remudero/pull/13652) | unattributed | `4a69831d1cd6` | `blocked-fixable` | `own-red` / `fix-lane` | 173.2 | none | — | no |
| [#13657](https://github.com/craigoley/remudero/pull/13657) | `W1-T10141` | `99475de89591` | `blocked-fixable` | `own-red` / `fix-lane` | 48.4 | none | — | yes |
| [#13663](https://github.com/craigoley/remudero/pull/13663) | unattributed | `6ffad93e876d` | `blocked-fixable` | `own-red` / `fix-lane` | 172.5 | none | — | no |
| [#13668](https://github.com/craigoley/remudero/pull/13668) | unattributed | `946a72a7be23` | `blocked-fixable` | `own-red` / `fix-lane` | 201.8 | none | — | no |
| [#13669](https://github.com/craigoley/remudero/pull/13669) | unattributed | `148c41722b27` | `blocked-fixable` | `own-red` / `fix-lane` | 189.4 | none | — | no |
| [#13673](https://github.com/craigoley/remudero/pull/13673) | `main-repair-42b5ed52bcd1` | `f9bda5a0a424` | `refused-escalate` → `blocked-fixable` | `plan-proof-unrunnable` / `plan-repair` | 151.9 | refresh | — | yes |
| [#13735](https://github.com/craigoley/remudero/pull/13735) | unattributed | `711b8a31b30a` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 7.9 | none | — | no |
| [#13776](https://github.com/craigoley/remudero/pull/13776) | `W1-T9119` | `860bfb9940c0` | `blocked-fixable` | `own-red` / `fix-lane` | 51.4 | none | — | yes |
| [#13789](https://github.com/craigoley/remudero/pull/13789) | `W1-T10228` | `54e7ea38c107` | `blocked-fixable` | `own-red` / `fix-lane` | 54.6 | none | — | yes |
| [#13839](https://github.com/craigoley/remudero/pull/13839) | unattributed | `129c35e35d11` | `blocked-fixable` | `own-red` / `fix-lane` | 80.7 | none | — | no |
| [#13842](https://github.com/craigoley/remudero/pull/13842) | `W1-T10430` | `93517adbba84` | `blocked-fixable` | `own-red` / `fix-lane` | 91.3 | none | — | no |
| [#13845](https://github.com/craigoley/remudero/pull/13845) | `W1-T10287` | `710449a815a4` | `blocked-fixable` | `own-red` / `fix-lane` | 49.8 | none | — | no |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `129cfaf435be` | `blocked-fixable` | `review-failed` / `fix-lane` | 164.5 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `1313f0122b14` | `blocked-fixable` | `review-failed` / `fix-lane` | 71.4 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `266931201899` | `blocked-fixable` | `review-failed` / `fix-lane` | 126.4 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `7024ace5224c` | `blocked-fixable` | `review-failed` / `fix-lane` | 311.1 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `7ecddddd77f9` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 259.6 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `ab652246e254` | `blocked-fixable` † | `own-red` / `fix-lane` | 89.1 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `dc14cef23f3d` | `blocked-fixable` † | `review-failed` / `fix-lane` | 56.5 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `e5ca749530fb` | `blocked-fixable` | `own-red` / `fix-lane` | 68.2 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `16248d4d9da4` | `blocked-fixable` | `review-failed` / `fix-lane` | 425.1 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `1f1d72ddffcf` | `blocked-fixable` † | `review-failed` / `fix-lane` | 93.8 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `5ae657376957` | `blocked-fixable` | `review-failed` / `fix-lane` | 89.4 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `7f39702250f6` | `blocked-fixable` | `review-failed` / `fix-lane` | 188.7 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `b3af8f7dbd52` | `blocked-fixable` † | `own-red` / `fix-lane` | 167.7 | none | — | yes |
| [#13876](https://github.com/craigoley/remudero/pull/13876) | `W1-T8267` | `675e3c77a80a` | `blocked-fixable` | `own-red` / `fix-lane` | 49.9 | none | — | yes |
| [#13877](https://github.com/craigoley/remudero/pull/13877) | `W1-T9499` | `2f8dd2aadaaf` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 147.9 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `01c23f57c961` | `blocked-fixable` | `review-failed` / `fix-lane` | 439.9 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `1bf7f813ff9c` | `blocked-fixable` | `own-red` / `fix-lane` | 243.1 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `5c23064748c7` | `blocked-fixable` † | `own-red` / `fix-lane` | 46.6 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `dada4c15634e` | `blocked-fixable` | `review-failed` / `fix-lane` | 193.7 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `dd9420a7a577` | `blocked-fixable` / `refused-escalate` → `conflicted` | `conflict` / `conflict-rebase` | 380.8 | none | — | yes |
| [#13907](https://github.com/craigoley/remudero/pull/13907) | `W1-T9031` | `5bc42cfad701` | `blocked-fixable` | `own-red` / `fix-lane` | 53.3 | none | — | yes |
| [#13907](https://github.com/craigoley/remudero/pull/13907) | `W1-T9031` | `82aa0f2e5c45` | `blocked-fixable` | `own-red` / `fix-lane` | 49.2 | none | — | yes |
| [#13909](https://github.com/craigoley/remudero/pull/13909) | `W1-T10507` | `94196849b65d` | `blocked-fixable` † | `base-red` / `main-health` | 51.2 | none | — | yes |
| [#13910](https://github.com/craigoley/remudero/pull/13910) | unattributed | `2c727e9abda5` | `blocked-fixable` | `own-red` / `fix-lane` | 51.5 | none | — | no |
| [#13910](https://github.com/craigoley/remudero/pull/13910) | `PR-13910` | `dc5d13d116b8` | `blocked-fixable` | `review-failed` / `fix-lane` | 65.2 | none | — | no |
| [#13913](https://github.com/craigoley/remudero/pull/13913) | `W1-T9545` | `b7cbce8e0820` | `blocked-fixable` | `review-failed` / `fix-lane` | 48.4 | none | — | yes |
| [#13919](https://github.com/craigoley/remudero/pull/13919) | unattributed | `87a4c308fb2f` | `blocked-fixable` | `own-red` / `fix-lane` | 65.4 | none | — | no |
| [#13920](https://github.com/craigoley/remudero/pull/13920) | `W1-T9585` | `e293545ceba5` | `blocked-fixable` | `own-red` / `fix-lane` | 212.6 | none | — | yes |
| [#13922](https://github.com/craigoley/remudero/pull/13922) | `PR-13922` | `82ac03873eda` | `blocked-fixable` † | `own-red` / `fix-lane` | 48.2 | none | — | no |
| [#13938](https://github.com/craigoley/remudero/pull/13938) | `W1-T10511` | `0b00870b5739` | `blocked-fixable` † | `review-failed` / `fix-lane` | 128.5 | none | — | yes |
| [#13939](https://github.com/craigoley/remudero/pull/13939) | `W1-T9454` | `a8455410d76e` | `blocked-fixable` | `own-red` / `fix-lane` | 56.8 | none | — | yes |
| [#13945](https://github.com/craigoley/remudero/pull/13945) | `PR-13945` | `f31afd04dfa1` | `blocked-fixable` | `review-failed` / `fix-lane` | 52.3 | none | — | no |
| [#13946](https://github.com/craigoley/remudero/pull/13946) | `W1-T10512` | `47f9c6907823` | `blocked-fixable` † | `own-red` / `fix-lane` | 48.6 | none | — | yes |
| [#13952](https://github.com/craigoley/remudero/pull/13952) | `W1-T9578` | `189e996ca0f0` | `blocked-fixable` | `review-failed` / `fix-lane` | 157.8 | none | — | yes |
| [#13952](https://github.com/craigoley/remudero/pull/13952) | `W1-T9578` | `4abb445663e3` | `blocked-fixable` | `own-red` / `fix-lane` | 71.7 | none | — | yes |
| [#13952](https://github.com/craigoley/remudero/pull/13952) | `W1-T9578` | `54d1050996d5` | `blocked-fixable` | `own-red` / `fix-lane` | 79.5 | none | — | yes |
| [#13958](https://github.com/craigoley/remudero/pull/13958) | `W1-T9772` | `006d133b903a` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `plan-proof-unrunnable` / `NONE` | 88.9 | refresh (digest fallback) | — | no |
| [#13958](https://github.com/craigoley/remudero/pull/13958) | `W1-T9772` | `226fecf39916` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 17.9 | none | — | no |
| [#13992](https://github.com/craigoley/remudero/pull/13992) | `PR-13992` | `c073a05c9f44` | `blocked-fixable` | `own-red` / `fix-lane` | 46.2 | none | — | no |
| [#13992](https://github.com/craigoley/remudero/pull/13992) | unattributed | `c1536efde412` | `blocked-fixable` | `review-failed` / `fix-lane` | 79.2 | none | — | no |
| [#13992](https://github.com/craigoley/remudero/pull/13992) | unattributed | `eaefddb4f0bb` | `blocked-fixable` | `review-failed` / `fix-lane` | 69.6 | none | — | no |
| [#13996](https://github.com/craigoley/remudero/pull/13996) | `W1-T10558` | `03ced59c4ce7` | `blocked-fixable` | `review-failed` / `fix-lane` | 497.8 | none | — | no |
| [#13996](https://github.com/craigoley/remudero/pull/13996) | `W1-T10558` | `2739c776bd02` | `blocked-fixable` | `review-failed` / `fix-lane` | 79.7 | none | — | no |
| [#13996](https://github.com/craigoley/remudero/pull/13996) | `W1-T10558` | `c69aefa404ee` | `blocked-fixable` † | `own-red` / `fix-lane` | 65.1 | none | — | no |
| [#14002](https://github.com/craigoley/remudero/pull/14002) | unattributed | `c9a8786957c7` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 12.9 | none | — | no |
| [#14003](https://github.com/craigoley/remudero/pull/14003) | `W1-T9918` | `ae055ba7bce4` | `blocked-fixable` | `review-failed` / `fix-lane` | 134.4 | none | — | yes |
| [#14003](https://github.com/craigoley/remudero/pull/14003) | `W1-T9918` | `f22dd324c90a` | `blocked-fixable` | `own-red` / `fix-lane` | 147.1 | none | — | yes |
| [#14004](https://github.com/craigoley/remudero/pull/14004) | unattributed | `5d6773e28662` | `blocked-fixable` | `own-red` / `fix-lane` | 184.6 | none | — | no |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `0dc6f808a95f` | `blocked-fixable` | `own-red` / `fix-lane` | 111.9 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `35ed8050c060` | `blocked-fixable` | `own-red` / `fix-lane` | 120.0 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `cc0a3902842b` | `blocked-fixable` † | `own-red` / `fix-lane` | 64.4 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `d19244cf7b06` | `blocked-fixable` | `own-red` / `fix-lane` | 228.3 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `db8f2754fc63` | `blocked-fixable` | `own-red` / `fix-lane` | 195.0 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `f4bdf691164a` | `blocked-fixable` | `own-red` / `fix-lane` | 134.2 | none | — | yes |
| [#14012](https://github.com/craigoley/remudero/pull/14012) | unattributed | `fd33bdf80ea4` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 0.0 | none | — | no |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `37887e7a390f` | `blocked-fixable` | `own-red` / `fix-lane` | 61.4 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `694a778b0dfc` | `blocked-fixable` | `own-red` / `fix-lane` | 103.1 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `6b1a9d502457` | `blocked-fixable` | `review-failed` / `fix-lane` | 88.5 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `724e8e9cf460` | `blocked-fixable` † | `review-failed` / `fix-lane` | 53.9 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `f5493467950e` | `blocked-fixable` | `review-failed` / `fix-lane` | 255.4 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `f6f0f4ae7592` | `blocked-fixable` | `own-red` / `fix-lane` | 78.5 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `fb0cfeee8fcf` | `blocked-fixable` | `own-red` / `fix-lane` | 255.0 | none | — | yes |
| [#14066](https://github.com/craigoley/remudero/pull/14066) | `W1-T10306` | `6258ed5d8ecf` | `blocked-fixable` † | `own-red` / `fix-lane` | 55.4 | none | — | yes |
| [#14066](https://github.com/craigoley/remudero/pull/14066) | `W1-T10306` | `f87708fe680c` | `blocked-fixable` | `own-red` / `fix-lane` | 117.5 | none | — | yes |
| [#14074](https://github.com/craigoley/remudero/pull/14074) | unattributed | `97d48d2b9fee` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 0.0 | none | — | no |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | `56f26dbd3d4a` | `blocked-fixable` | `review-failed` / `fix-lane` | 134.0 | none | — | yes |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | `868b610564f4` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 65.8 | none | — | yes |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | `e0663af480e1` | `blocked-fixable` | `own-red` / `fix-lane` | 173.8 | none | — | yes |
| [#14133](https://github.com/craigoley/remudero/pull/14133) | `W1-T5875` | `2e6ecb38a7be` | `blocked-fixable` | `own-red` / `fix-lane` | 61.5 | none | — | yes |
| [#14133](https://github.com/craigoley/remudero/pull/14133) | `W1-T5875` | `45f487f5da07` | `blocked-fixable` | `own-red` / `fix-lane` | 185.2 | none | — | yes |
| [#14160](https://github.com/craigoley/remudero/pull/14160) | unattributed | `e95a2742f8c7` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 39.0 | none | — | no |
| [#14173](https://github.com/craigoley/remudero/pull/14173) | `W1-T10576` | `2580a79db060` | `blocked-fixable` | `review-failed` / `fix-lane` | 46.9 | none | — | no |
| [#14173](https://github.com/craigoley/remudero/pull/14173) | `W1-T10576` | `521f8721c4ca` | `blocked-fixable` | `own-red` / `fix-lane` | 89.1 | none | — | no |
| [#14173](https://github.com/craigoley/remudero/pull/14173) | `W1-T10576` | `c11d42a04ea6` | `blocked-fixable` | `review-failed` / `fix-lane` | 47.8 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `00827de3e254` | `blocked-fixable` | `own-red` / `fix-lane` | 142.7 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `080422772829` | `blocked-fixable` | `review-failed` / `fix-lane` | 95.4 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `21c519d00063` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 48.6 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `5a92ec070ffb` | `blocked-fixable` | `own-red` / `fix-lane` | 130.1 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `af360fd53b71` | `blocked-fixable` | `review-failed` / `fix-lane` | 99.5 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `d175c661bc9c` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 419.0 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `d6a699fc5d78` | `blocked-fixable` | `review-failed` / `fix-lane` | 126.1 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `db550385af26` | `blocked-fixable` | `own-red` / `fix-lane` | 95.5 | none | — | no |
| [#14180](https://github.com/craigoley/remudero/pull/14180) | `W1-T10614` | `829d07642b93` | `blocked-fixable` | `own-red` / `fix-lane` | 53.4 | none | — | no |
| [#14195](https://github.com/craigoley/remudero/pull/14195) | `W1-T10431` | `243e14ee6b4a` | `blocked-fixable` | `review-failed` / `fix-lane` | 94.1 | none | — | no |
| [#14195](https://github.com/craigoley/remudero/pull/14195) | `W1-T10431` | `4f36a6b65ea1` | `blocked-fixable` | `review-failed` / `fix-lane` | 78.8 | none | — | no |
| [#14195](https://github.com/craigoley/remudero/pull/14195) | `W1-T10431` | `5c01a485db11` | `blocked-fixable` | `review-failed` / `fix-lane` | 388.4 | none | — | no |
| [#14196](https://github.com/craigoley/remudero/pull/14196) | unattributed | `544d07913965` | `blocked-fixable` | `own-red` / `fix-lane` | 69.0 | none | — | no |
| [#14196](https://github.com/craigoley/remudero/pull/14196) | unattributed | `6106f56ce207` | `blocked-fixable` | `own-red` / `fix-lane` | 172.7 | none | — | no |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | `84c5d791850c` | `blocked-fixable` | `own-red` / `fix-lane` | 90.7 | none | — | no |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | `85b74fbb27db` | `blocked-fixable` | `own-red` / `fix-lane` | 241.5 | none | — | no |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | `fc92158516f2` | `blocked-fixable` | `own-red` / `fix-lane` | 117.5 | none | — | no |
| [#14208](https://github.com/craigoley/remudero/pull/14208) | `W1-T10612` | `3fbd410d9c49` | `blocked-fixable` | `own-red` / `fix-lane` | 80.7 | none | — | no |
| [#14208](https://github.com/craigoley/remudero/pull/14208) | `W1-T10612` | `656eb82f836f` | `blocked-fixable` | `own-red` / `fix-lane` | 64.6 | none | — | no |
| [#14208](https://github.com/craigoley/remudero/pull/14208) | `W1-T10612` | `dc5cb0c40b0e` | `blocked-fixable` | `own-red` / `fix-lane` | 120.0 | none | — | no |
| [#14209](https://github.com/craigoley/remudero/pull/14209) | unattributed | `599841d21db1` | `blocked-fixable` | `own-red` / `fix-lane` | 111.1 | none | — | no |
| [#14209](https://github.com/craigoley/remudero/pull/14209) | unattributed | `f338fa20a1d5` | `blocked-fixable` | `own-red` / `fix-lane` | 227.5 | none | — | no |
| [#14214](https://github.com/craigoley/remudero/pull/14214) | unattributed | `3dc5dd10b54f` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 5.3 | none | — | no |
| [#14215](https://github.com/craigoley/remudero/pull/14215) | unattributed | `73efa43ce093` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `plan-proof-unrunnable` / `NONE` | 279.3 | refresh (digest fallback) | — | no |
| [#14217](https://github.com/craigoley/remudero/pull/14217) | unattributed | `4ec1cb698140` | `blocked-fixable` | `own-red` / `fix-lane` | 62.7 | none | — | no |
| [#14217](https://github.com/craigoley/remudero/pull/14217) | unattributed | `ceb90ec37ddc` | `blocked-fixable` | `own-red` / `fix-lane` | 116.8 | none | — | no |
| [#14235](https://github.com/craigoley/remudero/pull/14235) | unattributed | `f82de3ce75c2` | `blocked-fixable` | `review-failed` / `fix-lane` | 96.4 | none | — | no |
| [#14247](https://github.com/craigoley/remudero/pull/14247) | `W1-T10267` | `a2ab0dd12b48` | `blocked-fixable` | `own-red` / `fix-lane` | 100.4 | none | — | yes |
| [#14247](https://github.com/craigoley/remudero/pull/14247) | `W1-T10267` | `e91037b757bd` | `blocked-fixable` † | `review-failed` / `fix-lane` | 75.5 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `1f4c040078f4` | `blocked-fixable` | `review-failed` / `fix-lane` | 314.4 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `2a49de1f8062` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 89.1 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `6bd0c891adc1` | `blocked-fixable` | `own-red` / `fix-lane` | 194.0 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `c7b2005681ce` | `blocked-fixable` | `own-red` / `fix-lane` | 86.6 | none | — | yes |
| [#14255](https://github.com/craigoley/remudero/pull/14255) | unattributed | `2c73e74d556d` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 0.0 | none | — | no |
| [#14271](https://github.com/craigoley/remudero/pull/14271) | `W1-T10398` | `4aa46b2f2f23` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 76.0 | none | — | yes |
| [#14281](https://github.com/craigoley/remudero/pull/14281) | unattributed | `c88805f84ec3` | `blocked-fixable` | `own-red` / `fix-lane` | 70.8 | none | — | no |
| [#14284](https://github.com/craigoley/remudero/pull/14284) | `W1-T10339` | `0653e60331c3` | `blocked-fixable` | `own-red` / `fix-lane` | 57.2 | none | — | yes |
| [#14284](https://github.com/craigoley/remudero/pull/14284) | `W1-T10339` | `7d26978f006f` | `blocked-fixable` | `review-failed` / `fix-lane` | 216.6 | none | — | yes |
| [#14284](https://github.com/craigoley/remudero/pull/14284) | `W1-T10339` | `9a69c3ffe2b8` | `blocked-fixable` | `own-red` / `fix-lane` | 102.9 | none | — | yes |
| [#14287](https://github.com/craigoley/remudero/pull/14287) | unattributed | `72b147f6fc61` | `blocked-fixable` | `own-red` / `fix-lane` | 93.0 | none | — | no |
| [#14287](https://github.com/craigoley/remudero/pull/14287) | unattributed | `9069a5f97bcc` | `blocked-fixable` | `own-red` / `fix-lane` | 71.5 | none | — | no |
| [#14291](https://github.com/craigoley/remudero/pull/14291) | unattributed | `383faf1e58dc` | `blocked-fixable` | `review-failed` / `fix-lane` | 71.8 | none | — | no |
| [#14312](https://github.com/craigoley/remudero/pull/14312) | `W1-T10635` | `f06a32fedc10` | `blocked-fixable` | `own-red` / `fix-lane` | 72.4 | none | — | no |
| [#14314](https://github.com/craigoley/remudero/pull/14314) | `W1-T10407` | `0a96a2821d0d` | `blocked-fixable` † | `own-red` / `fix-lane` | 68.5 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `4ae31aa67652` | `blocked-fixable` | `own-red` / `fix-lane` | 113.2 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `4fc7a477416f` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 96.7 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `55c2167c82c3` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 57.6 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `7ae2b8eba1fb` | `blocked-fixable` | `review-failed` / `fix-lane` | 123.6 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `895354f02b51` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 34.0 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `bd1bee9288e8` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 320.1 | none | — | yes |
| [#14332](https://github.com/craigoley/remudero/pull/14332) | `W1-T10350` | `03a834818c21` | `blocked-fixable` | `review-failed` / `fix-lane` | 56.7 | none | — | yes |
| [#14332](https://github.com/craigoley/remudero/pull/14332) | `W1-T10350` | `61fc0b1ef6c3` | `blocked-fixable` | `own-red` / `fix-lane` | 71.5 | none | — | yes |
| [#14350](https://github.com/craigoley/remudero/pull/14350) | unattributed | `06755416c142` | `blocked-fixable` | `review-failed` / `fix-lane` | 55.2 | none | — | no |
| [#14350](https://github.com/craigoley/remudero/pull/14350) | `PR-14350` | `3a00b1c0455c` | `blocked-fixable` † | `own-red` / `fix-lane` | 74.0 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `50627e43bb5f` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 227.1 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `9dc839cd4b85` | `blocked-fixable` | `own-red` / `fix-lane` | 228.4 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `a718e54209c6` | `blocked-fixable` | `own-red` / `fix-lane` | 70.4 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `fa94f25e59aa` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 127.2 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `17489e47069d` | `blocked-fixable` | `review-failed` / `fix-lane` | 158.3 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `3cde39fb11d4` | `blocked-fixable` | `own-red` / `fix-lane` | 76.5 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `426c9aaff78d` | `blocked-fixable` / `refused-escalate` → `conflicted` | `conflict` / `conflict-rebase` | 226.6 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `7af725ee56d1` | `refused-escalate` → `conflicted` | `conflict` / `conflict-rebase` | 143.3 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `d0a5d8452e3a` | `refused-escalate` → `conflicted` | `conflict` / `conflict-rebase` | 0.0 | none | — | no |
| [#14383](https://github.com/craigoley/remudero/pull/14383) | `W1-T10613` | `49229ce43ef2` | `blocked-fixable` | `own-red` / `fix-lane` | 83.6 | none | — | no |
| [#14391](https://github.com/craigoley/remudero/pull/14391) | unattributed | `314f5613df52` | `blocked-fixable` | `own-red` / `fix-lane` | 61.5 | none | — | no |
| [#14392](https://github.com/craigoley/remudero/pull/14392) | unattributed | `9c9e3193ae84` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 1.2 | none | — | no |
| [#14393](https://github.com/craigoley/remudero/pull/14393) | `W1-T10675` | `ef538a82a457` | `blocked-fixable` | `own-red` / `fix-lane` | 98.7 | none | — | no |
| [#14428](https://github.com/craigoley/remudero/pull/14428) | `W1-T10662` | `ad671808ec90` | `blocked-fixable` | `own-red` / `fix-lane` | 81.6 | none | — | no |
| [#14465](https://github.com/craigoley/remudero/pull/14465) | `W1-T10135` | `7b0bc7ec1c2c` | `blocked-fixable` | `own-red` / `fix-lane` | 49.8 | none | — | no |
| [#14465](https://github.com/craigoley/remudero/pull/14465) | `W1-T10135` | `adf8c2712af8` | `blocked-fixable` | `own-red` / `fix-lane` | 84.8 | none | — | no |
| [#14465](https://github.com/craigoley/remudero/pull/14465) | `W1-T10135` | `d2a850b14cd8` | `blocked-fixable` | `own-red` / `fix-lane` | 85.4 | none | — | no |
| [#14467](https://github.com/craigoley/remudero/pull/14467) | `W1-T10075` | `333178109671` | `blocked-fixable` | `review-failed` / `fix-lane` | 240.0 | none | — | yes |
| [#14474](https://github.com/craigoley/remudero/pull/14474) | unattributed | `d9efa401bbec` | `blocked-fixable` | `own-red` / `fix-lane` | 94.0 | none | — | no |
| [#14495](https://github.com/craigoley/remudero/pull/14495) | unattributed | `51429a66add3` | `blocked-fixable` | `own-red` / `fix-lane` | 132.1 | none | — | no |
| [#14522](https://github.com/craigoley/remudero/pull/14522) | unattributed | `c35591b9c276` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 125.8 | none | — | no |
| [#14530](https://github.com/craigoley/remudero/pull/14530) | unattributed | `44f55be59c2b` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 137.0 | none | — | no |
| [#14531](https://github.com/craigoley/remudero/pull/14531) | `W1-T10615` | `4cfb73ed7eb3` | `blocked-fixable` | `review-failed` / `fix-lane` | 62.8 | none | — | yes |
| [#14561](https://github.com/craigoley/remudero/pull/14561) | unattributed | `be4ee7be67d0` | `blocked-fixable` | `own-red` / `fix-lane` | 45.2 | none | — | no |
| [#14566](https://github.com/craigoley/remudero/pull/14566) | unattributed | `7042701d7ff8` | `refused-escalate` | `plan-proof-unrunnable` / `plan-repair` | 0.0 | none | — | no |
| [#14567](https://github.com/craigoley/remudero/pull/14567) | `W1-T10411` | `27886fc9f50c` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 379.0 | none | — | yes |
| [#14579](https://github.com/craigoley/remudero/pull/14579) | `W1-T9950` | `498b2383d2b0` | `blocked-fixable` | `own-red` / `fix-lane` | 79.7 | none | — | yes |
| [#14579](https://github.com/craigoley/remudero/pull/14579) | `W1-T9950` | `710c0b1d8245` | `blocked-fixable` | `own-red` / `fix-lane` | 100.0 | none | — | yes |
| [#14579](https://github.com/craigoley/remudero/pull/14579) | `W1-T9950` | `f6c1d782c9db` | `blocked-fixable` | `own-red` / `fix-lane` | 48.7 | none | — | yes |
| [#14587](https://github.com/craigoley/remudero/pull/14587) | unattributed | `594bc82a9767` | `blocked-fixable` | `own-red` / `fix-lane` | 66.1 | none | — | no |
| [#14587](https://github.com/craigoley/remudero/pull/14587) | unattributed | `a5e95dac7a58` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 11.3 | none | — | no |
| [#14617](https://github.com/craigoley/remudero/pull/14617) | `W1-T9865` | `39cc3f69406c` | `blocked-fixable` | `own-red` / `fix-lane` | 79.5 | none | — | yes |
| [#14618](https://github.com/craigoley/remudero/pull/14618) | `W1-T10257` | `a041492065f0` | `blocked-fixable` | `own-red` / `fix-lane` | 104.7 | none | — | yes |
| [#14654](https://github.com/craigoley/remudero/pull/14654) | `W1-T9235` | `d0d290dea116` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 21.9 | none | — | yes |
| [#14658](https://github.com/craigoley/remudero/pull/14658) | `W1-T9940` | `cfedd8f0d959` | `blocked-fixable` | `own-red` / `fix-lane` | 155.0 | none | — | no |
| [#14683](https://github.com/craigoley/remudero/pull/14683) | `W1-T9754` | `12f7da7c9a92` | `blocked-fixable` | `review-failed` / `fix-lane` | 70.6 | none | — | yes |
| [#14683](https://github.com/craigoley/remudero/pull/14683) | `W1-T9754` | `774af50eb7bc` | `blocked-fixable` | `own-red` / `fix-lane` | 78.1 | none | — | yes |
| [#14691](https://github.com/craigoley/remudero/pull/14691) | unattributed | `3803eb7c4c21` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `plan-proof-unrunnable` / `NONE` | 100.7 | refresh (digest fallback) | — | no |
| [#14729](https://github.com/craigoley/remudero/pull/14729) | `W1-T10789` | `6f5eb4942556` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 6.7 | none | — | no |
| [#14763](https://github.com/craigoley/remudero/pull/14763) | `W1-T10618` | `50628d6f807f` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 28.1 | none | — | no |
| [#14763](https://github.com/craigoley/remudero/pull/14763) | `W1-T10618` | `7ded8067cf27` | `blocked-fixable` | `own-red` / `fix-lane` | 64.9 | none | — | no |
| [#14778](https://github.com/craigoley/remudero/pull/14778) | `W1-T10772` | `8b42b243d6e2` | `blocked-fixable` | `own-red` / `fix-lane` | 46.2 | none | — | yes |
| [#14789](https://github.com/craigoley/remudero/pull/14789) | `W1-T9951` | `09af4eb4e950` | `blocked-fixable` | `own-red` / `fix-lane` | 85.8 | none | — | yes |
| [#14789](https://github.com/craigoley/remudero/pull/14789) | `W1-T9951` | `7e6747017010` | `blocked-fixable` | `own-red` / `fix-lane` | 91.0 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `0bcc230651b8` | `blocked-fixable` | `review-failed` / `fix-lane` | 80.9 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `11eca924e02a` | `blocked-fixable` | `review-failed` / `fix-lane` | 108.2 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `1260fa49996b` | `blocked-fixable` | `review-failed` / `fix-lane` | 189.4 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `201c16ae1aef` | `blocked-fixable` | `own-red` / `fix-lane` | 103.3 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `632bde3cbf1a` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 17.0 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `730fa6d18ba4` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 32.5 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `ccd2e06aa8f0` | `blocked-fixable` | `own-red` / `fix-lane` | 75.1 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `cf7bde8fb765` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 76.4 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `fc0588679ed7` | `blocked-fixable` | `own-red` / `fix-lane` | 92.4 | none | — | yes |
| [#14806](https://github.com/craigoley/remudero/pull/14806) | `W1-T10574` | `97256c84944d` | `blocked-fixable` | `review-failed` / `fix-lane` | 66.5 | none | — | yes |
| [#14809](https://github.com/craigoley/remudero/pull/14809) | `W1-T10797` | `008f13c21bad` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 275.5 | none | — | no |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `416250953ee7` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 10.2 | none | — | yes |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `8b2a5741cde4` | `blocked-fixable` | `own-red` / `fix-lane` | 87.4 | none | — | yes |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `9bdb1b136582` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 29.6 | none | — | yes |
| [#14818](https://github.com/craigoley/remudero/pull/14818) | unattributed | `31bec469c785` | `blocked-fixable` | `own-red` / `fix-lane` | 73.5 | none | — | no |
| [#14832](https://github.com/craigoley/remudero/pull/14832) | `W1-T10752` | `69024a98693e` | `blocked-fixable` | `own-red` / `fix-lane` | 53.2 | none | — | yes |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | `a8cbe170dfa4` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 46.5 | none | — | yes |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | `c6bdc0b78dc4` | `blocked-fixable` | `review-failed` / `fix-lane` | 101.6 | none | — | yes |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | `d32c6bb859c8` | `blocked-fixable` | `own-red` / `fix-lane` | 133.5 | none | — | yes |
| [#14861](https://github.com/craigoley/remudero/pull/14861) | `W1-T10820` | `5c66113ea6d9` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 254.1 | none | — | yes |
| [#14861](https://github.com/craigoley/remudero/pull/14861) | `W1-T10820` | `d15ee7bb64fb` | `blocked-fixable` | `own-red` / `fix-lane` | 53.3 | none | — | yes |
| [#14862](https://github.com/craigoley/remudero/pull/14862) | unattributed | `38b9977c8969` | `blocked-fixable` | `own-red` / `fix-lane` | 102.2 | none | — | no |
| [#14874](https://github.com/craigoley/remudero/pull/14874) | unattributed | `6351cea38c45` | `refused-escalate` → `blocked-fixable` | `plan-proof-unrunnable` / `NONE` | 186.5 | refresh (digest fallback) | — | no |
| [#14897](https://github.com/craigoley/remudero/pull/14897) | `W1-T10750` | `178f3abec973` | `blocked-fixable` | `review-failed` / `fix-lane` | 72.9 | none | — | yes |
| [#14897](https://github.com/craigoley/remudero/pull/14897) | `W1-T10750` | `d2a74a49d6b8` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 75.3 | none | — | yes |
| [#14923](https://github.com/craigoley/remudero/pull/14923) | `W1-T10140` | `4766118038db` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 27.5 | none | — | yes |
| [#14942](https://github.com/craigoley/remudero/pull/14942) | unattributed | `dd971eb4573f` | `blocked-fixable` | `own-red` / `fix-lane` | 61.8 | none | — | no |
| [#14957](https://github.com/craigoley/remudero/pull/14957) | `PR-14957` | `31b5f511448c` | `blocked-fixable` | `own-red` / `fix-lane` | 79.5 | none | — | no |
| [#14962](https://github.com/craigoley/remudero/pull/14962) | `PR-14962` | `28c2bacdfe7e` | `blocked-fixable` | `own-red` / `fix-lane` | 49.5 | none | — | no |
| [#14986](https://github.com/craigoley/remudero/pull/14986) | `W1-T10562` | `0ee2e1b7ceed` | `blocked-fixable` | `own-red` / `fix-lane` | 68.2 | none | — | no |
| [#14986](https://github.com/craigoley/remudero/pull/14986) | `W1-T10562` | `a2950f602e59` | `blocked-fixable` | `own-red` / `fix-lane` | 101.7 | none | — | no |
| [#14986](https://github.com/craigoley/remudero/pull/14986) | `W1-T10562` | `eb2679b5e73c` | `blocked-fixable` | `own-red` / `fix-lane` | 56.9 | none | — | no |
| [#15002](https://github.com/craigoley/remudero/pull/15002) | `W1-T10875` | `9e10daa44827` | `blocked-fixable` | `review-failed` / `fix-lane` | 69.5 | none | — | yes |
| [#15018](https://github.com/craigoley/remudero/pull/15018) | unattributed | `d51ecbca659d` | `blocked-fixable` | `review-failed` / `fix-lane` | 130.2 | none | — | no |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `12aaea0c6425` | `blocked-fixable` | `own-red` / `fix-lane` | 102.1 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `32f41334a314` | `blocked-fixable` | `review-failed` / `fix-lane` | 49.9 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `5f0f35f5454e` | `blocked-fixable` | `own-red` / `fix-lane` | 71.9 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `6530d415e3d4` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 192.0 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `ad4560530647` | `blocked-fixable` | `review-failed` / `fix-lane` | 65.5 | none | — | yes |
| [#15027](https://github.com/craigoley/remudero/pull/15027) | `W1-T10843` | `d60d2898add3` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 25.5 | none | — | yes |
| [#15034](https://github.com/craigoley/remudero/pull/15034) | `W1-T10666` | `25bdf6ae8a6d` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 206.5 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `070c2b8b1ce8` | `blocked-fixable` | `own-red` / `fix-lane` | 85.0 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `9be99cd1cd12` | `blocked-fixable` | `own-red` / `fix-lane` | 46.7 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `bc873a0b9ad2` | `blocked-fixable` | `review-failed` / `fix-lane` | 103.6 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `3638bc8c7012` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 92.0 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `7fd1ed0df19b` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 506.0 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `96b7fd4a5def` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 856.9 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `98f7c7b712c1` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 112.4 | none | — | yes |
| [#15059](https://github.com/craigoley/remudero/pull/15059) | `W1-T10856` | `c7d1d100660e` | `blocked-fixable` | `review-failed` / `fix-lane` | 72.8 | none | — | yes |
| [#15065](https://github.com/craigoley/remudero/pull/15065) | `W1-T10781` | `7c6f773a757d` | `blocked-fixable` / `refused-escalate` / `wait` → `blocked-fixable` | `review-failed` / `fix-lane` | 1944.1 | none | — | yes |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | `067059e0d447` | `blocked-fixable` | `own-red` / `fix-lane` | 136.2 | none | — | yes |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | `97024f279cb2` | `blocked-fixable` | `own-red` / `fix-lane` | 161.5 | none | — | yes |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | `c20fa9247b95` | `blocked-fixable` | `own-red` / `fix-lane` | 71.0 | none | — | yes |
| [#15078](https://github.com/craigoley/remudero/pull/15078) | `W1-T10880` | `560be5a3a656` | `blocked-fixable` | `review-failed` / `fix-lane` | 1057.8 | none | — | no |
| [#15078](https://github.com/craigoley/remudero/pull/15078) | `W1-T10880` | `c10b221d86bd` | `blocked-fixable` | `own-red` / `fix-lane` | 1124.7 | none | — | no |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `5f3fd76866cf` | `blocked-fixable` | `review-failed` / `fix-lane` | 60.6 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `6416e8d28b90` | `blocked-fixable` | `review-failed` / `fix-lane` | 1029.7 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `7051d0a6a694` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 32.7 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `7f479f03915e` | `blocked-fixable` | `own-red` / `fix-lane` | 92.8 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `b36be4da1527` | `blocked-fixable` | `review-failed` / `fix-lane` | 54.5 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `be8c81edcae3` | `blocked-fixable` | `review-failed` / `fix-lane` | 52.5 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `e34e183ad0ec` | `blocked-fixable` | `own-red` / `fix-lane` | 49.3 | none | — | yes |
| [#15112](https://github.com/craigoley/remudero/pull/15112) | `W1-T5892` | `e760619300cb` | `blocked-fixable` | `own-red` / `fix-lane` | 71.8 | none | — | no |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `0ffcf83855de` | `blocked-fixable` | `review-failed` / `fix-lane` | 194.6 | none | — | yes |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `63aa54b2645a` | `blocked-fixable` | `own-red` / `fix-lane` | 108.4 | none | — | yes |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `66afff38acb8` | `blocked-fixable` | `review-failed` / `fix-lane` | 97.6 | none | — | yes |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `984de6b1d95d` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 18.9 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `335d023a1ffe` | `blocked-fixable` | `own-red` / `fix-lane` | 106.2 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `3ee01e90e30a` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 170.2 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `79bad06c9402` | `blocked-fixable` | `own-red` / `fix-lane` | 94.0 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `c5580fc2c5fe` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 625.8 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `d23cec4bee3c` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 529.8 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `ec0ba0045bc3` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 75.2 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `15c4e84d2194` | `blocked-fixable` | `own-red` / `fix-lane` | 72.6 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `50eb30cc1759` | `blocked-fixable` | `own-red` / `fix-lane` | 52.0 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `5818a137953e` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 691.2 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `a4f9e945e9c1` | `blocked-fixable` | `own-red` / `fix-lane` | 531.9 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `a97b83b797d9` | `blocked-fixable` | `own-red` / `fix-lane` | 74.0 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `f30f39aabb55` | `blocked-fixable` | `review-failed` / `fix-lane` | 163.9 | none | — | yes |
| [#15158](https://github.com/craigoley/remudero/pull/15158) | `W1-T9515` | `a1987334fd5d` | `blocked-fixable` | `own-red` / `fix-lane` | 78.3 | none | — | yes |
| [#15158](https://github.com/craigoley/remudero/pull/15158) | `W1-T9515` | `f076c6ab1fea` | `blocked-fixable` | `own-red` / `fix-lane` | 126.2 | none | — | yes |
| [#15160](https://github.com/craigoley/remudero/pull/15160) | `W1-T10830` | `b8db47a7c434` | `blocked-fixable` | `own-red` / `fix-lane` | 78.3 | none | — | yes |
| [#15160](https://github.com/craigoley/remudero/pull/15160) | `W1-T10830` | `ff2aa6873d4e` | `blocked-fixable` | `own-red` / `fix-lane` | 91.4 | none | — | yes |
| [#15181](https://github.com/craigoley/remudero/pull/15181) | unattributed | `e207c8f1ebeb` | `blocked-fixable` | `own-red` / `fix-lane` | 109.9 | none | — | no |
| [#15183](https://github.com/craigoley/remudero/pull/15183) | `W1-T10885` | `4564285c44f0` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 238.6 | none | — | no |
| [#15183](https://github.com/craigoley/remudero/pull/15183) | `W1-T10885` | `a42f4d467977` | `blocked-fixable` | `review-failed` / `fix-lane` | 73.0 | none | — | no |
| [#15186](https://github.com/craigoley/remudero/pull/15186) | `W1-T10382` | `3b00f93db140` | `blocked-fixable` | `review-failed` / `fix-lane` | 255.0 | none | — | yes |
| [#15189](https://github.com/craigoley/remudero/pull/15189) | `W1-T10897` | `ede736ab82fb` | `blocked-fixable` | `own-red` / `fix-lane` | 65.4 | none | — | yes |
| [#15232](https://github.com/craigoley/remudero/pull/15232) | `PR-15232` | `ddb9d87ca7da` | `blocked-fixable` | `review-failed` / `fix-lane` | 1455.9 | none | — | no |
| [#15245](https://github.com/craigoley/remudero/pull/15245) | `W1-T10620` | `56f296f7a8d8` | `blocked-fixable` | `own-red` / `fix-lane` | 101.7 | none | — | yes |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | `0e4612536aba` | `blocked-fixable` | `own-red` / `fix-lane` | 115.0 | none | — | no |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | `400bc53dfa10` | `blocked-fixable` | `own-red` / `fix-lane` | 87.8 | none | — | no |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | `e2ded25c6866` | `blocked-fixable` | `own-red` / `fix-lane` | 1222.8 | none | — | no |
| [#15270](https://github.com/craigoley/remudero/pull/15270) | `W1-T10741` | `cec2e8cfab7d` | `blocked-fixable` | `review-failed` / `fix-lane` | 72.8 | none | — | yes |
| [#15274](https://github.com/craigoley/remudero/pull/15274) | `W1-T10838` | `bc24a5cb517f` | `blocked-fixable` | `own-red` / `fix-lane` | 96.2 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `0b74d5fc391e` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 29.7 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `68eca5f6f3d6` | `blocked-fixable` | `own-red` / `fix-lane` | 64.0 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `98494019eb6b` | `blocked-fixable` | `review-failed` / `fix-lane` | 62.0 | none | — | yes |
| [#15291](https://github.com/craigoley/remudero/pull/15291) | `W1-T9516` | `f47475f81efa` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 87.1 | none | — | yes |
| [#15312](https://github.com/craigoley/remudero/pull/15312) | `W1-T10462` | `9e31d828c6ff` | `blocked-fixable` | `own-red` / `fix-lane` | 115.9 | none | — | yes |
| [#15312](https://github.com/craigoley/remudero/pull/15312) | `W1-T10462` | `e9de1d337095` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 15.7 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `21028b98d175` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 53.0 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `6341e3395136` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 170.0 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `915040e236a2` | `blocked-fixable` | `review-failed` / `fix-lane` | 145.2 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `a35d38801afe` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 210.5 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `a42c2d3e7f83` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 120.0 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `c1101bb9cb0a` | `blocked-fixable` | `review-failed` / `fix-lane` | 51.8 | none | — | yes |
| [#15322](https://github.com/craigoley/remudero/pull/15322) | `W1-T9814` | `7061f5c5c6fe` | `blocked-fixable` | `review-failed` / `fix-lane` | 49.8 | none | — | yes |
| [#15322](https://github.com/craigoley/remudero/pull/15322) | `W1-T9814` | `b0cb27f3e947` | `blocked-fixable` | `review-failed` / `fix-lane` | 170.5 | none | — | yes |
| [#15332](https://github.com/craigoley/remudero/pull/15332) | `W1-T9734` | `057fa48bcce6` | `blocked-fixable` | `review-failed` / `fix-lane` | 104.2 | none | — | yes |
| [#15332](https://github.com/craigoley/remudero/pull/15332) | `W1-T9734` | `83965be728d2` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 17.9 | none | — | yes |
| [#15332](https://github.com/craigoley/remudero/pull/15332) | `W1-T9734` | `bf736388b7b2` | `blocked-fixable` | `own-red` / `fix-lane` | 108.5 | none | — | yes |
| [#15335](https://github.com/craigoley/remudero/pull/15335) | `W1-T10935` | `6400aee75970` | `blocked-fixable` | `own-red` / `fix-lane` | 113.9 | none | — | no |
| [#15342](https://github.com/craigoley/remudero/pull/15342) | `W1-T10839` | `2183e109c3dc` | `blocked-fixable` | `review-failed` / `fix-lane` | 61.7 | none | — | yes |
| [#15342](https://github.com/craigoley/remudero/pull/15342) | `W1-T10839` | `a07aa529b429` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 98.7 | none | — | yes |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | `2199787271df` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 74.4 | none | — | yes |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | `571333506432` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 69.8 | none | — | yes |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | `682bbd855adc` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 17.2 | none | — | yes |
| [#15368](https://github.com/craigoley/remudero/pull/15368) | `W1-T10961` | `c0f339b81f77` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 861.8 | none | — | yes |
| [#15380](https://github.com/craigoley/remudero/pull/15380) | unattributed | `74359b2a3d46` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 537.3 | none | — | no |
| [#15380](https://github.com/craigoley/remudero/pull/15380) | unattributed | `7b422bbbaada` | `blocked-fixable` | `own-red` / `fix-lane` | 125.0 | none | — | no |
| [#15382](https://github.com/craigoley/remudero/pull/15382) | `W1-T9911` | `71e5199ec67e` | `blocked-fixable` | `review-failed` / `fix-lane` | 84.9 | none | — | yes |
| [#15382](https://github.com/craigoley/remudero/pull/15382) | `W1-T9911` | `a39180bbeae5` | `blocked-fixable` | `review-failed` / `fix-lane` | 103.9 | none | — | yes |
| [#15382](https://github.com/craigoley/remudero/pull/15382) | `W1-T9911` | `c8fdbdc31b29` | `blocked-fixable` | `own-red` / `fix-lane` | 103.6 | none | — | yes |
| [#15384](https://github.com/craigoley/remudero/pull/15384) | `W1-T9735` | `912b96a3a65a` | `refused-escalate` → `conflicted` | `conflict` / `conflict-rebase` | 0.0 | none | — | yes |
| [#15384](https://github.com/craigoley/remudero/pull/15384) | `W1-T9735` | `c9bbb2154f15` | `blocked-fixable` | `own-red` / `fix-lane` | 116.2 | none | — | yes |
| [#15396](https://github.com/craigoley/remudero/pull/15396) | `W1-T9815` | `22d768c5c912` | `blocked-fixable` | `own-red` / `fix-lane` | 165.1 | none | — | yes |
| [#15404](https://github.com/craigoley/remudero/pull/15404) | `W1-T10661` | `36227c92e034` | `blocked-fixable` | `own-red` / `fix-lane` | 52.4 | none | — | yes |
| [#15404](https://github.com/craigoley/remudero/pull/15404) | `W1-T10661` | `f4a25ce82040` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 426.1 | none | — | yes |
| [#15419](https://github.com/craigoley/remudero/pull/15419) | `W1-T9966` | `77de72b0f78b` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 519.8 | none | — | yes |
| [#15422](https://github.com/craigoley/remudero/pull/15422) | `W1-T10946` | `07f0a1b083e2` | `blocked-fixable` | `own-red` / `fix-lane` | 67.2 | none | — | yes |
| [#15422](https://github.com/craigoley/remudero/pull/15422) | `W1-T10946` | `cf01599059f0` | `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 67.4 | none | — | yes |
| [#15423](https://github.com/craigoley/remudero/pull/15423) | `W1-T10841` | `376de3820514` | `blocked-fixable` | `own-red` / `fix-lane` | 54.4 | none | — | yes |
| [#15434](https://github.com/craigoley/remudero/pull/15434) | `W1-T10186` | `90977c311bcb` | `blocked-fixable` | `review-failed` / `fix-lane` | 560.1 | none | — | yes |
| [#15438](https://github.com/craigoley/remudero/pull/15438) | `W1-T10840` | `5dd7ab1ac0ce` | `blocked-fixable` | `review-failed` / `fix-lane` | 146.8 | none | — | yes |
| [#15444](https://github.com/craigoley/remudero/pull/15444) | unattributed | `3e622c29e8b8` | `blocked-fixable` | `own-red` / `fix-lane` | 102.9 | none | — | no |
| [#15472](https://github.com/craigoley/remudero/pull/15472) | `W1-T9801` | `b5e2bd476616` | `blocked-fixable` | `own-red` / `fix-lane` | 74.2 | none | — | yes |
| [#15477](https://github.com/craigoley/remudero/pull/15477) | `W1-T10866` | `023ba7f11786` | `blocked-fixable` | `own-red` / `fix-lane` | 110.6 | none | — | yes |
| [#15479](https://github.com/craigoley/remudero/pull/15479) | `W1-T9705` | `f6ee8df594b0` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 27.5 | none | — | yes |
| [#15483](https://github.com/craigoley/remudero/pull/15483) | `W1-T9733` | `f9277a2633b8` | `blocked-fixable` | `own-red` / `fix-lane` | 244.3 | none | — | yes |
| [#15488](https://github.com/craigoley/remudero/pull/15488) | `W1-T9732` | `47198c3587db` | `blocked-fixable` | `own-red` / `fix-lane` | 239.7 | none | — | yes |
| [#15493](https://github.com/craigoley/remudero/pull/15493) | `W1-T9713` | `1a12870cda80` | `blocked-fixable` | `own-red` / `fix-lane` | 101.8 | none | — | yes |
| [#15520](https://github.com/craigoley/remudero/pull/15520) | `W1-T10842` | `e5323f3fb077` | `blocked-fixable` | `own-red` / `fix-lane` | 75.0 | none | — | yes |
| [#15532](https://github.com/craigoley/remudero/pull/15532) | `W1-T10573` | `72ca8c9e685f` | `blocked-fixable` | `own-red` / `fix-lane` | 69.6 | none | — | no |

### December

| PR | Task | Head | Disposition | Blocker / owner | Age (min) | Added rung | Cap | Requeueable |
| --- | --- | --- | --- | --- | ---: | --- | --- | --- |
| [#21961](https://github.com/craigoley/remudero/pull/21961) | `W1-T16238` | `59fa884ffa50` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 355.0 | none | D* | yes |
| [#21998](https://github.com/craigoley/remudero/pull/21998) | `W1-T16296` | `205a8860f109` | `blocked-fixable` | `own-red` / `fix-lane` | 53.4 | none | — | yes |
| [#21998](https://github.com/craigoley/remudero/pull/21998) | `W1-T16296` | `7b77b178fd4c` | `blocked-fixable` † | `own-red` / `fix-lane` | 55.0 | none | — | yes |
| [#22009](https://github.com/craigoley/remudero/pull/22009) | `W1-T15539` | `e139eb09f85e` | `blocked-fixable` | `own-red` / `fix-lane` | 273.9 | none | — | yes |
| [#22010](https://github.com/craigoley/remudero/pull/22010) | `W1-T15536` | `961ae817f58d` | `refused-escalate` → early design hold | `escalated` / `NONE` | 503.7 | none | — | yes |
| [#22010](https://github.com/craigoley/remudero/pull/22010) | `W1-T15536` | `d1fb40e80cda` | `refused-escalate` → early design hold | `escalated` / `NONE` | 270.6 | none | — | yes |
| [#22010](https://github.com/craigoley/remudero/pull/22010) | `W1-T15536` | `f1e42f5918ad` | `blocked-fixable` / `wait` → `blocked-fixable` | `own-red` / `fix-lane` | 48.1 | none | — | yes |
| [#22013](https://github.com/craigoley/remudero/pull/22013) | `W1-T15571` | `0e0d5e4451fd` | `blocked-fixable` | `own-red` / `fix-lane` | 86.2 | none | — | yes |
| [#22013](https://github.com/craigoley/remudero/pull/22013) | `W1-T15571` | `66e50f4b11cd` | `blocked-fixable` | `own-red` / `fix-lane` | 395.8 | none | — | yes |
| [#22013](https://github.com/craigoley/remudero/pull/22013) | `W1-T15571` | `bb50524df6cc` | `blocked-fixable` | `own-red` / `fix-lane` | 281.5 | none | — | yes |
| [#22018](https://github.com/craigoley/remudero/pull/22018) | `W1-T15341` | `2644921eb4dc` | `blocked-fixable` / `refused-escalate` → `blocked-fixable` | `review-failed` / `fix-lane` | 381.8 | none | — | yes |
| [#22065](https://github.com/craigoley/remudero/pull/22065) | `W1-T16628` | `a5bed87bd69a` | `blocked-fixable` | `own-red` / `fix-lane` | 69.0 | none | — | yes |
| [#22065](https://github.com/craigoley/remudero/pull/22065) | `W1-T16628` | `af4abace89ab` | `blocked-fixable` † | `own-red` / `fix-lane` | 53.5 | none | — | yes |
| [#22073](https://github.com/craigoley/remudero/pull/22073) | `W1-T16226` | `f1ed1b2dca3c` | `blocked-fixable` | `review-failed` / `fix-lane` | 52.6 | none | — | no |
| [#22074](https://github.com/craigoley/remudero/pull/22074) | `W1-T15703` | `9365c8c35925` | `blocked-fixable` | `review-failed` / `fix-lane` | 46.5 | none | — | no |
| [#22075](https://github.com/craigoley/remudero/pull/22075) | `W1-T11164` | `8bf09a838145` | `blocked-fixable` | `review-failed` / `fix-lane` | 84.7 | none | — | no |
| [#22076](https://github.com/craigoley/remudero/pull/22076) | `W1-T14834` | `6bb3992cc6d3` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 12.6 | none | — | no |
| [#22088](https://github.com/craigoley/remudero/pull/22088) | `W1-T16629` | `f919e2787706` | `blocked-fixable` | `own-red` / `fix-lane` | 73.1 | none | — | yes |
| [#22093](https://github.com/craigoley/remudero/pull/22093) | `W1-T15795` | `1e4b5384bcac` | `refused-escalate` → early design hold | `escalated` / `NONE` | 22.7 | none | — | yes |
| [#22093](https://github.com/craigoley/remudero/pull/22093) | `W1-T15795` | `269e3f1ced33` | `blocked-fixable` † | `own-red` / `fix-lane` | 88.4 | none | — | yes |
| [#22093](https://github.com/craigoley/remudero/pull/22093) | `W1-T15795` | `a33b5b7a5ab3` | `refused-escalate` → early design hold | `escalated` / `NONE` | 48.4 | none | — | yes |
| [#22093](https://github.com/craigoley/remudero/pull/22093) | `W1-T15795` | `b140d8d6f104` | `blocked-fixable` | `own-red` / `fix-lane` | 79.9 | none | — | yes |
| [#22093](https://github.com/craigoley/remudero/pull/22093) | `W1-T15795` | `cbbec9f23759` | `refused-escalate` → early design hold | `escalated` / `NONE` | 16.5 | none | — | yes |
| [#22100](https://github.com/craigoley/remudero/pull/22100) | `W1-T16666` | `a28182646964` | `blocked-fixable` | `review-failed` / `fix-lane` | 68.9 | none | — | no |
| [#22106](https://github.com/craigoley/remudero/pull/22106) | `W1-T16367` | `7325d90ce6ca` | `blocked-fixable` | `own-red` / `fix-lane` | 54.1 | none | — | yes |
| [#22107](https://github.com/craigoley/remudero/pull/22107) | `W1-T16050` | `99db1526206a` | `blocked-fixable` | `own-red` / `fix-lane` | 48.7 | none | — | yes |
| [#22113](https://github.com/craigoley/remudero/pull/22113) | `W1-T13382` | `e7220126bca2` | `blocked-fixable` | `review-failed` / `fix-lane` | 62.6 | none | — | yes |
| [#22114](https://github.com/craigoley/remudero/pull/22114) | `W1-T16757` | `00c41b51affc` | `refused-escalate` → early design hold | `escalated` / `NONE` | 106.2 | none | — | no |
| [#22114](https://github.com/craigoley/remudero/pull/22114) | `W1-T16757` | `de2982b4d5e4` | `blocked-fixable` | `review-failed` / `fix-lane` | 99.2 | none | — | no |
| [#22133](https://github.com/craigoley/remudero/pull/22133) | `W1-T16794` | `1ba4180b9b12` | `blocked-fixable` / `wait` → `blocked-fixable` | `review-failed` / `fix-lane` | 48.3 | none | — | no |
| [#22135](https://github.com/craigoley/remudero/pull/22135) | `W1-T14053` | `0c0fe6547e07` | `refused-escalate` → early design hold | `escalated` / `NONE` | 184.0 | none | — | yes |
| [#22135](https://github.com/craigoley/remudero/pull/22135) | `W1-T14053` | `15ec85d73f49` | `refused-escalate` → early design hold | `escalated` / `NONE` | 175.1 | none | — | yes |
| [#22135](https://github.com/craigoley/remudero/pull/22135) | `W1-T14053` | `2790d3005a1e` | `refused-escalate` → early design hold | `escalated` / `NONE` | 172.3 | none | — | yes |
| [#22135](https://github.com/craigoley/remudero/pull/22135) | `W1-T14053` | `4264c972b6c2` | `blocked-fixable` | `own-red` / `fix-lane` | 107.8 | none | — | yes |
| [#22137](https://github.com/craigoley/remudero/pull/22137) | `W1-T12890` | `140d25916002` | `blocked-fixable` | `own-red` / `fix-lane` | 80.5 | none | — | yes |
| [#22137](https://github.com/craigoley/remudero/pull/22137) | `W1-T12890` | `48e2c6cde934` | `blocked-fixable` | `review-failed` / `fix-lane` | 95.9 | none | — | yes |
| [#22137](https://github.com/craigoley/remudero/pull/22137) | `W1-T12890` | `b1ef0c03c3be` | `blocked-fixable` | `own-red` / `fix-lane` | 104.4 | none | — | yes |
| [#22139](https://github.com/craigoley/remudero/pull/22139) | `W1-T13405` | `81836c0e41bd` | `blocked-fixable` | `own-red` / `fix-lane` | 47.2 | none | — | yes |
| [#22145](https://github.com/craigoley/remudero/pull/22145) | `W1-T13525` | `0c2d6f6de096` | `blocked-fixable` | `review-failed` / `fix-lane` | 122.2 | none | — | yes |
| [#22145](https://github.com/craigoley/remudero/pull/22145) | `W1-T13525` | `66c6c99aee6e` | `blocked-fixable` | `own-red` / `fix-lane` | 77.4 | none | — | yes |
| [#22145](https://github.com/craigoley/remudero/pull/22145) | `W1-T13525` | `7982b75b4b1f` | `blocked-fixable` | `own-red` / `fix-lane` | 62.0 | none | — | yes |
| [#22161](https://github.com/craigoley/remudero/pull/22161) | `W1-T13819` | `460dfe92d013` | `blocked-fixable` | `own-red` / `fix-lane` | 59.1 | none | — | yes |
| [#22191](https://github.com/craigoley/remudero/pull/22191) | `W1-T15743` | `b0e54d0c9dc5` | `blocked-fixable` | `own-red` / `fix-lane` | 46.9 | none | — | no |
| [#22202](https://github.com/craigoley/remudero/pull/22202) | `W1-T16861` | `1f08f28670e1` | `blocked-fixable` | `own-red` / `fix-lane` | 164.8 | none | — | no |
| [#22208](https://github.com/craigoley/remudero/pull/22208) | `W1-T16858` | `759c24e2f726` | `blocked-fixable` | `own-red` / `fix-lane` | 103.5 | none | — | no |
| [#22213](https://github.com/craigoley/remudero/pull/22213) | `W1-T14032` | `372c70d6b1ae` | `blocked-fixable` / `wait` → `blocked-fixable` † | `review-failed` / `fix-lane` | 189.3 | none | — | no |
| [#22213](https://github.com/craigoley/remudero/pull/22213) | `W1-T14032` | `dbbaf4310446` | `blocked-fixable` | `own-red` / `fix-lane` | 167.3 | none | — | no |
| [#22215](https://github.com/craigoley/remudero/pull/22215) | `W1-T15296` | `dc505be9e927` | `blocked-fixable` | `own-red` / `fix-lane` | 169.1 | none | — | yes |
| [#22223](https://github.com/craigoley/remudero/pull/22223) | `W1-T13418` | `6a3c0f46e8fa` | `blocked-fixable` | `review-failed` / `fix-lane` | 97.2 | none | — | no |
| [#22226](https://github.com/craigoley/remudero/pull/22226) | `W1-T16878` | `62cffd01d55c` | `blocked-fixable` | `own-red` / `fix-lane` | 58.4 | none | — | no |
| [#22226](https://github.com/craigoley/remudero/pull/22226) | `W1-T16878` | `8f2134e825a9` | `blocked-fixable` | `own-red` / `fix-lane` | 62.8 | none | — | no |
| [#22230](https://github.com/craigoley/remudero/pull/22230) | `W1-T16886` | `9b7f35ad2b48` | `blocked-fixable` | `own-red` / `fix-lane` | 55.2 | none | — | no |
| [#22233](https://github.com/craigoley/remudero/pull/22233) | unattributed | `039c4ca2e522` | `blocked-fixable` | `own-red` / `fix-lane` | 165.0 | none | — | no |
| [#22235](https://github.com/craigoley/remudero/pull/22235) | `W1-T15307` | `f27e08314330` | `blocked-fixable` | `own-red` / `fix-lane` | 150.8 | none | — | yes |
| [#22238](https://github.com/craigoley/remudero/pull/22238) | `W1-T16892` | `700b0b30e74a` | `blocked-fixable` | `own-red` / `fix-lane` | 94.4 | none | — | no |
| [#22250](https://github.com/craigoley/remudero/pull/22250) | `W1-T16903` | `346c83f6e058` | `blocked-fixable` / `wait` → `blocked-fixable` † | `own-red` / `fix-lane` | 116.5 | none | — | no |
| [#22250](https://github.com/craigoley/remudero/pull/22250) | `W1-T16903` | `c02f76a49a9e` | `blocked-fixable` | `own-red` / `fix-lane` | 46.4 | none | — | no |
| [#22250](https://github.com/craigoley/remudero/pull/22250) | `W1-T16903` | `f7cdb136e27a` | `blocked-fixable` / `wait` → `blocked-fixable` † | `own-red` / `fix-lane` | 126.7 | none | — | no |
| [#22253](https://github.com/craigoley/remudero/pull/22253) | `W1-T15364` | `f11a047b51e0` | `refused-escalate` → `conflicted` | `conflict` / `conflict-rebase` | 115.0 | none | — | yes |
| [#22258](https://github.com/craigoley/remudero/pull/22258) | `W1-T16908` | `78ac692bad08` | `blocked-fixable` | `own-red` / `fix-lane` | 58.8 | none | — | no |
| [#22258](https://github.com/craigoley/remudero/pull/22258) | `W1-T16908` | `bf5405ab3b2d` | `blocked-fixable` | `own-red` / `fix-lane` | 75.1 | none | — | no |
| [#22268](https://github.com/craigoley/remudero/pull/22268) | `W1-T15375` | `5ea23c7f858c` | `blocked-fixable` | `own-red` / `fix-lane` | 72.1 | none | — | yes |
| [#22271](https://github.com/craigoley/remudero/pull/22271) | `W1-T15719` | `456208618722` | `blocked-fixable` † | `own-red` / `fix-lane` | 63.6 | none | — | yes |
| [#22275](https://github.com/craigoley/remudero/pull/22275) | `W1-T16871` | `f347a405b56c` | `blocked-fixable` † | `own-red` / `fix-lane` | 56.5 | none | — | no |
| [#22278](https://github.com/craigoley/remudero/pull/22278) | `W1-T14359` | `ab2a543af651` | `blocked-fixable` | `own-red` / `fix-lane` | 49.9 | none | — | yes |
| [#22283](https://github.com/craigoley/remudero/pull/22283) | `W1-T14259` | `af3f5ecaaea2` | `refused-escalate` → early design hold | `escalated` / `NONE` | 423.4 | none | — | yes |
| [#22291](https://github.com/craigoley/remudero/pull/22291) | `W1-T14421` | `451a60b51bf5` | `refused-escalate` → early design hold | `escalated` / `NONE` | 300.4 | none | — | yes |
| [#22327](https://github.com/craigoley/remudero/pull/22327) | `W1-T16279` | `f772ea202508` | `blocked-fixable` | `own-red` / `fix-lane` | 48.1 | none | — | yes |
| [#22331](https://github.com/craigoley/remudero/pull/22331) | `W1-T16950` | `daae3caf74ef` | `blocked-fixable` / `refused-escalate` → `conflicted` | `conflict` / `conflict-rebase` | 89.9 | none | — | yes |
| [#22335](https://github.com/craigoley/remudero/pull/22335) | `W1-T16912` | `7fc0d842eb3c` | `blocked-fixable` | `own-red` / `fix-lane` | 62.7 | none | — | no |
| [#22358](https://github.com/craigoley/remudero/pull/22358) | `W1-T16614` | `06d9c72058ce` | `blocked-fixable` | `own-red` / `fix-lane` | 101.3 | none | — | yes |
| [#22413](https://github.com/craigoley/remudero/pull/22413) | `W1-T15051` | `28fa360d3cf2` | `blocked-fixable` | `review-failed` / `fix-lane` | 75.1 | none | — | yes |
| [#22422](https://github.com/craigoley/remudero/pull/22422) | `W1-T16493` | `807ba6a01942` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 71.7 | none | — | yes |
| [#22440](https://github.com/craigoley/remudero/pull/22440) | `PR-22440` | `ada22971d65b` | `blocked-fixable` | `own-red` / `fix-lane` | 57.7 | none | — | no |
| [#22457](https://github.com/craigoley/remudero/pull/22457) | `W1-T16523` | `d54b1d5cb0d8` | `refused-escalate` → `blocked-fixable` | `own-red` / `fix-lane` | 75.4 | none | — | yes |
| [#22470](https://github.com/craigoley/remudero/pull/22470) | `W1-T17061` | `0269b3c46717` | `blocked-fixable` † | `own-red` / `fix-lane` | 61.7 | none | — | no |
| [#22474](https://github.com/craigoley/remudero/pull/22474) | `W1-T15941` | `045bfee3f901` | `refused-escalate` → early design hold | `escalated` / `NONE` | 136.8 | none | — | yes |
| [#22476](https://github.com/craigoley/remudero/pull/22476) | `W1-T15718` | `666c14ed8a09` | `refused-escalate` → early design hold | `escalated` / `NONE` | 114.5 | none | — | yes |
| [#22574](https://github.com/craigoley/remudero/pull/22574) | `W1-T17106` | `e6e6792cf68f` | `blocked-fixable` | `review-failed` / `fix-lane` | 71.5 | none | — | no |
| [#22579](https://github.com/craigoley/remudero/pull/22579) | `main-repair-81bfe1c27603` | `a70ea41423e7` | `blocked-fixable` | `plan-proof-unrunnable` / `plan-repair` | 58.9 | none | — | yes |
| [#22584](https://github.com/craigoley/remudero/pull/22584) | `W1-T17149` | `f708d8ce372f` | `blocked-fixable` | `own-red` / `fix-lane` | 77.8 | none | — | no |
| [#22585](https://github.com/craigoley/remudero/pull/22585) | `W1-T17151` | `29d59dbe4236` | `refused-escalate` → early design hold | `escalated` / `NONE` | 54.6 | none | — | no |
| [#22585](https://github.com/craigoley/remudero/pull/22585) | `W1-T17151` | `9fe816b69a9b` | `blocked-fixable` | `own-red` / `fix-lane` | 57.3 | none | — | no |
| [#22589](https://github.com/craigoley/remudero/pull/22589) | `W1-T17155` | `3114a30fc048` | `blocked-fixable` | `own-red` / `fix-lane` | 93.0 | none | — | no |
| [#22601](https://github.com/craigoley/remudero/pull/22601) | `W1-T16720` | `cce18a045b75` | `blocked-fixable` | `own-red` / `fix-lane` | 55.6 | none | — | yes |
| [#22620](https://github.com/craigoley/remudero/pull/22620) | `W1-T14474` | `a6dcda567048` | `refused-escalate` → early design hold | `escalated` / `NONE` | 12.5 | none | — | yes |
| [#22620](https://github.com/craigoley/remudero/pull/22620) | `W1-T14474` | `af859f3ccece` | `refused-escalate` → early design hold | `escalated` / `NONE` | 14.1 | none | — | yes |
| [#22622](https://github.com/craigoley/remudero/pull/22622) | `W1-T14477` | `8f62724ca299` | `refused-escalate` → early design hold | `escalated` / `NONE` | 24.8 | none | — | yes |
| [#22622](https://github.com/craigoley/remudero/pull/22622) | `W1-T14477` | `d7dddaec2e01` | `refused-escalate` → early design hold | `escalated` / `NONE` | 8.0 | none | — | yes |
| [#22630](https://github.com/craigoley/remudero/pull/22630) | `W1-T17184` | `23f9000228ce` | `blocked-fixable` | `review-failed` / `fix-lane` | 56.3 | none | — | no |
| [#22641](https://github.com/craigoley/remudero/pull/22641) | `W1-T16832` | `2bca5abaea7b` | `blocked-fixable` / `refused-escalate` → early design hold | `review-failed` / `fix-lane` | 125.8 | none | — | yes |
| [#22646](https://github.com/craigoley/remudero/pull/22646) | `W1-T13942` | `2a6fcb3d7d83` | `blocked-fixable` | `own-red` / `fix-lane` | 110.0 | none | — | yes |

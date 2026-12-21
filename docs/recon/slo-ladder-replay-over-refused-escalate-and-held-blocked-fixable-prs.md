# SLO ladder replay over refused-escalate and held blocked-fixable PRs

Keep the W1-T5690 entry gate at `blocked-ambiguous`. Widening adds no ladder action across 533 PR/head pairs.

Across the two windows, both proposed dispositions add **zero refreshes, zero closes and
requeues, and zero digests**. Most of the added heads were already owned by the fix lane.
The December window has a real close-and-requeue on a held head, #22901. The existing
six-hour escalation route performed it, and the widened ordinary gate would still give
that head to the fix lane.

## Windows and evidence

Both windows use one read-only snapshot of the core ledger projection. Its source
checkpoints covered **478 gzip rotations, 0 plain rotations, and 1 live ledger file**.
No gzip checkpoint was partial. These are counts from the projection, which deduplicates
exact lines. The raw ledger directory is restricted in this checkout. The newest
timestamp per window comes from the projection's `seen` index, which includes rows
outside its retained `fact` table. The next disposition verifies that the projector
advanced beyond each cutoff. [Projector schema and ingestion](../../src/lib/ledger-projector.ts)

| UTC window, start inclusive and end exclusive | Disposition rows read in window | Newest ledger timestamp indexed inside window | First disposition after cutoff |
| --- | ---: | --- | --- |
| 2026-10-22T19:29:02Z to 2026-10-29T19:29:02Z | 25,443 | 2026-10-29T19:29:01.625Z | 2026-10-29T19:34:06.690Z |
| 2026-12-14T01:33:52.444Z to 2026-12-21T01:33:52.444Z | 28,612 | 2026-12-21T01:33:52.431Z | 2026-12-21T01:34:16.380Z |

The December cutoff is this dispatch's creation time. The original October recon read to
19:28:34Z with 714 gzip rotations, 0 plain rotations, and 1 live file. The October replay
uses the requested cutoff and the current projection's checkpoints. [October recon](https://github.com/craigoley/remudero/pull/15572)

## Replay method

1. Read `sweep.disposed` and terminal observations ordered by ledger timestamp and
   projection sequence. Seed the clock with up to 21 days before each window. Use one
   clock per PR and exact head. A switch between `blocked-fixable` and `refused-escalate`
   continues the episode. An explicit hold wait continues it, and a memory-admission
   wait can bridge two hold observations. A different disposition on that head or a
   terminal observation ends the episode. The December run also discards disposition
   observations after GitHub's recorded closure. Age is the longest observed span for the
   exact head in the window. Logged `blocker_age_ms` is used for the fixed-age control only.
2. Include each observed `refused-escalate` head and each head observed in
   `blocked-fixable` past the historical 45-minute `BLOCKER_SLO_MS`. Run the October
   selector from `8f587c4fe86d` and the December selector from
   `6627f1e68a674dc48b6ee8326dfcd069e1721360`. For December rung selection, use the
   poll's measured `slo_deadline_ms`. An unmeasured deadline stays unmeasured. The
   wider fixed-age roster includes heads below their measured deadline. There were
   369 December fixable polls past their recorded measured deadline on the same-head clock.
   [October selector](https://github.com/craigoley/remudero/blob/8f587c4fe86d2ca60776f7a1a25cc261f41463a2/src/lib/pr-blocker.ts#L185)
   [December selector](../../src/lib/pr-blocker.ts#L345)
3. Evaluate the rule disposition before the terminal design and stand-down rewrites.
   Recover the rule blocker from the required-CI or review reason, the exact-head
   conflict evidence, or the preceding observations at that head. The recorded clock
   class can differ from the rule blocker. For example, #14809's proof red was recorded
   as `plan-proof-unrunnable`, while the required-CI rule that reached the gate was
   `own-red`. #13673's held observation was conflicted and stayed in the conflict
   lane. December's early redesign return precedes the ordinary gate altogether.
   Keep the plan-filing and unspent-answer exclusions. This replay gives each added
   disposition the same opportunity to route a selected rung to the action handler.
   [Pre-hold predicates and clock](../../src/lib/sweep.ts#L31889)
   [Early redesign return](../../src/lib/sweep.ts#L31550)
   [Action routing](../../src/lib/sweep.ts#L35586)
4. Use receipts strictly before the poll. Match refresh by PR and main tip, digest
   by PR and head, and rebuild by task across heads. Check the two-rebuild lifetime
   cap and the one-rebuild-per-UTC-day cap. Neither was reached by an added rebuild
   decision. The deployed progress judge receives full history and can choose a digest.
   An action also requires its permitted sweep pass and a fresh `OPEN` read at the
   exact head. The replay follows the observed head trajectory.
   [Rung history](../../src/lib/strike-ladder.ts#L98)
   [Action availability and fresh-head guard](../../src/lib/sweep.ts#L30122)
5. Requeueability requires an attributed task, the fleet App as PR author, an acceptable
   head branch for that task, and a non-filing PR. October uses the saved GitHub author,
   branch and filing classifications joined by PR and exact head. December uses GitHub
   PR metadata and the changed paths between the exact head and its merge base against
   the observed main tip. The historical plan-only stand-downs are outside the ordinary
   gate even where the bare selector would accept their recorded blocker.
   [Saved October classifications](https://github.com/craigoley/remudero/blob/94d84315813632a61d1acf6ebae38460473c010f/docs/recon/slo-ladder-replay-over-refused-escalate-and-held-blocked-fixable-prs.md)
   [Branch predicate](../../src/lib/sweep.ts#L1109)
   [Changed-path predicate](../../src/lib/review.ts#L12525)

## Control and widened results

| Current-gate measurement | October recon | October replay | December replay |
| --- | ---: | ---: | ---: |
| Distinct `blocked-ambiguous` PRs with recorded age over 45 minutes | 6 | 6 | 4 |
| Ordinary SLO refreshes | 2 | 2 | 1 |
| Ordinary SLO digests | 0 | 0 | 0 |
| `sweep.strike_ladder.requeued` receipts, all routes | 0 | 0 | 1 |

The October control's six PRs were #13629, #14168, #14793, #14817, #14824 and #15034.
The operator recon counted **two `sweep.slo_rung` rows, both refresh**. The ordinary
ladder refreshed [#14793](https://github.com/craigoley/remudero/pull/14793) and
[#15034](https://github.com/craigoley/remudero/pull/15034) on October 28. The original
logger events are at 00:47:42.334Z and 07:58:04.699Z. The projected action receipts
are at 00:29:09.929Z and 07:35:03.733Z. The projection independently recovers both
PR/rung pairs in `sweep.disposed` at 00:47:45.889Z and 07:58:12.903Z. Both rows say
`slo rung refresh`. The logger writes `sweep.slo_rung` separately, so its exact event
timestamps come from the original recon. The bare selector requests refresh on seven
October control heads across the six PRs before action eligibility and deduplication. Two refreshes
executed. The October scan also recovers the recon's 24 refused-escalate and 132
blocked-fixable PRs over 45 minutes when grouped by recorded blocker age.
[October recon](https://github.com/craigoley/remudero/pull/15572)
[October logger and receipt writer](https://github.com/craigoley/remudero/blob/8f587c4fe86d2ca60776f7a1a25cc261f41463a2/src/lib/sweep.ts#L18665)

December's four fixed-age control PRs were #22250, #22253, #22837 and #22893. The
measured-deadline selector selects only [#22837](https://github.com/craigoley/remudero/pull/22837)
at `368eb800606a`. Its action receipt is at 12:43:44.934Z on December 19. The
disposition from that sweep says `slo rung refresh: other for 183 minutes (SLO 183)`,
with the underlying age past the measured deadline. GitHub records a merge on a newer
head at 15:29:07Z. The one December requeue belongs to the six-hour route below.

| Widened ordinary gate | October | December |
| --- | ---: | ---: |
| Added cohort, distinct PRs | 173 | 117 |
| Added cohort, distinct PR and head pairs | 334 | 199 |
| Pairs observed in refused-escalate | 86 | 42 |
| Pairs with a blocked-fixable observation past 45 minutes | 286 | 172 |
| Requeueable pairs | 211 | 165 |
| Added refreshes | 0 | 0 |
| Added closes and requeues | 0 | 0 |
| Added digests | 0 | 0 |
| Added decisions that hit a lifetime or UTC-day cap | 0 | 0 |
| Combined ordinary refreshes | 2 | 1 |
| Combined ordinary closes and requeues | 0 | 0 |
| Combined ordinary digests | 0 | 0 |

A head can appear in both disposition counts. The widened route would still only
refresh #14793, #15034 and #22837. There is no additional close whose wait or terminal
outcome can be attributed to widening. October's #15065 illustrates the limit. Its
review failure already belonged to the fix lane when a terminal design hold started
at 08:22 UTC on October 28. The operator closed it without merging on November 2 at
13:28:04Z, about **5d 5h 06m** later. Widening the gate would leave the underlying
review failure with its existing owner. [#15065](https://github.com/craigoley/remudero/pull/15065)

## What the existing December routes did

| PR and head | Existing route | Observed outcome and wait |
| --- | --- | --- |
| [#22799](https://github.com/craigoley/remudero/pull/22799) at `346fb46bff72` | The six-hour route's 07:21:44.480Z rebuild judgment on December 19 chose escalation and opened a digest. | The judgment came about 6h 24m after the workflow-scope stand-down. The PR moved to a new head. |
| [#22799](https://github.com/craigoley/remudero/pull/22799) at `b3605f98bda1` | The 14:34:51.197Z rebuild judgment chose escalation again and reused the digest. | The operator closed it without merging at 14:53:02Z, about 6h 22m after this head's stand-down. |
| [#22901](https://github.com/craigoley/remudero/pull/22901) at `dd62f32c8a9b` | The six-hour route's 10:42:36.904Z rebuild judgment on December 20 chose a different approach and requeued W1-T14796. | GitHub's timeline records the fleet App closing it without merging at 10:51:35Z, 7h 38m after the 03:13:44.604Z stand-down. The replacement PR #22941 was later closed. |

Both of #22799's heads and #22901 were held on `review-failed` before the rewrite.
For #22901 the selector still returns `none` after its measured deadline, since
`fix-lane` owns that blocker. The December receipt also puts a rebuild in the task's
same-day history for #22941. Its observations took no ordinary rebuild decision,
so the replay records the earlier receipt without counting it as a cap hit.
[Six-hour route](https://github.com/craigoley/remudero/pull/15620)
[Unanswered-escalation decision](../../src/lib/pr-blocker.ts#L367)
[#22901 timeline](https://api.github.com/repos/craigoley/remudero/issues/22901/timeline)
[#22941](https://github.com/craigoley/remudero/pull/22941)

The redesign gardener recorded **17 judgments, all refused**. Thirteen judgments
carried an exact held head, and the sweep logged seven distinct PR/head pairs with a
delivered redesign escalation marker. No redesign amendment landed in the window.
The gardener surfaced questions, while the separate escalation route provided one
digest and one actual rebuild in the same period.
[Redesign gardener](https://github.com/craigoley/remudero/pull/15621)

## Per-head results

F is a qualifying blocked-fixable observation, R is refused-escalate, and W is an
explicit wait in the same hold. After an arrow, the table gives the disposition that
reached the gate at the representative poll, or the route that returned before it.
On an early redesign or plan-only return the starred blocker is the observed blocker.
Age is in minutes. A zero-minute row can come from a single refused observation.
A dash in the cap column means neither backstop fired. A head abbreviated to 12
characters uniquely identifies its row within the PR. The selector was evaluated over
the eligible observations for the head. The displayed disposition, blocker and age
come from the longest qualifying observation.

### October 22–29

| PR | Task | Head | Disposition | Blocker / owner | Age (min) | Added rung | Cap hit | Requeueable |
| --- | --- | --- | --- | --- | ---: | --- | --- | --- |
| [#13629](https://github.com/craigoley/remudero/pull/13629) | unattributed | `10524cdd7815` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 9.9 | none | — | no |
| [#13631](https://github.com/craigoley/remudero/pull/13631) | `W1-T10333` | `c05db4f67260` | R → F | `review-failed` / `fix-lane` | 49.4 | none | — | yes |
| [#13649](https://github.com/craigoley/remudero/pull/13649) | `W1-T10283` | `3547e731f2b5` | F | `own-red` / `fix-lane` | 123.4 | none | — | no |
| [#13649](https://github.com/craigoley/remudero/pull/13649) | `W1-T10283` | `bf3486852d3d` | F | `own-red` / `fix-lane` | 114.9 | none | — | no |
| [#13651](https://github.com/craigoley/remudero/pull/13651) | `W1-T3829` | `cf5b1a0e4899` | F | `own-red` / `fix-lane` | 142.1 | none | — | yes |
| [#13651](https://github.com/craigoley/remudero/pull/13651) | `W1-T3829` | `eec3dc3cbab9` | F | `own-red` / `fix-lane` | 62.1 | none | — | yes |
| [#13652](https://github.com/craigoley/remudero/pull/13652) | `unfiled` | `4a69831d1cd6` | F | `own-red` / `fix-lane` | 173.2 | none | — | no |
| [#13657](https://github.com/craigoley/remudero/pull/13657) | `W1-T10141` | `99475de89591` | F | `own-red` / `fix-lane` | 48.4 | none | — | yes |
| [#13663](https://github.com/craigoley/remudero/pull/13663) | `unfiled` | `6ffad93e876d` | F | `own-red` / `fix-lane` | 172.5 | none | — | no |
| [#13668](https://github.com/craigoley/remudero/pull/13668) | `unfiled` | `946a72a7be23` | F | `own-red` / `fix-lane` | 201.8 | none | — | no |
| [#13669](https://github.com/craigoley/remudero/pull/13669) | `unfiled` | `148c41722b27` | F | `own-red` / `fix-lane` | 189.4 | none | — | no |
| [#13673](https://github.com/craigoley/remudero/pull/13673) | `main-repair-42b5ed52bcd1` | `f9bda5a0a424` | R → conflicted | `conflict` / `conflict-rebase` | 151.9 | none | — | yes |
| [#13735](https://github.com/craigoley/remudero/pull/13735) | unattributed | `711b8a31b30a` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 7.9 | none | — | no |
| [#13776](https://github.com/craigoley/remudero/pull/13776) | `W1-T9119` | `860bfb9940c0` | F | `own-red` / `fix-lane` | 51.4 | none | — | yes |
| [#13789](https://github.com/craigoley/remudero/pull/13789) | `W1-T10228` | `54e7ea38c107` | F | `own-red` / `fix-lane` | 54.6 | none | — | yes |
| [#13839](https://github.com/craigoley/remudero/pull/13839) | `unfiled` | `129c35e35d11` | F | `own-red` / `fix-lane` | 80.7 | none | — | no |
| [#13842](https://github.com/craigoley/remudero/pull/13842) | `W1-T10430` | `93517adbba84` | F | `own-red` / `fix-lane` | 91.3 | none | — | no |
| [#13845](https://github.com/craigoley/remudero/pull/13845) | `W1-T10287` | `710449a815a4` | F | `own-red` / `fix-lane` | 49.8 | none | — | no |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `129cfaf435be` | F | `review-failed` / `fix-lane` | 183.4 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `1313f0122b14` | F | `review-failed` / `fix-lane` | 71.4 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `266931201899` | F | `review-failed` / `fix-lane` | 189.2 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `7024ace5224c` | F | `review-failed` / `fix-lane` | 311.1 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `7ecddddd77f9` | R → F | `own-red` / `fix-lane` | 259.6 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `ab652246e254` | F | `own-red` / `fix-lane` | 89.1 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `dc14cef23f3d` | F | `review-failed` / `fix-lane` | 56.5 | none | — | yes |
| [#13851](https://github.com/craigoley/remudero/pull/13851) | `W1-T9337` | `e5ca749530fb` | F | `own-red` / `fix-lane` | 107.0 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `16248d4d9da4` | F | `review-failed` / `fix-lane` | 425.1 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `1f1d72ddffcf` | F | `review-failed` / `fix-lane` | 93.8 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `5ae657376957` | F | `review-failed` / `fix-lane` | 89.4 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `7f39702250f6` | F | `review-failed` / `fix-lane` | 358.1 | none | — | yes |
| [#13868](https://github.com/craigoley/remudero/pull/13868) | `W1-T9553` | `b3af8f7dbd52` | F | `own-red` / `fix-lane` | 167.7 | none | — | yes |
| [#13876](https://github.com/craigoley/remudero/pull/13876) | `W1-T8267` | `675e3c77a80a` | F | `own-red` / `fix-lane` | 49.9 | none | — | yes |
| [#13877](https://github.com/craigoley/remudero/pull/13877) | `W1-T9499` | `2f8dd2aadaaf` | F / R → F | `review-failed` / `fix-lane` | 147.9 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `01c23f57c961` | F | `review-failed` / `fix-lane` | 439.9 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `1bf7f813ff9c` | F | `own-red` / `fix-lane` | 285.0 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `5c23064748c7` | F | `own-red` / `fix-lane` | 46.6 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `dada4c15634e` | F | `review-failed` / `fix-lane` | 217.1 | none | — | yes |
| [#13895](https://github.com/craigoley/remudero/pull/13895) | `W1-T9339` | `dd9420a7a577` | F / R → F | `own-red` / `fix-lane` | 380.8 | none | — | yes |
| [#13907](https://github.com/craigoley/remudero/pull/13907) | `W1-T9031` | `5bc42cfad701` | F | `own-red` / `fix-lane` | 62.2 | none | — | yes |
| [#13907](https://github.com/craigoley/remudero/pull/13907) | `W1-T9031` | `82aa0f2e5c45` | F | `own-red` / `fix-lane` | 49.2 | none | — | yes |
| [#13909](https://github.com/craigoley/remudero/pull/13909) | `W1-T10507` | `94196849b65d` | F | `own-red` / `fix-lane` | 51.2 | none | — | yes |
| [#13910](https://github.com/craigoley/remudero/pull/13910) | `unfiled` | `2c727e9abda5` | F | `own-red` / `fix-lane` | 70.5 | none | — | no |
| [#13910](https://github.com/craigoley/remudero/pull/13910) | `unfiled` | `dc5d13d116b8` | F | `review-failed` / `fix-lane` | 65.2 | none | — | no |
| [#13913](https://github.com/craigoley/remudero/pull/13913) | `W1-T9545` | `b7cbce8e0820` | F | `review-failed` / `fix-lane` | 130.5 | none | — | yes |
| [#13919](https://github.com/craigoley/remudero/pull/13919) | `unfiled` | `87a4c308fb2f` | F | `own-red` / `fix-lane` | 65.4 | none | — | no |
| [#13920](https://github.com/craigoley/remudero/pull/13920) | `W1-T9585` | `e293545ceba5` | F | `own-red` / `fix-lane` | 349.6 | none | — | yes |
| [#13922](https://github.com/craigoley/remudero/pull/13922) | `unfiled` | `82ac03873eda` | F | `own-red` / `fix-lane` | 48.2 | none | — | no |
| [#13938](https://github.com/craigoley/remudero/pull/13938) | `W1-T10511` | `0b00870b5739` | F | `review-failed` / `fix-lane` | 128.5 | none | — | yes |
| [#13939](https://github.com/craigoley/remudero/pull/13939) | `W1-T9454` | `a8455410d76e` | F | `own-red` / `fix-lane` | 153.1 | none | — | yes |
| [#13945](https://github.com/craigoley/remudero/pull/13945) | `unfiled` | `f31afd04dfa1` | F | `review-failed` / `fix-lane` | 52.3 | none | — | no |
| [#13946](https://github.com/craigoley/remudero/pull/13946) | `W1-T10512` | `47f9c6907823` | F | `own-red` / `fix-lane` | 48.6 | none | — | yes |
| [#13952](https://github.com/craigoley/remudero/pull/13952) | `W1-T9578` | `189e996ca0f0` | F | `review-failed` / `fix-lane` | 213.8 | none | — | yes |
| [#13952](https://github.com/craigoley/remudero/pull/13952) | `W1-T9578` | `4abb445663e3` | F | `own-red` / `fix-lane` | 71.7 | none | — | yes |
| [#13952](https://github.com/craigoley/remudero/pull/13952) | `W1-T9578` | `54d1050996d5` | F | `own-red` / `fix-lane` | 79.5 | none | — | yes |
| [#13958](https://github.com/craigoley/remudero/pull/13958) | `W1-T9772` | `006d133b903a` | F / R → plan-only | `plan-proof-unrunnable*` / `NONE` | 88.9 | none | — | no |
| [#13958](https://github.com/craigoley/remudero/pull/13958) | `W1-T9772` | `226fecf39916` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 17.9 | none | — | no |
| [#13992](https://github.com/craigoley/remudero/pull/13992) | `unfiled` | `c073a05c9f44` | F | `own-red` / `fix-lane` | 46.2 | none | — | no |
| [#13992](https://github.com/craigoley/remudero/pull/13992) | `unfiled` | `c1536efde412` | F | `review-failed` / `fix-lane` | 122.7 | none | — | no |
| [#13992](https://github.com/craigoley/remudero/pull/13992) | `unfiled` | `eaefddb4f0bb` | F | `review-failed` / `fix-lane` | 69.6 | none | — | no |
| [#13996](https://github.com/craigoley/remudero/pull/13996) | `W1-T10558` | `03ced59c4ce7` | F | `review-failed` / `fix-lane` | 585.7 | none | — | no |
| [#13996](https://github.com/craigoley/remudero/pull/13996) | `W1-T10558` | `2739c776bd02` | F | `review-failed` / `fix-lane` | 79.7 | none | — | no |
| [#13996](https://github.com/craigoley/remudero/pull/13996) | `W1-T10558` | `c69aefa404ee` | F | `own-red` / `fix-lane` | 65.1 | none | — | no |
| [#14002](https://github.com/craigoley/remudero/pull/14002) | unattributed | `c9a8786957c7` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 12.9 | none | — | no |
| [#14003](https://github.com/craigoley/remudero/pull/14003) | `W1-T9918` | `ae055ba7bce4` | F | `review-failed` / `fix-lane` | 134.4 | none | — | yes |
| [#14003](https://github.com/craigoley/remudero/pull/14003) | `W1-T9918` | `f22dd324c90a` | F | `own-red` / `fix-lane` | 147.1 | none | — | yes |
| [#14004](https://github.com/craigoley/remudero/pull/14004) | `unfiled` | `5d6773e28662` | F | `own-red` / `fix-lane` | 184.6 | none | — | no |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `0dc6f808a95f` | F | `own-red` / `fix-lane` | 209.5 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `35ed8050c060` | F | `own-red` / `fix-lane` | 255.7 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `cc0a3902842b` | F | `own-red` / `fix-lane` | 64.4 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `d19244cf7b06` | F | `own-red` / `fix-lane` | 228.3 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `db8f2754fc63` | F | `own-red` / `fix-lane` | 265.1 | none | — | yes |
| [#14007](https://github.com/craigoley/remudero/pull/14007) | `W1-T9050` | `f4bdf691164a` | F | `own-red` / `fix-lane` | 171.8 | none | — | yes |
| [#14012](https://github.com/craigoley/remudero/pull/14012) | unattributed | `fd33bdf80ea4` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 0.0 | none | — | no |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `37887e7a390f` | F | `own-red` / `fix-lane` | 77.1 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `694a778b0dfc` | F | `own-red` / `fix-lane` | 103.1 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `6b1a9d502457` | F | `review-failed` / `fix-lane` | 88.5 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `724e8e9cf460` | F | `review-failed` / `fix-lane` | 53.9 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `f5493467950e` | F | `review-failed` / `fix-lane` | 273.1 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `f6f0f4ae7592` | F | `own-red` / `fix-lane` | 168.8 | none | — | yes |
| [#14013](https://github.com/craigoley/remudero/pull/14013) | `W1-T9049` | `fb0cfeee8fcf` | F | `own-red` / `fix-lane` | 255.0 | none | — | yes |
| [#14066](https://github.com/craigoley/remudero/pull/14066) | `W1-T10306` | `6258ed5d8ecf` | F | `own-red` / `fix-lane` | 55.4 | none | — | yes |
| [#14066](https://github.com/craigoley/remudero/pull/14066) | `W1-T10306` | `f87708fe680c` | F | `own-red` / `fix-lane` | 168.6 | none | — | yes |
| [#14074](https://github.com/craigoley/remudero/pull/14074) | unattributed | `97d48d2b9fee` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 0.0 | none | — | no |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | `56f26dbd3d4a` | F | `review-failed` / `fix-lane` | 134.0 | none | — | yes |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | `868b610564f4` | F / R → F | `review-failed` / `fix-lane` | 65.8 | none | — | yes |
| [#14131](https://github.com/craigoley/remudero/pull/14131) | `W1-T10602` | `e0663af480e1` | F | `own-red` / `fix-lane` | 173.8 | none | — | yes |
| [#14133](https://github.com/craigoley/remudero/pull/14133) | `W1-T5875` | `2e6ecb38a7be` | F | `own-red` / `fix-lane` | 61.5 | none | — | yes |
| [#14133](https://github.com/craigoley/remudero/pull/14133) | `W1-T5875` | `45f487f5da07` | F | `own-red` / `fix-lane` | 185.2 | none | — | yes |
| [#14160](https://github.com/craigoley/remudero/pull/14160) | unattributed | `e95a2742f8c7` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 39.0 | none | — | no |
| [#14173](https://github.com/craigoley/remudero/pull/14173) | `W1-T10576` | `2580a79db060` | F | `review-failed` / `fix-lane` | 46.9 | none | — | no |
| [#14173](https://github.com/craigoley/remudero/pull/14173) | `W1-T10576` | `521f8721c4ca` | F | `own-red` / `fix-lane` | 93.3 | none | — | no |
| [#14173](https://github.com/craigoley/remudero/pull/14173) | `W1-T10576` | `c11d42a04ea6` | F | `review-failed` / `fix-lane` | 47.8 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `00827de3e254` | F | `own-red` / `fix-lane` | 142.7 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `080422772829` | F | `review-failed` / `fix-lane` | 95.4 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `21c519d00063` | R → F | `own-red` / `fix-lane` | 48.6 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `5a92ec070ffb` | F | `own-red` / `fix-lane` | 149.9 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `af360fd53b71` | F | `review-failed` / `fix-lane` | 99.5 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `d175c661bc9c` | F / R → F | `own-red` / `fix-lane` | 419.0 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `d6a699fc5d78` | F | `review-failed` / `fix-lane` | 126.1 | none | — | no |
| [#14176](https://github.com/craigoley/remudero/pull/14176) | `W1-T10559` | `db550385af26` | F | `own-red` / `fix-lane` | 95.5 | none | — | no |
| [#14180](https://github.com/craigoley/remudero/pull/14180) | `W1-T10614` | `829d07642b93` | F | `own-red` / `fix-lane` | 53.4 | none | — | no |
| [#14195](https://github.com/craigoley/remudero/pull/14195) | `W1-T10431` | `243e14ee6b4a` | F | `review-failed` / `fix-lane` | 94.1 | none | — | no |
| [#14195](https://github.com/craigoley/remudero/pull/14195) | `W1-T10431` | `4f36a6b65ea1` | F | `review-failed` / `fix-lane` | 78.8 | none | — | no |
| [#14195](https://github.com/craigoley/remudero/pull/14195) | `W1-T10431` | `5c01a485db11` | F | `review-failed` / `fix-lane` | 388.4 | none | — | no |
| [#14196](https://github.com/craigoley/remudero/pull/14196) | `unfiled` | `544d07913965` | F | `own-red` / `fix-lane` | 69.0 | none | — | no |
| [#14196](https://github.com/craigoley/remudero/pull/14196) | `unfiled` | `6106f56ce207` | F | `own-red` / `fix-lane` | 289.5 | none | — | no |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | `84c5d791850c` | F | `own-red` / `fix-lane` | 90.7 | none | — | no |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | `85b74fbb27db` | F | `own-red` / `fix-lane` | 241.5 | none | — | no |
| [#14202](https://github.com/craigoley/remudero/pull/14202) | `W1-T10560` | `fc92158516f2` | F | `own-red` / `fix-lane` | 117.5 | none | — | no |
| [#14208](https://github.com/craigoley/remudero/pull/14208) | `W1-T10612` | `3fbd410d9c49` | F | `own-red` / `fix-lane` | 80.7 | none | — | no |
| [#14208](https://github.com/craigoley/remudero/pull/14208) | `W1-T10612` | `656eb82f836f` | F | `own-red` / `fix-lane` | 64.6 | none | — | no |
| [#14208](https://github.com/craigoley/remudero/pull/14208) | `W1-T10612` | `dc5cb0c40b0e` | F | `own-red` / `fix-lane` | 120.0 | none | — | no |
| [#14209](https://github.com/craigoley/remudero/pull/14209) | `unfiled` | `599841d21db1` | F | `own-red` / `fix-lane` | 141.0 | none | — | no |
| [#14209](https://github.com/craigoley/remudero/pull/14209) | `unfiled` | `f338fa20a1d5` | F | `own-red` / `fix-lane` | 227.5 | none | — | no |
| [#14214](https://github.com/craigoley/remudero/pull/14214) | unattributed | `3dc5dd10b54f` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 5.3 | none | — | no |
| [#14215](https://github.com/craigoley/remudero/pull/14215) | unattributed | `73efa43ce093` | F / R → plan-only | `plan-proof-unrunnable*` / `NONE` | 279.3 | none | — | no |
| [#14217](https://github.com/craigoley/remudero/pull/14217) | `unfiled` | `4ec1cb698140` | F | `own-red` / `fix-lane` | 62.7 | none | — | no |
| [#14217](https://github.com/craigoley/remudero/pull/14217) | `unfiled` | `ceb90ec37ddc` | F | `own-red` / `fix-lane` | 116.8 | none | — | no |
| [#14235](https://github.com/craigoley/remudero/pull/14235) | `unfiled` | `f82de3ce75c2` | F | `review-failed` / `fix-lane` | 96.4 | none | — | no |
| [#14247](https://github.com/craigoley/remudero/pull/14247) | `W1-T10267` | `a2ab0dd12b48` | F | `own-red` / `fix-lane` | 100.4 | none | — | yes |
| [#14247](https://github.com/craigoley/remudero/pull/14247) | `W1-T10267` | `e91037b757bd` | F | `review-failed` / `fix-lane` | 75.5 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `1f4c040078f4` | F | `review-failed` / `fix-lane` | 314.4 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `2a49de1f8062` | R → F | `own-red` / `fix-lane` | 89.1 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `6bd0c891adc1` | F | `own-red` / `fix-lane` | 194.0 | none | — | yes |
| [#14249](https://github.com/craigoley/remudero/pull/14249) | `W1-T10191` | `c7b2005681ce` | F | `own-red` / `fix-lane` | 86.6 | none | — | yes |
| [#14255](https://github.com/craigoley/remudero/pull/14255) | unattributed | `2c73e74d556d` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 0.0 | none | — | no |
| [#14271](https://github.com/craigoley/remudero/pull/14271) | `W1-T10398` | `4aa46b2f2f23` | F / R → F | `review-failed` / `fix-lane` | 76.0 | none | — | yes |
| [#14281](https://github.com/craigoley/remudero/pull/14281) | `unfiled` | `c88805f84ec3` | F | `own-red` / `fix-lane` | 70.8 | none | — | no |
| [#14284](https://github.com/craigoley/remudero/pull/14284) | `W1-T10339` | `0653e60331c3` | F | `own-red` / `fix-lane` | 57.2 | none | — | yes |
| [#14284](https://github.com/craigoley/remudero/pull/14284) | `W1-T10339` | `7d26978f006f` | F | `review-failed` / `fix-lane` | 216.6 | none | — | yes |
| [#14284](https://github.com/craigoley/remudero/pull/14284) | `W1-T10339` | `9a69c3ffe2b8` | F | `own-red` / `fix-lane` | 102.9 | none | — | yes |
| [#14287](https://github.com/craigoley/remudero/pull/14287) | `unfiled` | `72b147f6fc61` | F | `own-red` / `fix-lane` | 93.0 | none | — | no |
| [#14287](https://github.com/craigoley/remudero/pull/14287) | `unfiled` | `9069a5f97bcc` | F | `own-red` / `fix-lane` | 71.5 | none | — | no |
| [#14291](https://github.com/craigoley/remudero/pull/14291) | `unfiled` | `383faf1e58dc` | F | `review-failed` / `fix-lane` | 71.8 | none | — | no |
| [#14312](https://github.com/craigoley/remudero/pull/14312) | `W1-T10635` | `f06a32fedc10` | F | `own-red` / `fix-lane` | 72.4 | none | — | no |
| [#14314](https://github.com/craigoley/remudero/pull/14314) | `W1-T10407` | `0a96a2821d0d` | F | `own-red` / `fix-lane` | 68.5 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `4ae31aa67652` | F | `own-red` / `fix-lane` | 113.2 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `4fc7a477416f` | F / R → F | `review-failed` / `fix-lane` | 96.7 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `55c2167c82c3` | R → F | `review-failed` / `fix-lane` | 57.6 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `7ae2b8eba1fb` | F | `review-failed` / `fix-lane` | 123.6 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `895354f02b51` | R → F | `review-failed` / `fix-lane` | 34.0 | none | — | yes |
| [#14326](https://github.com/craigoley/remudero/pull/14326) | `W1-T9338` | `bd1bee9288e8` | F / R → F | `review-failed` / `fix-lane` | 320.1 | none | — | yes |
| [#14332](https://github.com/craigoley/remudero/pull/14332) | `W1-T10350` | `03a834818c21` | F | `review-failed` / `fix-lane` | 56.7 | none | — | yes |
| [#14332](https://github.com/craigoley/remudero/pull/14332) | `W1-T10350` | `61fc0b1ef6c3` | F | `own-red` / `fix-lane` | 71.5 | none | — | yes |
| [#14350](https://github.com/craigoley/remudero/pull/14350) | `unfiled` | `06755416c142` | F | `review-failed` / `fix-lane` | 55.2 | none | — | no |
| [#14350](https://github.com/craigoley/remudero/pull/14350) | `unfiled` | `3a00b1c0455c` | F | `own-red` / `fix-lane` | 74.0 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `50627e43bb5f` | F / R → F | `own-red` / `fix-lane` | 249.0 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `9dc839cd4b85` | F | `own-red` / `fix-lane` | 228.4 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `a718e54209c6` | F | `own-red` / `fix-lane` | 70.4 | none | — | no |
| [#14363](https://github.com/craigoley/remudero/pull/14363) | `W1-T10561` | `fa94f25e59aa` | F / R → F | `own-red` / `fix-lane` | 127.2 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `17489e47069d` | F | `review-failed` / `fix-lane` | 158.3 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `3cde39fb11d4` | F | `own-red` / `fix-lane` | 76.5 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `426c9aaff78d` | F / R → conflicted | `conflict` / `conflict-rebase` | 250.1 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `7af725ee56d1` | R → conflicted | `conflict` / `conflict-rebase` | 143.3 | none | — | no |
| [#14367](https://github.com/craigoley/remudero/pull/14367) | `W1-T10617` | `d0a5d8452e3a` | R → conflicted | `conflict` / `conflict-rebase` | 0.0 | none | — | no |
| [#14383](https://github.com/craigoley/remudero/pull/14383) | `W1-T10613` | `49229ce43ef2` | F | `own-red` / `fix-lane` | 83.6 | none | — | no |
| [#14391](https://github.com/craigoley/remudero/pull/14391) | unattributed | `314f5613df52` | F | `own-red` / `fix-lane` | 61.5 | none | — | no |
| [#14392](https://github.com/craigoley/remudero/pull/14392) | unattributed | `9c9e3193ae84` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 1.2 | none | — | no |
| [#14393](https://github.com/craigoley/remudero/pull/14393) | `W1-T10675` | `ef538a82a457` | F | `own-red` / `fix-lane` | 98.7 | none | — | no |
| [#14428](https://github.com/craigoley/remudero/pull/14428) | `W1-T10662` | `ad671808ec90` | F | `own-red` / `fix-lane` | 81.6 | none | — | no |
| [#14465](https://github.com/craigoley/remudero/pull/14465) | `W1-T10135` | `7b0bc7ec1c2c` | F | `own-red` / `fix-lane` | 49.8 | none | — | no |
| [#14465](https://github.com/craigoley/remudero/pull/14465) | `W1-T10135` | `adf8c2712af8` | F | `own-red` / `fix-lane` | 84.8 | none | — | no |
| [#14465](https://github.com/craigoley/remudero/pull/14465) | `W1-T10135` | `d2a850b14cd8` | F | `own-red` / `fix-lane` | 85.4 | none | — | no |
| [#14467](https://github.com/craigoley/remudero/pull/14467) | `W1-T10075` | `333178109671` | F | `own-red` / `fix-lane` | 240.0 | none | — | yes |
| [#14474](https://github.com/craigoley/remudero/pull/14474) | `unfiled` | `d9efa401bbec` | F | `own-red` / `fix-lane` | 94.0 | none | — | no |
| [#14495](https://github.com/craigoley/remudero/pull/14495) | `unfiled` | `51429a66add3` | F | `own-red` / `fix-lane` | 132.1 | none | — | no |
| [#14522](https://github.com/craigoley/remudero/pull/14522) | `unfiled` | `c35591b9c276` | F / R → F | `own-red` / `fix-lane` | 125.8 | none | — | no |
| [#14530](https://github.com/craigoley/remudero/pull/14530) | `unfiled` | `44f55be59c2b` | F / R → F | `review-failed` / `fix-lane` | 137.0 | none | — | no |
| [#14531](https://github.com/craigoley/remudero/pull/14531) | `W1-T10615` | `4cfb73ed7eb3` | F | `review-failed` / `fix-lane` | 62.8 | none | — | yes |
| [#14561](https://github.com/craigoley/remudero/pull/14561) | `unfiled` | `be4ee7be67d0` | F | `own-red` / `fix-lane` | 45.2 | none | — | no |
| [#14566](https://github.com/craigoley/remudero/pull/14566) | unattributed | `7042701d7ff8` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 0.0 | none | — | no |
| [#14567](https://github.com/craigoley/remudero/pull/14567) | `W1-T10411` | `27886fc9f50c` | F / R → F | `own-red` / `fix-lane` | 379.0 | none | — | yes |
| [#14579](https://github.com/craigoley/remudero/pull/14579) | `W1-T9950` | `498b2383d2b0` | F | `own-red` / `fix-lane` | 79.7 | none | — | yes |
| [#14579](https://github.com/craigoley/remudero/pull/14579) | `W1-T9950` | `710c0b1d8245` | F | `own-red` / `fix-lane` | 100.0 | none | — | yes |
| [#14579](https://github.com/craigoley/remudero/pull/14579) | `W1-T9950` | `f6c1d782c9db` | F | `own-red` / `fix-lane` | 48.7 | none | — | yes |
| [#14587](https://github.com/craigoley/remudero/pull/14587) | `unfiled` | `594bc82a9767` | F | `own-red` / `fix-lane` | 66.1 | none | — | no |
| [#14587](https://github.com/craigoley/remudero/pull/14587) | `unfiled` | `a5e95dac7a58` | R → F | `own-red` / `fix-lane` | 11.3 | none | — | no |
| [#14617](https://github.com/craigoley/remudero/pull/14617) | `W1-T9865` | `39cc3f69406c` | F | `own-red` / `fix-lane` | 79.5 | none | — | yes |
| [#14618](https://github.com/craigoley/remudero/pull/14618) | `W1-T10257` | `a041492065f0` | F | `own-red` / `fix-lane` | 104.7 | none | — | yes |
| [#14654](https://github.com/craigoley/remudero/pull/14654) | `W1-T9235` | `d0d290dea116` | R → F | `own-red` / `fix-lane` | 21.9 | none | — | yes |
| [#14658](https://github.com/craigoley/remudero/pull/14658) | `W1-T9940` | `cfedd8f0d959` | F | `own-red` / `fix-lane` | 155.0 | none | — | no |
| [#14683](https://github.com/craigoley/remudero/pull/14683) | `W1-T9754` | `12f7da7c9a92` | F | `review-failed` / `fix-lane` | 70.6 | none | — | yes |
| [#14683](https://github.com/craigoley/remudero/pull/14683) | `W1-T9754` | `774af50eb7bc` | F | `own-red` / `fix-lane` | 78.1 | none | — | yes |
| [#14691](https://github.com/craigoley/remudero/pull/14691) | `unfiled` | `3803eb7c4c21` | F / R → plan-only | `plan-proof-unrunnable*` / `NONE` | 100.7 | none | — | no |
| [#14729](https://github.com/craigoley/remudero/pull/14729) | `W1-T10789` | `6f5eb4942556` | R → F | `own-red` / `fix-lane` | 6.7 | none | — | no |
| [#14763](https://github.com/craigoley/remudero/pull/14763) | `W1-T10618` | `50628d6f807f` | R → F | `own-red` / `fix-lane` | 28.1 | none | — | no |
| [#14763](https://github.com/craigoley/remudero/pull/14763) | `W1-T10618` | `7ded8067cf27` | F | `own-red` / `fix-lane` | 64.9 | none | — | no |
| [#14778](https://github.com/craigoley/remudero/pull/14778) | `W1-T10772` | `8b42b243d6e2` | F | `own-red` / `fix-lane` | 46.2 | none | — | yes |
| [#14789](https://github.com/craigoley/remudero/pull/14789) | `W1-T9951` | `09af4eb4e950` | F | `own-red` / `fix-lane` | 85.8 | none | — | yes |
| [#14789](https://github.com/craigoley/remudero/pull/14789) | `W1-T9951` | `7e6747017010` | F | `own-red` / `fix-lane` | 91.0 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `0bcc230651b8` | F | `review-failed` / `fix-lane` | 80.9 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `11eca924e02a` | F | `review-failed` / `fix-lane` | 108.2 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `1260fa49996b` | F | `review-failed` / `fix-lane` | 189.4 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `201c16ae1aef` | F | `own-red` / `fix-lane` | 103.3 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `632bde3cbf1a` | R → F | `review-failed` / `fix-lane` | 17.0 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `730fa6d18ba4` | R → F | `review-failed` / `fix-lane` | 32.5 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `ccd2e06aa8f0` | F | `own-red` / `fix-lane` | 75.1 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `cf7bde8fb765` | F / R → F | `review-failed` / `fix-lane` | 76.4 | none | — | yes |
| [#14793](https://github.com/craigoley/remudero/pull/14793) | `W1-T9114` | `fc0588679ed7` | F | `own-red` / `fix-lane` | 92.4 | none | — | yes |
| [#14806](https://github.com/craigoley/remudero/pull/14806) | `W1-T10574` | `97256c84944d` | F | `review-failed` / `fix-lane` | 66.5 | none | — | yes |
| [#14809](https://github.com/craigoley/remudero/pull/14809) | `W1-T10797` | `008f13c21bad` | F / R → F | `own-red` / `fix-lane` | 275.5 | none | — | no |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `416250953ee7` | R → F | `own-red` / `fix-lane` | 10.2 | none | — | yes |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `8b2a5741cde4` | F | `own-red` / `fix-lane` | 87.4 | none | — | yes |
| [#14817](https://github.com/craigoley/remudero/pull/14817) | `W1-T9866` | `9bdb1b136582` | R → F | `own-red` / `fix-lane` | 29.6 | none | — | yes |
| [#14818](https://github.com/craigoley/remudero/pull/14818) | `unfiled` | `31bec469c785` | F | `own-red` / `fix-lane` | 73.5 | none | — | no |
| [#14832](https://github.com/craigoley/remudero/pull/14832) | `W1-T10752` | `69024a98693e` | F | `own-red` / `fix-lane` | 53.2 | none | — | yes |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | `a8cbe170dfa4` | R → F | `own-red` / `fix-lane` | 46.5 | none | — | yes |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | `c6bdc0b78dc4` | F | `review-failed` / `fix-lane` | 101.6 | none | — | yes |
| [#14850](https://github.com/craigoley/remudero/pull/14850) | `W1-T10372` | `d32c6bb859c8` | F | `own-red` / `fix-lane` | 133.5 | none | — | yes |
| [#14861](https://github.com/craigoley/remudero/pull/14861) | `W1-T10820` | `5c66113ea6d9` | F / R → F | `own-red` / `fix-lane` | 254.1 | none | — | yes |
| [#14861](https://github.com/craigoley/remudero/pull/14861) | `W1-T10820` | `d15ee7bb64fb` | F | `own-red` / `fix-lane` | 53.3 | none | — | yes |
| [#14862](https://github.com/craigoley/remudero/pull/14862) | `unfiled` | `38b9977c8969` | F | `own-red` / `fix-lane` | 102.2 | none | — | no |
| [#14874](https://github.com/craigoley/remudero/pull/14874) | unattributed | `6351cea38c45` | R → plan-only | `plan-proof-unrunnable*` / `NONE` | 186.5 | none | — | no |
| [#14897](https://github.com/craigoley/remudero/pull/14897) | `W1-T10750` | `178f3abec973` | F | `review-failed` / `fix-lane` | 72.9 | none | — | yes |
| [#14897](https://github.com/craigoley/remudero/pull/14897) | `W1-T10750` | `d2a74a49d6b8` | F / R → F | `own-red` / `fix-lane` | 75.3 | none | — | yes |
| [#14923](https://github.com/craigoley/remudero/pull/14923) | `W1-T10140` | `4766118038db` | R → F | `review-failed` / `fix-lane` | 27.5 | none | — | yes |
| [#14942](https://github.com/craigoley/remudero/pull/14942) | `unfiled` | `dd971eb4573f` | F | `own-red` / `fix-lane` | 61.8 | none | — | no |
| [#14957](https://github.com/craigoley/remudero/pull/14957) | `unfiled` | `31b5f511448c` | F | `own-red` / `fix-lane` | 79.5 | none | — | no |
| [#14962](https://github.com/craigoley/remudero/pull/14962) | unattributed | `28c2bacdfe7e` | F | `own-red` / `fix-lane` | 49.5 | none | — | no |
| [#14986](https://github.com/craigoley/remudero/pull/14986) | `W1-T10562` | `0ee2e1b7ceed` | F | `own-red` / `fix-lane` | 68.2 | none | — | no |
| [#14986](https://github.com/craigoley/remudero/pull/14986) | `W1-T10562` | `a2950f602e59` | F | `own-red` / `fix-lane` | 101.7 | none | — | no |
| [#14986](https://github.com/craigoley/remudero/pull/14986) | `W1-T10562` | `eb2679b5e73c` | F | `own-red` / `fix-lane` | 56.9 | none | — | no |
| [#15002](https://github.com/craigoley/remudero/pull/15002) | `W1-T10875` | `9e10daa44827` | F | `review-failed` / `fix-lane` | 69.5 | none | — | yes |
| [#15018](https://github.com/craigoley/remudero/pull/15018) | `unfiled` | `d51ecbca659d` | F | `review-failed` / `fix-lane` | 130.2 | none | — | no |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `12aaea0c6425` | F | `own-red` / `fix-lane` | 102.1 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `32f41334a314` | F | `review-failed` / `fix-lane` | 49.9 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `5f0f35f5454e` | F | `own-red` / `fix-lane` | 71.9 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `6530d415e3d4` | F / R → F | `own-red` / `fix-lane` | 192.0 | none | — | yes |
| [#15022](https://github.com/craigoley/remudero/pull/15022) | `W1-T10798` | `ad4560530647` | F | `review-failed` / `fix-lane` | 65.5 | none | — | yes |
| [#15027](https://github.com/craigoley/remudero/pull/15027) | `W1-T10843` | `d60d2898add3` | R → F | `review-failed` / `fix-lane` | 25.5 | none | — | yes |
| [#15034](https://github.com/craigoley/remudero/pull/15034) | `W1-T10666` | `25bdf6ae8a6d` | R → F | `review-failed` / `fix-lane` | 206.5 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `070c2b8b1ce8` | F | `own-red` / `fix-lane` | 85.0 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `9be99cd1cd12` | F | `own-red` / `fix-lane` | 46.7 | none | — | yes |
| [#15041](https://github.com/craigoley/remudero/pull/15041) | `W1-T10799` | `bc873a0b9ad2` | F | `review-failed` / `fix-lane` | 103.6 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `3638bc8c7012` | F / R → F | `own-red` / `fix-lane` | 92.0 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `7fd1ed0df19b` | F / R → F | `own-red` / `fix-lane` | 506.0 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `96b7fd4a5def` | F / R → F | `own-red` / `fix-lane` | 856.9 | none | — | yes |
| [#15046](https://github.com/craigoley/remudero/pull/15046) | `W1-T9867` | `98f7c7b712c1` | R → F | `own-red` / `fix-lane` | 112.4 | none | — | yes |
| [#15059](https://github.com/craigoley/remudero/pull/15059) | `W1-T10856` | `c7d1d100660e` | F | `review-failed` / `fix-lane` | 72.8 | none | — | yes |
| [#15065](https://github.com/craigoley/remudero/pull/15065) | `W1-T10781` | `7c6f773a757d` | F / R → F | `review-failed` / `fix-lane` | 1944.1 | none | — | yes |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | `067059e0d447` | F | `own-red` / `fix-lane` | 136.2 | none | — | yes |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | `97024f279cb2` | F | `own-red` / `fix-lane` | 161.5 | none | — | yes |
| [#15071](https://github.com/craigoley/remudero/pull/15071) | `W1-T10823` | `c20fa9247b95` | F | `own-red` / `fix-lane` | 71.0 | none | — | yes |
| [#15078](https://github.com/craigoley/remudero/pull/15078) | `W1-T10880` | `560be5a3a656` | F | `review-failed` / `fix-lane` | 1057.8 | none | — | no |
| [#15078](https://github.com/craigoley/remudero/pull/15078) | `W1-T10880` | `c10b221d86bd` | F | `own-red` / `fix-lane` | 1124.7 | none | — | no |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `5f3fd76866cf` | F | `review-failed` / `fix-lane` | 60.6 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `6416e8d28b90` | F | `review-failed` / `fix-lane` | 1029.7 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `7051d0a6a694` | R → F | `review-failed` / `fix-lane` | 32.7 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `7f479f03915e` | F | `own-red` / `fix-lane` | 92.8 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `b36be4da1527` | F | `review-failed` / `fix-lane` | 54.5 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `be8c81edcae3` | F | `review-failed` / `fix-lane` | 52.5 | none | — | yes |
| [#15108](https://github.com/craigoley/remudero/pull/15108) | `W1-T10822` | `e34e183ad0ec` | F | `own-red` / `fix-lane` | 49.3 | none | — | yes |
| [#15112](https://github.com/craigoley/remudero/pull/15112) | `W1-T5892` | `e760619300cb` | F | `own-red` / `fix-lane` | 71.8 | none | — | no |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `0ffcf83855de` | F | `review-failed` / `fix-lane` | 194.6 | none | — | yes |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `63aa54b2645a` | F | `own-red` / `fix-lane` | 108.4 | none | — | yes |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `66afff38acb8` | F | `review-failed` / `fix-lane` | 97.6 | none | — | yes |
| [#15129](https://github.com/craigoley/remudero/pull/15129) | `W1-T10896` | `984de6b1d95d` | R → F | `review-failed` / `fix-lane` | 18.9 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `335d023a1ffe` | F | `own-red` / `fix-lane` | 106.2 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `3ee01e90e30a` | F / R → F | `review-failed` / `fix-lane` | 170.2 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `79bad06c9402` | F | `own-red` / `fix-lane` | 94.0 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `c5580fc2c5fe` | F / R → F | `own-red` / `fix-lane` | 625.8 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `d23cec4bee3c` | F / R → F | `review-failed` / `fix-lane` | 529.8 | none | — | yes |
| [#15133](https://github.com/craigoley/remudero/pull/15133) | `W1-T10408` | `ec0ba0045bc3` | R → F | `review-failed` / `fix-lane` | 75.2 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `15c4e84d2194` | F | `own-red` / `fix-lane` | 72.6 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `50eb30cc1759` | F | `own-red` / `fix-lane` | 52.0 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `5818a137953e` | F / R → F | `own-red` / `fix-lane` | 691.2 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `a4f9e945e9c1` | F | `own-red` / `fix-lane` | 531.9 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `a97b83b797d9` | F | `own-red` / `fix-lane` | 74.0 | none | — | yes |
| [#15148](https://github.com/craigoley/remudero/pull/15148) | `W1-T10370` | `f30f39aabb55` | F | `review-failed` / `fix-lane` | 163.9 | none | — | yes |
| [#15158](https://github.com/craigoley/remudero/pull/15158) | `W1-T9515` | `a1987334fd5d` | F | `own-red` / `fix-lane` | 78.3 | none | — | yes |
| [#15158](https://github.com/craigoley/remudero/pull/15158) | `W1-T9515` | `f076c6ab1fea` | F | `own-red` / `fix-lane` | 126.2 | none | — | yes |
| [#15160](https://github.com/craigoley/remudero/pull/15160) | `W1-T10830` | `b8db47a7c434` | F | `own-red` / `fix-lane` | 78.3 | none | — | yes |
| [#15160](https://github.com/craigoley/remudero/pull/15160) | `W1-T10830` | `ff2aa6873d4e` | F | `own-red` / `fix-lane` | 91.4 | none | — | yes |
| [#15181](https://github.com/craigoley/remudero/pull/15181) | unattributed | `e207c8f1ebeb` | F | `own-red` / `fix-lane` | 109.9 | none | — | no |
| [#15183](https://github.com/craigoley/remudero/pull/15183) | `W1-T10885` | `4564285c44f0` | F / R → F | `review-failed` / `fix-lane` | 238.6 | none | — | no |
| [#15183](https://github.com/craigoley/remudero/pull/15183) | `W1-T10885` | `a42f4d467977` | F | `review-failed` / `fix-lane` | 73.0 | none | — | no |
| [#15186](https://github.com/craigoley/remudero/pull/15186) | `W1-T10382` | `3b00f93db140` | F | `review-failed` / `fix-lane` | 255.0 | none | — | yes |
| [#15189](https://github.com/craigoley/remudero/pull/15189) | `W1-T10897` | `ede736ab82fb` | F | `own-red` / `fix-lane` | 65.4 | none | — | yes |
| [#15232](https://github.com/craigoley/remudero/pull/15232) | `PR-15232` | `ddb9d87ca7da` | F | `review-failed` / `fix-lane` | 1455.9 | none | — | no |
| [#15245](https://github.com/craigoley/remudero/pull/15245) | `W1-T10620` | `56f296f7a8d8` | F | `own-red` / `fix-lane` | 101.7 | none | — | yes |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | `0e4612536aba` | F | `own-red` / `fix-lane` | 115.0 | none | — | no |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | `400bc53dfa10` | F | `own-red` / `fix-lane` | 87.8 | none | — | no |
| [#15268](https://github.com/craigoley/remudero/pull/15268) | `PR-15268` | `e2ded25c6866` | F | `own-red` / `fix-lane` | 1222.8 | none | — | no |
| [#15270](https://github.com/craigoley/remudero/pull/15270) | `W1-T10741` | `cec2e8cfab7d` | F | `review-failed` / `fix-lane` | 72.8 | none | — | yes |
| [#15274](https://github.com/craigoley/remudero/pull/15274) | `W1-T10838` | `bc24a5cb517f` | F | `own-red` / `fix-lane` | 96.2 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `0b74d5fc391e` | R → F | `own-red` / `fix-lane` | 29.7 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `68eca5f6f3d6` | F | `own-red` / `fix-lane` | 64.0 | none | — | yes |
| [#15285](https://github.com/craigoley/remudero/pull/15285) | `W1-T10925` | `98494019eb6b` | F | `review-failed` / `fix-lane` | 62.0 | none | — | yes |
| [#15291](https://github.com/craigoley/remudero/pull/15291) | `W1-T9516` | `f47475f81efa` | F / R → F | `review-failed` / `fix-lane` | 87.1 | none | — | yes |
| [#15312](https://github.com/craigoley/remudero/pull/15312) | `W1-T10462` | `9e31d828c6ff` | F | `own-red` / `fix-lane` | 115.9 | none | — | yes |
| [#15312](https://github.com/craigoley/remudero/pull/15312) | `W1-T10462` | `e9de1d337095` | R → F | `own-red` / `fix-lane` | 15.7 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `21028b98d175` | R → F | `own-red` / `fix-lane` | 53.0 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `6341e3395136` | R → F | `review-failed` / `fix-lane` | 170.0 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `915040e236a2` | F | `review-failed` / `fix-lane` | 145.2 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `a35d38801afe` | F / R → F | `review-failed` / `fix-lane` | 210.5 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `a42c2d3e7f83` | F / R → F | `own-red` / `fix-lane` | 120.0 | none | — | yes |
| [#15317](https://github.com/craigoley/remudero/pull/15317) | `W1-T10832` | `c1101bb9cb0a` | F | `review-failed` / `fix-lane` | 51.8 | none | — | yes |
| [#15322](https://github.com/craigoley/remudero/pull/15322) | `W1-T9814` | `7061f5c5c6fe` | F | `review-failed` / `fix-lane` | 49.8 | none | — | yes |
| [#15322](https://github.com/craigoley/remudero/pull/15322) | `W1-T9814` | `b0cb27f3e947` | F | `review-failed` / `fix-lane` | 170.5 | none | — | yes |
| [#15332](https://github.com/craigoley/remudero/pull/15332) | `W1-T9734` | `057fa48bcce6` | F | `review-failed` / `fix-lane` | 104.2 | none | — | yes |
| [#15332](https://github.com/craigoley/remudero/pull/15332) | `W1-T9734` | `83965be728d2` | R → F | `own-red` / `fix-lane` | 17.9 | none | — | yes |
| [#15332](https://github.com/craigoley/remudero/pull/15332) | `W1-T9734` | `bf736388b7b2` | F | `own-red` / `fix-lane` | 108.5 | none | — | yes |
| [#15335](https://github.com/craigoley/remudero/pull/15335) | `W1-T10935` | `6400aee75970` | F | `own-red` / `fix-lane` | 113.9 | none | — | no |
| [#15342](https://github.com/craigoley/remudero/pull/15342) | `W1-T10839` | `2183e109c3dc` | F | `review-failed` / `fix-lane` | 61.7 | none | — | yes |
| [#15342](https://github.com/craigoley/remudero/pull/15342) | `W1-T10839` | `a07aa529b429` | F / R → F | `own-red` / `fix-lane` | 98.7 | none | — | yes |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | `2199787271df` | F / R → F | `own-red` / `fix-lane` | 74.4 | none | — | yes |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | `571333506432` | F / R → F | `own-red` / `fix-lane` | 69.8 | none | — | yes |
| [#15345](https://github.com/craigoley/remudero/pull/15345) | `W1-T10865` | `682bbd855adc` | R → F | `review-failed` / `fix-lane` | 17.2 | none | — | yes |
| [#15368](https://github.com/craigoley/remudero/pull/15368) | `W1-T10961` | `c0f339b81f77` | F / R → F | `own-red` / `fix-lane` | 861.8 | none | — | yes |
| [#15380](https://github.com/craigoley/remudero/pull/15380) | `unfiled` | `74359b2a3d46` | F / R → F | `own-red` / `fix-lane` | 537.3 | none | — | no |
| [#15380](https://github.com/craigoley/remudero/pull/15380) | `unfiled` | `7b422bbbaada` | F | `own-red` / `fix-lane` | 125.0 | none | — | no |
| [#15382](https://github.com/craigoley/remudero/pull/15382) | `W1-T9911` | `71e5199ec67e` | F | `review-failed` / `fix-lane` | 84.9 | none | — | yes |
| [#15382](https://github.com/craigoley/remudero/pull/15382) | `W1-T9911` | `a39180bbeae5` | F | `review-failed` / `fix-lane` | 103.9 | none | — | yes |
| [#15382](https://github.com/craigoley/remudero/pull/15382) | `W1-T9911` | `c8fdbdc31b29` | F | `own-red` / `fix-lane` | 103.6 | none | — | yes |
| [#15384](https://github.com/craigoley/remudero/pull/15384) | `W1-T9735` | `912b96a3a65a` | R → conflicted | `conflict` / `conflict-rebase` | 0.0 | none | — | yes |
| [#15384](https://github.com/craigoley/remudero/pull/15384) | `W1-T9735` | `c9bbb2154f15` | F | `own-red` / `fix-lane` | 116.2 | none | — | yes |
| [#15396](https://github.com/craigoley/remudero/pull/15396) | `W1-T9815` | `22d768c5c912` | F | `own-red` / `fix-lane` | 165.1 | none | — | yes |
| [#15404](https://github.com/craigoley/remudero/pull/15404) | `W1-T10661` | `36227c92e034` | F | `own-red` / `fix-lane` | 52.4 | none | — | yes |
| [#15404](https://github.com/craigoley/remudero/pull/15404) | `W1-T10661` | `f4a25ce82040` | R → F | `review-failed` / `fix-lane` | 426.1 | none | — | yes |
| [#15419](https://github.com/craigoley/remudero/pull/15419) | `W1-T9966` | `77de72b0f78b` | R → F | `review-failed` / `fix-lane` | 519.8 | none | — | yes |
| [#15422](https://github.com/craigoley/remudero/pull/15422) | `W1-T10946` | `07f0a1b083e2` | F | `own-red` / `fix-lane` | 67.2 | none | — | yes |
| [#15422](https://github.com/craigoley/remudero/pull/15422) | `W1-T10946` | `cf01599059f0` | R → F | `review-failed` / `fix-lane` | 67.4 | none | — | yes |
| [#15423](https://github.com/craigoley/remudero/pull/15423) | `W1-T10841` | `376de3820514` | F | `own-red` / `fix-lane` | 54.4 | none | — | yes |
| [#15434](https://github.com/craigoley/remudero/pull/15434) | `W1-T10186` | `90977c311bcb` | F | `review-failed` / `fix-lane` | 560.1 | none | — | yes |
| [#15438](https://github.com/craigoley/remudero/pull/15438) | `W1-T10840` | `5dd7ab1ac0ce` | F | `review-failed` / `fix-lane` | 146.8 | none | — | yes |
| [#15444](https://github.com/craigoley/remudero/pull/15444) | `unfiled` | `3e622c29e8b8` | F | `own-red` / `fix-lane` | 102.9 | none | — | no |
| [#15472](https://github.com/craigoley/remudero/pull/15472) | `W1-T9801` | `b5e2bd476616` | F | `own-red` / `fix-lane` | 74.2 | none | — | yes |
| [#15477](https://github.com/craigoley/remudero/pull/15477) | `W1-T10866` | `023ba7f11786` | F | `own-red` / `fix-lane` | 110.6 | none | — | yes |
| [#15479](https://github.com/craigoley/remudero/pull/15479) | `W1-T9705` | `f6ee8df594b0` | R → F | `own-red` / `fix-lane` | 27.5 | none | — | yes |
| [#15483](https://github.com/craigoley/remudero/pull/15483) | `W1-T9733` | `f9277a2633b8` | F | `own-red` / `fix-lane` | 244.3 | none | — | yes |
| [#15488](https://github.com/craigoley/remudero/pull/15488) | `W1-T9732` | `47198c3587db` | F | `own-red` / `fix-lane` | 239.7 | none | — | yes |
| [#15493](https://github.com/craigoley/remudero/pull/15493) | `W1-T9713` | `1a12870cda80` | F | `own-red` / `fix-lane` | 101.8 | none | — | yes |
| [#15520](https://github.com/craigoley/remudero/pull/15520) | `W1-T10842` | `e5323f3fb077` | F | `own-red` / `fix-lane` | 75.0 | none | — | yes |
| [#15532](https://github.com/craigoley/remudero/pull/15532) | `W1-T10573` | `72ca8c9e685f` | F | `own-red` / `fix-lane` | 69.6 | none | — | no |

### December 14–21

| PR | Task | Head | Disposition | Blocker / owner | Age (min) | Added rung | Cap hit | Requeueable |
| --- | --- | --- | --- | --- | ---: | --- | --- | --- |
| [#22191](https://github.com/craigoley/remudero/pull/22191) | `W1-T15743` | `b0e54d0c9dc5` | F | `own-red` / `fix-lane` | 46.9 | none | — | no |
| [#22202](https://github.com/craigoley/remudero/pull/22202) | `W1-T16861` | `1f08f28670e1` | F | `own-red` / `fix-lane` | 164.8 | none | — | no |
| [#22208](https://github.com/craigoley/remudero/pull/22208) | `W1-T16858` | `759c24e2f726` | F | `own-red` / `fix-lane` | 103.5 | none | — | no |
| [#22213](https://github.com/craigoley/remudero/pull/22213) | `W1-T14032` | `372c70d6b1ae` | F / W → F | `review-failed` / `fix-lane` | 189.3 | none | — | no |
| [#22213](https://github.com/craigoley/remudero/pull/22213) | `W1-T14032` | `dbbaf4310446` | F | `own-red` / `fix-lane` | 167.3 | none | — | no |
| [#22215](https://github.com/craigoley/remudero/pull/22215) | `W1-T15296` | `dc505be9e927` | F | `own-red` / `fix-lane` | 169.1 | none | — | yes |
| [#22223](https://github.com/craigoley/remudero/pull/22223) | `W1-T13418` | `6a3c0f46e8fa` | F | `review-failed` / `fix-lane` | 97.2 | none | — | no |
| [#22226](https://github.com/craigoley/remudero/pull/22226) | `W1-T16878` | `62cffd01d55c` | F | `own-red` / `fix-lane` | 58.4 | none | — | no |
| [#22226](https://github.com/craigoley/remudero/pull/22226) | `W1-T16878` | `8f2134e825a9` | F | `own-red` / `fix-lane` | 62.8 | none | — | no |
| [#22230](https://github.com/craigoley/remudero/pull/22230) | `W1-T16886` | `9b7f35ad2b48` | F | `own-red` / `fix-lane` | 55.2 | none | — | no |
| [#22233](https://github.com/craigoley/remudero/pull/22233) | unattributed | `039c4ca2e522` | F | `own-red` / `fix-lane` | 165.0 | none | — | no |
| [#22235](https://github.com/craigoley/remudero/pull/22235) | `W1-T15307` | `f27e08314330` | F | `own-red` / `fix-lane` | 150.8 | none | — | yes |
| [#22238](https://github.com/craigoley/remudero/pull/22238) | `W1-T16892` | `700b0b30e74a` | F | `own-red` / `fix-lane` | 94.4 | none | — | no |
| [#22250](https://github.com/craigoley/remudero/pull/22250) | `W1-T16903` | `346c83f6e058` | F / W → F | `own-red` / `fix-lane` | 116.5 | none | — | no |
| [#22250](https://github.com/craigoley/remudero/pull/22250) | `W1-T16903` | `c02f76a49a9e` | F | `own-red` / `fix-lane` | 46.4 | none | — | no |
| [#22250](https://github.com/craigoley/remudero/pull/22250) | `W1-T16903` | `f7cdb136e27a` | F / W → F | `own-red` / `fix-lane` | 126.7 | none | — | no |
| [#22253](https://github.com/craigoley/remudero/pull/22253) | `W1-T15364` | `f11a047b51e0` | R → conflicted | `conflict` / `conflict-rebase` | 115.0 | none | — | yes |
| [#22258](https://github.com/craigoley/remudero/pull/22258) | `W1-T16908` | `78ac692bad08` | F | `review-failed` / `fix-lane` | 85.8 | none | — | no |
| [#22258](https://github.com/craigoley/remudero/pull/22258) | `W1-T16908` | `bf5405ab3b2d` | F | `own-red` / `fix-lane` | 75.1 | none | — | no |
| [#22268](https://github.com/craigoley/remudero/pull/22268) | `W1-T15375` | `5ea23c7f858c` | F | `own-red` / `fix-lane` | 72.1 | none | — | yes |
| [#22271](https://github.com/craigoley/remudero/pull/22271) | `W1-T15719` | `456208618722` | F | `own-red` / `fix-lane` | 63.6 | none | — | yes |
| [#22275](https://github.com/craigoley/remudero/pull/22275) | `W1-T16871` | `f347a405b56c` | F | `own-red` / `fix-lane` | 56.5 | none | — | no |
| [#22278](https://github.com/craigoley/remudero/pull/22278) | `W1-T14359` | `ab2a543af651` | F | `own-red` / `fix-lane` | 49.9 | none | — | yes |
| [#22283](https://github.com/craigoley/remudero/pull/22283) | `W1-T14259` | `af3f5ecaaea2` | R → early redesign | `escalated*` / `NONE` | 423.4 | none | — | yes |
| [#22291](https://github.com/craigoley/remudero/pull/22291) | `W1-T14421` | `451a60b51bf5` | R → early redesign | `review-failed` / `fix-lane` | 312.6 | none | — | yes |
| [#22327](https://github.com/craigoley/remudero/pull/22327) | `W1-T16279` | `f772ea202508` | F | `own-red` / `fix-lane` | 48.1 | none | — | yes |
| [#22331](https://github.com/craigoley/remudero/pull/22331) | `W1-T16950` | `daae3caf74ef` | F / R → conflicted | `conflict` / `conflict-rebase` | 89.9 | none | — | yes |
| [#22335](https://github.com/craigoley/remudero/pull/22335) | `W1-T16912` | `7fc0d842eb3c` | F | `own-red` / `fix-lane` | 62.7 | none | — | no |
| [#22358](https://github.com/craigoley/remudero/pull/22358) | `W1-T16614` | `06d9c72058ce` | F | `own-red` / `fix-lane` | 101.3 | none | — | yes |
| [#22413](https://github.com/craigoley/remudero/pull/22413) | `W1-T15051` | `28fa360d3cf2` | F | `review-failed` / `fix-lane` | 75.1 | none | — | yes |
| [#22422](https://github.com/craigoley/remudero/pull/22422) | `W1-T16493` | `807ba6a01942` | R → F | `own-red` / `fix-lane` | 71.7 | none | — | yes |
| [#22440](https://github.com/craigoley/remudero/pull/22440) | `PR-22440` | `ada22971d65b` | F | `own-red` / `fix-lane` | 57.7 | none | — | no |
| [#22457](https://github.com/craigoley/remudero/pull/22457) | `W1-T16523` | `d54b1d5cb0d8` | R → F | `own-red` / `fix-lane` | 75.4 | none | — | yes |
| [#22470](https://github.com/craigoley/remudero/pull/22470) | `W1-T17061` | `0269b3c46717` | F | `own-red` / `fix-lane` | 61.7 | none | — | no |
| [#22474](https://github.com/craigoley/remudero/pull/22474) | `W1-T15941` | `045bfee3f901` | R → early redesign | `escalated*` / `NONE` | 136.8 | none | — | yes |
| [#22476](https://github.com/craigoley/remudero/pull/22476) | `W1-T15718` | `666c14ed8a09` | R → early redesign | `review-failed` / `fix-lane` | 147.2 | none | — | yes |
| [#22574](https://github.com/craigoley/remudero/pull/22574) | `W1-T17106` | `e6e6792cf68f` | F | `review-failed` / `fix-lane` | 71.5 | none | — | no |
| [#22579](https://github.com/craigoley/remudero/pull/22579) | `main-repair-81bfe1c27603` | `a70ea41423e7` | F | `own-red` / `fix-lane` | 89.5 | none | — | yes |
| [#22584](https://github.com/craigoley/remudero/pull/22584) | `W1-T17149` | `f708d8ce372f` | F | `own-red` / `fix-lane` | 77.8 | none | — | no |
| [#22585](https://github.com/craigoley/remudero/pull/22585) | `W1-T17151` | `29d59dbe4236` | F / R → F | `own-red` / `fix-lane` | 54.6 | none | — | no |
| [#22585](https://github.com/craigoley/remudero/pull/22585) | `W1-T17151` | `9fe816b69a9b` | F | `own-red` / `fix-lane` | 71.4 | none | — | no |
| [#22589](https://github.com/craigoley/remudero/pull/22589) | `W1-T17155` | `3114a30fc048` | F | `own-red` / `fix-lane` | 93.0 | none | — | no |
| [#22601](https://github.com/craigoley/remudero/pull/22601) | `W1-T16720` | `cce18a045b75` | F | `own-red` / `fix-lane` | 55.6 | none | — | yes |
| [#22620](https://github.com/craigoley/remudero/pull/22620) | `W1-T14474` | `a6dcda567048` | R → early redesign | `escalated*` / `NONE` | 12.5 | none | — | yes |
| [#22620](https://github.com/craigoley/remudero/pull/22620) | `W1-T14474` | `af859f3ccece` | R → early redesign | `escalated*` / `NONE` | 14.1 | none | — | yes |
| [#22622](https://github.com/craigoley/remudero/pull/22622) | `W1-T14477` | `8f62724ca299` | R → early redesign | `escalated*` / `NONE` | 24.8 | none | — | yes |
| [#22622](https://github.com/craigoley/remudero/pull/22622) | `W1-T14477` | `d7dddaec2e01` | R → early redesign | `review-failed` / `fix-lane` | 11.7 | none | — | yes |
| [#22630](https://github.com/craigoley/remudero/pull/22630) | `W1-T17184` | `23f9000228ce` | F | `review-failed` / `fix-lane` | 56.3 | none | — | no |
| [#22641](https://github.com/craigoley/remudero/pull/22641) | `W1-T16832` | `2bca5abaea7b` | R → early redesign | `review-failed` / `fix-lane` | 376.1 | none | — | yes |
| [#22646](https://github.com/craigoley/remudero/pull/22646) | `W1-T13942` | `2a6fcb3d7d83` | F | `own-red` / `fix-lane` | 110.0 | none | — | yes |
| [#22646](https://github.com/craigoley/remudero/pull/22646) | `W1-T13942` | `924c0e14aaa2` | F | `own-red` / `fix-lane` | 128.2 | none | — | yes |
| [#22658](https://github.com/craigoley/remudero/pull/22658) | `W1-T16664` | `0c6c02832f53` | F | `own-red` / `fix-lane` | 77.5 | none | — | yes |
| [#22658](https://github.com/craigoley/remudero/pull/22658) | `W1-T16664` | `d8f0d2ea1113` | F / R → F | `own-red` / `fix-lane` | 119.0 | none | — | yes |
| [#22660](https://github.com/craigoley/remudero/pull/22660) | `W1-T17222` | `d7be03a4c76e` | F | `review-failed` / `fix-lane` | 45.4 | none | — | no |
| [#22668](https://github.com/craigoley/remudero/pull/22668) | `W1-T16432` | `9b69b7ba199b` | F | `own-red` / `fix-lane` | 162.4 | none | — | yes |
| [#22685](https://github.com/craigoley/remudero/pull/22685) | `W1-T16343` | `94d4a690a406` | F | `own-red` / `fix-lane` | 109.3 | none | — | yes |
| [#22686](https://github.com/craigoley/remudero/pull/22686) | unattributed | `4172bf2301c6` | R → F | `review-failed` / `fix-lane` | 270.7 | none | — | no |
| [#22687](https://github.com/craigoley/remudero/pull/22687) | `W1-T16345` | `5ba2bfc84023` | F | `review-failed` / `fix-lane` | 187.3 | none | — | yes |
| [#22690](https://github.com/craigoley/remudero/pull/22690) | `W1-T14361` | `afc47b582446` | F | `own-red` / `fix-lane` | 161.3 | none | — | yes |
| [#22693](https://github.com/craigoley/remudero/pull/22693) | `W1-T17261` | `721d63eac1c2` | F | `own-red` / `fix-lane` | 65.8 | none | — | no |
| [#22697](https://github.com/craigoley/remudero/pull/22697) | `W1-T17241` | `b224ee3e2a4d` | F | `own-red` / `fix-lane` | 50.0 | none | — | no |
| [#22702](https://github.com/craigoley/remudero/pull/22702) | `W1-T17164` | `25b0429b281e` | F | `own-red` / `fix-lane` | 68.3 | none | — | yes |
| [#22702](https://github.com/craigoley/remudero/pull/22702) | `W1-T17164` | `7c0709e0f8f8` | F | `own-red` / `fix-lane` | 86.5 | none | — | yes |
| [#22702](https://github.com/craigoley/remudero/pull/22702) | `W1-T17164` | `dadd531d2c71` | R → early redesign | `review-failed` / `fix-lane` | 275.9 | none | — | yes |
| [#22705](https://github.com/craigoley/remudero/pull/22705) | `W1-T14196` | `3a072ee392fd` | F / W → F | `own-red` / `fix-lane` | 418.0 | none | — | yes |
| [#22705](https://github.com/craigoley/remudero/pull/22705) | `W1-T14196` | `5a4d5ed9a199` | F | `own-red` / `fix-lane` | 262.3 | none | — | yes |
| [#22705](https://github.com/craigoley/remudero/pull/22705) | `W1-T14196` | `68d94bde1def` | F / W → F | `own-red` / `fix-lane` | 140.1 | none | — | yes |
| [#22705](https://github.com/craigoley/remudero/pull/22705) | `W1-T14196` | `6e6a22a0dec2` | F | `own-red` / `fix-lane` | 122.8 | none | — | yes |
| [#22710](https://github.com/craigoley/remudero/pull/22710) | `W1-T17049` | `245bceeab4a9` | R → early redesign | `own-red` / `fix-lane` | 543.4 | none | — | yes |
| [#22710](https://github.com/craigoley/remudero/pull/22710) | `W1-T17049` | `62e65b456a5f` | F | `own-red` / `fix-lane` | 56.2 | none | — | yes |
| [#22710](https://github.com/craigoley/remudero/pull/22710) | `W1-T17049` | `da445b9e08d1` | F | `own-red` / `fix-lane` | 123.2 | none | — | yes |
| [#22710](https://github.com/craigoley/remudero/pull/22710) | `W1-T17049` | `db7105580516` | F | `own-red` / `fix-lane` | 87.0 | none | — | yes |
| [#22711](https://github.com/craigoley/remudero/pull/22711) | `W1-T14202` | `f58b97f556d5` | F | `own-red` / `fix-lane` | 254.7 | none | — | yes |
| [#22716](https://github.com/craigoley/remudero/pull/22716) | `W1-T16698` | `2b505ea1b7e8` | F | `review-failed` / `fix-lane` | 54.9 | none | — | yes |
| [#22716](https://github.com/craigoley/remudero/pull/22716) | `W1-T16698` | `64d54d72a09b` | F | `own-red` / `fix-lane` | 155.5 | none | — | yes |
| [#22718](https://github.com/craigoley/remudero/pull/22718) | `W1-T16844` | `36dff3e18902` | F | `own-red` / `fix-lane` | 116.9 | none | — | yes |
| [#22718](https://github.com/craigoley/remudero/pull/22718) | `W1-T16844` | `ab7e68d9dca1` | F | `review-failed` / `fix-lane` | 158.0 | none | — | yes |
| [#22722](https://github.com/craigoley/remudero/pull/22722) | `W1-T16846` | `e213e83067b5` | F | `own-red` / `fix-lane` | 158.0 | none | — | yes |
| [#22722](https://github.com/craigoley/remudero/pull/22722) | `W1-T16846` | `e5d151cb5a02` | F / R → early redesign | `review-failed` / `fix-lane` | 554.7 | none | — | yes |
| [#22723](https://github.com/craigoley/remudero/pull/22723) | `W1-T16843` | `10884bb29823` | F | `own-red` / `fix-lane` | 74.5 | none | — | yes |
| [#22723](https://github.com/craigoley/remudero/pull/22723) | `W1-T16843` | `48b95550c41d` | F | `review-failed` / `fix-lane` | 114.1 | none | — | yes |
| [#22723](https://github.com/craigoley/remudero/pull/22723) | `W1-T16843` | `6c07245de1a5` | F | `own-red` / `fix-lane` | 72.7 | none | — | yes |
| [#22723](https://github.com/craigoley/remudero/pull/22723) | `W1-T16843` | `7bdc75ffb85b` | F | `own-red` / `fix-lane` | 99.4 | none | — | yes |
| [#22723](https://github.com/craigoley/remudero/pull/22723) | `W1-T16843` | `9db327822c15` | F | `own-red` / `fix-lane` | 82.4 | none | — | yes |
| [#22723](https://github.com/craigoley/remudero/pull/22723) | `W1-T16843` | `ad14fa1688ed` | F | `own-red` / `fix-lane` | 87.4 | none | — | yes |
| [#22724](https://github.com/craigoley/remudero/pull/22724) | `unfiled` | `43b6bb513e38` | R → F | `review-failed` / `fix-lane` | 5.6 | none | — | no |
| [#22730](https://github.com/craigoley/remudero/pull/22730) | `W1-T16840` | `122d2aa1f405` | F | `review-failed` / `fix-lane` | 48.4 | none | — | yes |
| [#22730](https://github.com/craigoley/remudero/pull/22730) | `W1-T16840` | `aefc7644ad83` | R → early redesign | `escalated*` / `NONE` | 222.1 | none | — | yes |
| [#22730](https://github.com/craigoley/remudero/pull/22730) | `W1-T16840` | `b1cde5564880` | F / W → F | `review-failed` / `fix-lane` | 80.0 | none | — | yes |
| [#22730](https://github.com/craigoley/remudero/pull/22730) | `W1-T16840` | `efa62bf527f6` | F | `own-red` / `fix-lane` | 69.8 | none | — | yes |
| [#22733](https://github.com/craigoley/remudero/pull/22733) | `W1-T16795` | `1b92317354e1` | F | `own-red` / `fix-lane` | 59.8 | none | — | yes |
| [#22733](https://github.com/craigoley/remudero/pull/22733) | `W1-T16795` | `7ed6f91b4cbf` | F | `review-failed` / `fix-lane` | 292.5 | none | — | yes |
| [#22743](https://github.com/craigoley/remudero/pull/22743) | `W1-T16419` | `df365334875f` | F | `own-red` / `fix-lane` | 509.3 | none | — | yes |
| [#22743](https://github.com/craigoley/remudero/pull/22743) | `W1-T16419` | `ef6886f78435` | F | `own-red` / `fix-lane` | 79.6 | none | — | yes |
| [#22746](https://github.com/craigoley/remudero/pull/22746) | `W1-T17030` | `a32a4ff73619` | F | `review-failed` / `fix-lane` | 144.2 | none | — | yes |
| [#22758](https://github.com/craigoley/remudero/pull/22758) | `W1-T15613` | `0d6c6531e44b` | F | `own-red` / `fix-lane` | 68.2 | none | — | yes |
| [#22759](https://github.com/craigoley/remudero/pull/22759) | `W1-T16445` | `0399041fde05` | F | `own-red` / `fix-lane` | 122.7 | none | — | yes |
| [#22764](https://github.com/craigoley/remudero/pull/22764) | `W1-T14478` | `e87e03e28751` | F | `own-red` / `fix-lane` | 207.8 | none | — | yes |
| [#22765](https://github.com/craigoley/remudero/pull/22765) | `W1-T14462` | `974f6ed70547` | F | `own-red` / `fix-lane` | 180.0 | none | — | yes |
| [#22766](https://github.com/craigoley/remudero/pull/22766) | `W1-T14449` | `1a0381ae5a41` | F | `own-red` / `fix-lane` | 462.9 | none | — | yes |
| [#22766](https://github.com/craigoley/remudero/pull/22766) | `W1-T14449` | `3c0a4d543aec` | F | `own-red` / `fix-lane` | 139.6 | none | — | yes |
| [#22770](https://github.com/craigoley/remudero/pull/22770) | `W1-T14484` | `640e80e5d9b4` | F | `own-red` / `fix-lane` | 74.7 | none | — | yes |
| [#22771](https://github.com/craigoley/remudero/pull/22771) | `W1-T14488` | `0e6d021c2870` | F | `own-red` / `fix-lane` | 83.6 | none | — | yes |
| [#22771](https://github.com/craigoley/remudero/pull/22771) | `W1-T14488` | `7b84d2f848ec` | F | `own-red` / `fix-lane` | 122.1 | none | — | yes |
| [#22772](https://github.com/craigoley/remudero/pull/22772) | `W1-T14409` | `067f0883469e` | F | `review-failed` / `fix-lane` | 88.8 | none | — | yes |
| [#22772](https://github.com/craigoley/remudero/pull/22772) | `W1-T14409` | `21b6f3af767a` | F | `own-red` / `fix-lane` | 52.5 | none | — | yes |
| [#22772](https://github.com/craigoley/remudero/pull/22772) | `W1-T14409` | `2f62d1cb3cbc` | F | `own-red` / `fix-lane` | 119.2 | none | — | yes |
| [#22772](https://github.com/craigoley/remudero/pull/22772) | `W1-T14409` | `69257948fa63` | F / R → F | `review-failed` / `fix-lane` | 144.4 | none | — | yes |
| [#22776](https://github.com/craigoley/remudero/pull/22776) | `W1-T17033` | `499f585859bc` | F | `review-failed` / `fix-lane` | 48.6 | none | — | yes |
| [#22776](https://github.com/craigoley/remudero/pull/22776) | `W1-T17033` | `4e3ddcdfe3f8` | R → early redesign | `escalated*` / `NONE` | 0.0 | none | — | yes |
| [#22784](https://github.com/craigoley/remudero/pull/22784) | `W1-T14492` | `3d4b50dc1817` | R → early redesign | `escalated*` / `NONE` | 56.1 | none | — | yes |
| [#22784](https://github.com/craigoley/remudero/pull/22784) | `W1-T14492` | `604fd1e8aab4` | F | `own-red` / `fix-lane` | 71.6 | none | — | yes |
| [#22784](https://github.com/craigoley/remudero/pull/22784) | `W1-T14492` | `a5b72eac6311` | F / R → early redesign | `review-failed` / `fix-lane` | 163.7 | none | — | yes |
| [#22784](https://github.com/craigoley/remudero/pull/22784) | `W1-T14492` | `f6fb4a27335c` | F | `own-red` / `fix-lane` | 222.4 | none | — | yes |
| [#22789](https://github.com/craigoley/remudero/pull/22789) | `W1-T15755` | `34ae8251bf40` | F / W → F | `own-red` / `fix-lane` | 279.3 | none | — | yes |
| [#22789](https://github.com/craigoley/remudero/pull/22789) | `W1-T15755` | `a2275a53db06` | F / W → F | `review-failed` / `fix-lane` | 200.0 | none | — | yes |
| [#22790](https://github.com/craigoley/remudero/pull/22790) | `W1-T14588` | `6899eef32aff` | F | `own-red` / `fix-lane` | 188.6 | none | — | yes |
| [#22792](https://github.com/craigoley/remudero/pull/22792) | `W1-T9741` | `3999830611d7` | F / R → F | `review-failed` / `fix-lane` | 299.0 | none | — | yes |
| [#22792](https://github.com/craigoley/remudero/pull/22792) | `W1-T9741` | `50ff5ad9eac1` | F | `review-failed` / `fix-lane` | 124.3 | none | — | yes |
| [#22792](https://github.com/craigoley/remudero/pull/22792) | `W1-T9741` | `8ed82b216fd1` | R → F | `review-failed` / `fix-lane` | 272.3 | none | — | yes |
| [#22792](https://github.com/craigoley/remudero/pull/22792) | `W1-T9741` | `9620b38d0222` | F | `own-red` / `fix-lane` | 150.9 | none | — | yes |
| [#22792](https://github.com/craigoley/remudero/pull/22792) | `W1-T9741` | `bf5f1aa9af54` | F / R → F | `review-failed` / `fix-lane` | 409.3 | none | — | yes |
| [#22792](https://github.com/craigoley/remudero/pull/22792) | `W1-T9741` | `ccaaf9b7aaa6` | F / R → F | `review-failed` / `fix-lane` | 164.3 | none | — | yes |
| [#22799](https://github.com/craigoley/remudero/pull/22799) | `W1-T14479` | `346fb46bff72` | F / R → F | `review-failed` / `fix-lane` | 506.3 | none | — | yes |
| [#22799](https://github.com/craigoley/remudero/pull/22799) | `W1-T14479` | `b3605f98bda1` | R → F | `review-failed` / `fix-lane` | 404.6 | none | — | yes |
| [#22801](https://github.com/craigoley/remudero/pull/22801) | `W1-T17111` | `8e5b56434df4` | F | `review-failed` / `fix-lane` | 358.6 | none | — | yes |
| [#22801](https://github.com/craigoley/remudero/pull/22801) | `W1-T17111` | `999b537439cb` | F | `own-red` / `fix-lane` | 130.7 | none | — | yes |
| [#22801](https://github.com/craigoley/remudero/pull/22801) | `W1-T17111` | `99b21915ad10` | F | `own-red` / `fix-lane` | 349.4 | none | — | yes |
| [#22806](https://github.com/craigoley/remudero/pull/22806) | `W1-T14607` | `20514867510b` | F | `review-failed` / `fix-lane` | 51.6 | none | — | yes |
| [#22806](https://github.com/craigoley/remudero/pull/22806) | `W1-T14607` | `7285bebf096c` | F | `own-red` / `fix-lane` | 63.7 | none | — | yes |
| [#22806](https://github.com/craigoley/remudero/pull/22806) | `W1-T14607` | `8394a87ef758` | F | `review-failed` / `fix-lane` | 51.8 | none | — | yes |
| [#22806](https://github.com/craigoley/remudero/pull/22806) | `W1-T14607` | `8814eb665ee5` | F / R → early redesign | `own-red` / `fix-lane` | 150.3 | none | — | yes |
| [#22806](https://github.com/craigoley/remudero/pull/22806) | `W1-T14607` | `9e7eacd4ef49` | R → early redesign | `escalated*` / `NONE` | 189.7 | none | — | yes |
| [#22806](https://github.com/craigoley/remudero/pull/22806) | `W1-T14607` | `be66abb18de7` | F | `review-failed` / `fix-lane` | 84.8 | none | — | yes |
| [#22808](https://github.com/craigoley/remudero/pull/22808) | `W1-T14538` | `2a8fc775f495` | F | `own-red` / `fix-lane` | 160.1 | none | — | yes |
| [#22808](https://github.com/craigoley/remudero/pull/22808) | `W1-T14538` | `91e80fa53448` | F | `review-failed` / `fix-lane` | 307.4 | none | — | yes |
| [#22808](https://github.com/craigoley/remudero/pull/22808) | `W1-T14538` | `da6bc9ee9e6f` | F | `own-red` / `fix-lane` | 586.9 | none | — | yes |
| [#22808](https://github.com/craigoley/remudero/pull/22808) | `W1-T14538` | `e61f693e2deb` | F | `own-red` / `fix-lane` | 78.7 | none | — | yes |
| [#22814](https://github.com/craigoley/remudero/pull/22814) | `W1-T14519` | `4499176a13a8` | R → early redesign | `escalated*` / `NONE` | 312.5 | none | — | yes |
| [#22814](https://github.com/craigoley/remudero/pull/22814) | `W1-T14519` | `702a85a1f617` | R → early redesign | `review-failed` / `fix-lane` | 254.9 | none | — | yes |
| [#22814](https://github.com/craigoley/remudero/pull/22814) | `W1-T14519` | `c64404990abf` | F | `own-red` / `fix-lane` | 58.3 | none | — | yes |
| [#22819](https://github.com/craigoley/remudero/pull/22819) | `W1-T14183` | `b88acf7a1667` | F | `own-red` / `fix-lane` | 595.2 | none | — | yes |
| [#22819](https://github.com/craigoley/remudero/pull/22819) | `W1-T14183` | `e37d97e84f4b` | F | `own-red` / `fix-lane` | 81.9 | none | — | yes |
| [#22835](https://github.com/craigoley/remudero/pull/22835) | `W1-T17356` | `3ffd22620559` | F | `own-red` / `fix-lane` | 478.5 | none | — | yes |
| [#22839](https://github.com/craigoley/remudero/pull/22839) | `W1-T14646` | `e3b23d1d0e4e` | F | `review-failed` / `fix-lane` | 167.9 | none | — | yes |
| [#22840](https://github.com/craigoley/remudero/pull/22840) | `W1-T14647` | `2efda8c94b67` | F | `review-failed` / `fix-lane` | 170.4 | none | — | yes |
| [#22842](https://github.com/craigoley/remudero/pull/22842) | `W1-T16701` | `00667fd7636e` | R → early redesign | `review-failed` / `fix-lane` | 237.8 | none | — | yes |
| [#22842](https://github.com/craigoley/remudero/pull/22842) | `W1-T16701` | `350e1810b2c4` | F | `own-red` / `fix-lane` | 107.8 | none | — | yes |
| [#22844](https://github.com/craigoley/remudero/pull/22844) | `W1-T14946` | `14547cc89bec` | F | `review-failed` / `fix-lane` | 326.9 | none | — | yes |
| [#22844](https://github.com/craigoley/remudero/pull/22844) | `W1-T14946` | `6b31676a166c` | F | `review-failed` / `fix-lane` | 100.1 | none | — | yes |
| [#22851](https://github.com/craigoley/remudero/pull/22851) | `W1-T16636` | `e828552e1865` | F | `own-red` / `fix-lane` | 67.0 | none | — | yes |
| [#22852](https://github.com/craigoley/remudero/pull/22852) | unattributed | `f7852d5a97da` | F | `own-red` / `fix-lane` | 55.0 | none | — | no |
| [#22853](https://github.com/craigoley/remudero/pull/22853) | `W1-T14646` | `c855fe756685` | F | `own-red` / `fix-lane` | 176.9 | none | — | yes |
| [#22853](https://github.com/craigoley/remudero/pull/22853) | `W1-T14646` | `eb5001997553` | F | `own-red` / `fix-lane` | 59.1 | none | — | yes |
| [#22860](https://github.com/craigoley/remudero/pull/22860) | `W1-T14952` | `1dc113ba5f23` | F | `review-failed` / `fix-lane` | 103.8 | none | — | yes |
| [#22866](https://github.com/craigoley/remudero/pull/22866) | `W1-T14316` | `59cf3a43fa1c` | F | `own-red` / `fix-lane` | 72.0 | none | — | yes |
| [#22870](https://github.com/craigoley/remudero/pull/22870) | `W1-T17059` | `845ea22250fd` | F | `own-red` / `fix-lane` | 122.4 | none | — | yes |
| [#22870](https://github.com/craigoley/remudero/pull/22870) | `W1-T17059` | `8b5cfc9adf48` | F | `review-failed` / `fix-lane` | 218.9 | none | — | yes |
| [#22880](https://github.com/craigoley/remudero/pull/22880) | `W1-T17031` | `dc52292faa46` | F | `own-red` / `fix-lane` | 129.5 | none | — | yes |
| [#22884](https://github.com/craigoley/remudero/pull/22884) | `W1-T17487` | `9bccbed614df` | F | `own-red` / `fix-lane` | 50.7 | none | — | no |
| [#22886](https://github.com/craigoley/remudero/pull/22886) | `W1-T14312` | `0917c008c330` | F | `own-red` / `fix-lane` | 48.6 | none | — | yes |
| [#22886](https://github.com/craigoley/remudero/pull/22886) | `W1-T14312` | `6d9f8728541d` | F / R → early redesign | `own-red` / `fix-lane` | 163.5 | none | — | yes |
| [#22886](https://github.com/craigoley/remudero/pull/22886) | `W1-T14312` | `c1c77428f5b4` | F | `review-failed` / `fix-lane` | 201.0 | none | — | yes |
| [#22886](https://github.com/craigoley/remudero/pull/22886) | `W1-T14312` | `e4a7da4f55d9` | R → early redesign | `review-failed` / `fix-lane` | 90.8 | none | — | yes |
| [#22888](https://github.com/craigoley/remudero/pull/22888) | `W1-T14811` | `698b543c4e26` | F | `own-red` / `fix-lane` | 46.4 | none | — | yes |
| [#22891](https://github.com/craigoley/remudero/pull/22891) | `W1-T14416` | `1012276e61d2` | F | `own-red` / `fix-lane` | 176.8 | none | — | yes |
| [#22891](https://github.com/craigoley/remudero/pull/22891) | `W1-T14416` | `54e1f7b2362f` | F | `review-failed` / `fix-lane` | 130.2 | none | — | yes |
| [#22894](https://github.com/craigoley/remudero/pull/22894) | `W1-T14420` | `167dee5e3058` | F | `own-red` / `fix-lane` | 168.7 | none | — | yes |
| [#22894](https://github.com/craigoley/remudero/pull/22894) | `W1-T14420` | `32944f2d6ab3` | F / R → early redesign | `own-red` / `fix-lane` | 290.2 | none | — | yes |
| [#22894](https://github.com/craigoley/remudero/pull/22894) | `W1-T14420` | `3c48548de309` | F / R → F | `review-failed` / `fix-lane` | 324.0 | none | — | yes |
| [#22894](https://github.com/craigoley/remudero/pull/22894) | `W1-T14420` | `b9b45c2fcc96` | F | `own-red` / `fix-lane` | 73.6 | none | — | yes |
| [#22901](https://github.com/craigoley/remudero/pull/22901) | `W1-T14796` | `dd62f32c8a9b` | F / R → F | `review-failed` / `fix-lane` | 591.6 | none | — | yes |
| [#22910](https://github.com/craigoley/remudero/pull/22910) | `W1-T14813` | `d0996bd1b7c5` | F | `own-red` / `fix-lane` | 97.0 | none | — | yes |
| [#22912](https://github.com/craigoley/remudero/pull/22912) | `W1-T15095` | `11ded6703e78` | F | `review-failed` / `fix-lane` | 82.0 | none | — | yes |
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
| [#22941](https://github.com/craigoley/remudero/pull/22941) | `W1-T14796` | `d4b2381eb309` | F | `own-red` / `fix-lane` | 68.9 | none | — | yes |
| [#22941](https://github.com/craigoley/remudero/pull/22941) | `W1-T14796` | `f1d076250e2d` | R → early redesign | `escalated*` / `NONE` | 57.3 | none | — | yes |
| [#22944](https://github.com/craigoley/remudero/pull/22944) | `W1-T17496` | `0814597d8c40` | F | `own-red` / `fix-lane` | 107.9 | none | — | yes |
| [#22944](https://github.com/craigoley/remudero/pull/22944) | `W1-T17496` | `b37efa6a84f3` | F | `own-red` / `fix-lane` | 129.4 | none | — | yes |
| [#22947](https://github.com/craigoley/remudero/pull/22947) | `W1-T17162` | `2e3ede7be1a7` | F | `own-red` / `fix-lane` | 112.3 | none | — | yes |
| [#22947](https://github.com/craigoley/remudero/pull/22947) | `W1-T17162` | `60fe6bebee02` | F | `own-red` / `fix-lane` | 81.1 | none | — | yes |
| [#22949](https://github.com/craigoley/remudero/pull/22949) | `W1-T17160` | `e8cc24d4fed0` | F | `own-red` / `fix-lane` | 113.4 | none | — | yes |
| [#22954](https://github.com/craigoley/remudero/pull/22954) | `W1-T17161` | `e0b78e444b49` | F | `own-red` / `fix-lane` | 149.8 | none | — | yes |
| [#22961](https://github.com/craigoley/remudero/pull/22961) | `W1-T17208` | `a18df17be465` | F / W → F | `own-red` / `fix-lane` | 194.2 | none | — | yes |
| [#22961](https://github.com/craigoley/remudero/pull/22961) | `W1-T17208` | `c826572ab52d` | F | `own-red` / `fix-lane` | 192.8 | none | — | yes |
| [#22963](https://github.com/craigoley/remudero/pull/22963) | `W1-T14119` | `049da3bf02ed` | F | `own-red` / `fix-lane` | 86.9 | none | — | yes |
| [#22963](https://github.com/craigoley/remudero/pull/22963) | `W1-T14119` | `d2dec8519408` | F | `own-red` / `fix-lane` | 68.2 | none | — | yes |
| [#22969](https://github.com/craigoley/remudero/pull/22969) | `W1-T14034` | `8210db2facf7` | F | `own-red` / `fix-lane` | 153.1 | none | — | yes |
| [#22973](https://github.com/craigoley/remudero/pull/22973) | `W1-T17575` | `e69bfbe53b9d` | F | `own-red` / `fix-lane` | 114.2 | none | — | no |
| [#22977](https://github.com/craigoley/remudero/pull/22977) | `W1-T15237` | `9bfb60d565aa` | F / W → F | `own-red` / `fix-lane` | 84.8 | none | — | yes |

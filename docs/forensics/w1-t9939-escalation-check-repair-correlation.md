# W1-T9939 escalation, check and repair correlation

The common-cause hypothesis is unproven: the original run's escalation list was not recovered, so no per-PR check or repair attribution is justified.

Evidence cutoff: 2026-12-16 UTC. Repository inspection uses
`91dc89d0f027e5ace799bc2822006265a9f96447`; GitHub's `branches/main` endpoint returned
the same SHA. Historical source inspection uses
`1320b26723378852891d8b6936d2d620a3648fb5`. This is an incomplete correlation,
not a finding that the run reported no escalations or that no repairs occurred.
No production code, escalation disposition, task ruling or PR was changed.

## Evidence recovered and scope control

The target is run `W1-T9939-1796215841771`. Its original report, escalation
identifiers, decision reasons and PR references were not supplied in this checkout
and were not recovered from the GitHub sources below. Host ledger and worker
transcripts are outside this session's permitted filesystem access; they were not
read or bypassed. The number of in-scope escalations is therefore **UNKNOWN**.

The available public evidence establishes the run's existence, rather than its
case population:

- [Ops PR #2744](https://github.com/craigoley/remudero-ops/pull/2744) names the exact
  run in a follow-up approval. The PR API reports it merged at
  `2026-12-03T15:03:33Z`; its comments endpoint returned an empty array. It files
  research and supplies no escalation-to-PR mapping. Its head
  `68694acdecc4e1b24b418d4614502144eba2a6a4` belongs to that filing PR.
- The [preserved run refusal](https://github.com/craigoley/remudero-ops/blob/1f5a1d95fc6e9bc34cf677e6ad4755f4d69948a7/plan/tasks.d/W1-T9939-scout-main-health-escalated.yaml)
  says **outside-declared-files**: “The sole authorized
  test file cannot repair the production condition that triggers
  `main.health.escalated`.” This is the worker's scope refusal, not the disposition
  or reason of any escalation the worker inspected. It must not populate those
  missing case fields.
- The [commit API for the historical inspection head](https://api.github.com/repos/craigoley/remudero/commits/1320b26723378852891d8b6936d2d620a3648fb5)
  identifies a `W1-T15773` change merged through PR #21530 at
  `2026-12-02T12:56:28Z`. That SHA is a repository snapshot, not proof that
  #21530 was an escalation's linked PR. Its checks cannot stand in for missing
  case-head checks.

## Escalation-to-check-to-repair matrix

There are no recovered individual cases to enumerate. The following is one
explicit missing-corpus record, **not one inferred escalation**. It preserves
unknowns instead of constructing cases from adjacent task or filing history.

| Evidence unit | Original disposition and reason | Linked PR | Relevant PR head | Checks at that head | Later repair and outcome |
| --- | --- | --- | --- | --- | --- |
| Escalations reported by `W1-T9939-1796215841771`; identities and count UNKNOWN | UNKNOWN — original report and decision records unavailable | UNKNOWN — no recovered run-to-PR references | UNKNOWN — historical inspection SHA is not a case head | UNKNOWN — no attributable check-run or status records | UNKNOWN — no attributable PR head history |

The run-level scope refusal above remains unchanged. Neither a later merge nor a
successful check would retroactively replace an escalation's original decision.
Recovered case rows must retain that decision verbatim alongside the later events.

## Check evidence and unknowns

GitHub reads used the connected GitHub API, without polling or writing to GitHub.
Search results are discovery evidence only; they do not enumerate host records.

| Read or control | Observed result | Question it actually answers |
| --- | --- | --- |
| Complete recursive ops tree at `1f5a1d95fc6e9bc34cf677e6ad4755f4d69948a7` (`truncated: false`) | Both task records were readable; neither supplied the original escalation list | Whether the current catalog contains these task records; it is not the worker-report corpus |
| Core PR search for `"W1-T9939"`, 100 results per page | Five hits; `incomplete_results: false`: #12446, #12498, #16287, #16446, #20632 | Indexed task mentions in PR search, not every PR mentioned in a worker transcript |
| Positive control on that search | #16446 contains W1-T9939 and the older run `W1-T9939-1793680491103` | The search sees known task references; an older refusal does not establish this run's cases |
| Core PR search for `"1796215841771"`; core issue search for `"W1-T9939"` and `"main.health"` | No hits | No indexed matches for those queries; not proof of absent escalations |
| Ops issue search for `"1796215841771"` | No hits, `incomplete_results: false` | No indexed issue match; the positive control is the exact run reference in ops PR #2744 |
| Ops PR search for `"W1-T15957"` | #2744, a merged filing PR | The follow-up was filed; it does not establish implemented correlation |
| Core report path on live `main` | Contents API returned 404; local path also absent | The four acceptance proofs did not already pass in that report at the inspected main SHA |

The core search's newest returned PR was updated on 2026-11-24, before the target
run on December 2. It therefore cannot establish coverage of the target run's
reporting window. Searching the other repository recovered #2744, but still no
case list. These zeros are not a measurement of escalation count. No freshness
claim is made for unavailable host records.

For an actual case, check evidence needs the escalation timestamp and its linked
PR's exact then-current head, followed by check-run IDs, names, conclusions,
timestamps and URLs at that SHA, plus commit statuses where applicable. A current
PR rollup cannot establish the state at the original decision. Missing logs or
unreadable historical check data must remain UNKNOWN even if newer checks pass.
No case-specific failing check, cancellation, conflict or successful rerun is
asserted here, because none could be joined to a recovered escalation.

## Repair outcomes

Later repair attempts and outcomes for the linked PRs are **UNKNOWN**. There are
no recovered linked PR numbers on which to request commits, timeline events,
reviews and historical checks. Neither #2744's merged filing nor #21530's
unrelated implementation is counted as a repair. Earlier task-release and scope
amendment PRs are likewise not substituted for the missing cases.

To complete a row, retain the original disposition and reason, then separately
record each later repair's timestamp, old/new head SHA, changed component,
check-run evidence, and final PR state from the API. Distinguish an attempted
fix, a rerun on unchanged code, a passing head, and a merged PR. A final green
head alone does not prove which repair addressed the original failure.

## Common-cause finding and falsifier

**Finding: common cause unproven.** Recurrence of `main.health.escalated` names a
shared reporting surface; it does not identify the failing component. At the
[historical inspection SHA](https://github.com/craigoley/remudero/blob/1320b26723378852891d8b6936d2d620a3648fb5/src/lib/main-health-rung.ts#L3019-L3038),
the code tries `repairRedMain`, then attempts escalation and logs the event only
when an issue URL is returned. The row carries `branch`, `sha`, `failing_checks`,
`issue_url`, and conditional PR metadata. That producer can report different
underlying check failures through the same event name.

At the inspected current checkout, the corresponding event is at
`src/lib/main-health-rung.ts:3202` (the historical event is at line 3032).
The symbol exists and the relevant fields still exist; neither version proves
what the unavailable run actually observed. The task record for this report
contains no source file:line citations requiring further revalidation.

**Falsifier for a single shared-component explanation:** recover two in-scope
cases whose exact-head failure logs identify independent components, and whose
subsequent repairs clear their respective failures without touching a shared
mechanism. This would refute attribution based solely on the common event name.
Conversely, attributing one component requires multiple recovered cases with
the same demonstrated failure mechanism and repair evidence tying that component
to recovery. Neither test can be evaluated from the recovered corpus.

**Implementation recommendation:** none supported yet. In particular, the event
emitter's location does not justify changing its policy, suppressing rows or
altering escalation dispositions. The bounded next step is evidence recovery:
obtain only this run's final report and the decision records it cites, then
inspect only the identified PRs and their subsequent head history. A specific
implementation scope can follow only after that join supports a mechanism.

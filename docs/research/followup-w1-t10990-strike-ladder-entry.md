# Strike ladder entry predicates and widening effects

Sweep reaches the strike ladder through a judged strike stop, a blocker past its
measured deadline, or a hold past its six-hour response window.

## Direct sweep entry

**Direct sweep entry predicate:** `strikeLadderDue` requires a wired `deps.strikeLadder`,
`disposition === "blocked-ambiguous"`, no unspent `pendingAnswer`, and a first matching
disposition rule whose `when` is `isFixStrikeJudgedExhausted`. The rule requires a fix
candidate at its effective strike ceiling or with a repeated fix refusal, plus either
`progressEscalation` or a repeated refusal without `progressContinue`. The sweep sets
`progressEscalation` from an escalate verdict in its progress-judgment pass. A ceiling
hit awaiting judgment can still be `blocked-fixable`. The selected rule matters because
earlier matching rules can claim the same PR. [Entry predicates](../../src/lib/sweep.ts#L32284)
[Strike rule](../../src/lib/sweep.ts#L16050) [Judgment producer](../../src/lib/sweep.ts#L29455)

The boolean is age-independent. The enclosing action path requires a non-dry-run pass
that admits the disposition and reaches the `blocked-ambiguous` ladder arm after earlier
remedies. The ladder flags bypass ordinary same-head escalation deduplication. The direct
boolean has no plan-filing exclusion. The unattributed exhausted plan-filing rule precedes
the strike rule, and the executor excludes plan filings from rebuild eligibility.
[Disposition rules](../../src/lib/sweep.ts#L16525) [Action gate](../../src/lib/sweep.ts#L33569)
[Pass filter](../../src/lib/sweep.ts#L33708) [Ladder call](../../src/lib/sweep.ts#L35993)

## Ordinary blocker SLO

**SLO-triggered path:** `sloLadderDue` requires ladder wiring, `blocked-ambiguous`, no
unspent answer, a non-dry-run pass, a non-filing PR, and a result other than `none` from
`decideSloRung`. The selector requires a measured deadline, a finite blocker age strictly
above it, and either a climbing blocker (`awaiting-ci`, `strikes-exhausted`, `escalated`,
`conflict`, `plan-proof-unrunnable`, or `other`) or owner `NONE`. The sweep uses the
derived rule blocker and its owner for eligibility. It uses the class from `finalBlocker`
before action for the clock, so a dirty PR recorded as `base-red` can use that clock while
the rule blocker is `conflict`. [Sweep clock inputs](../../src/lib/sweep.ts#L32286)
[SLO selector](../../src/lib/pr-blocker.ts#L293)

`blockerFields` carries `blocker_since` forward from the prior `sweep.disposed` observation
when the class continues. A class change starts a new clock. Terminal receipts end the
episode, and `awaiting-review` and `awaiting-arm` also restart on a new head. The deadline
is the class's p95 cleared dwell once it has at least 20 samples, or the pooled p95 with
fewer samples. Inferred end times are excluded. With no measured dwell the ordinary path
takes no rung. W1-T5690 introduced a fixed 45-minute clock after #8954 spent 10.2 hours in
a repeated-refusal hold. On a busy main, a fresh refresh could keep that hold cycling
through refused rounds. The SLO starts that no-op hold at rebuild. Other SLO cases start
at refresh, including a pure ladder hold if the SLO conditions pass.
[Blocker clock and dwell](../../src/lib/pr-blocker.ts#L160)
[W1-T5690 rationale](../../plan/tasks.d/W1-T5690-every-blocked-pr-climbs-a-rung-on-a-clock.yaml)

The selector walks `refresh → rebuild → digest`, skipping unavailable and already-taken
rungs. Refresh receipts are scoped to PR and main tip, digest receipts to PR and head,
and rebuild receipts to the task across heads, with a same-head marker. The entry check
has history but the executor adds action availability. If both flags are true, the call
passes the SLO context. The resulting rung can replace the pure decision, including a
pure `hold`. If the executor's SLO selection returns `none`, it falls back to the pure
decision only when the direct strike flag was also true. [Rung history](../../src/lib/strike-ladder.ts#L103)
[Selection and fallback](../../src/lib/sweep.ts#L30495)

## Other ladder calls and shared action guards

- **Unanswered escalation.** A `refused-escalate` PR can reach the ladder with wiring,
  a live pass, a non-filing PR, no unspent answer, and a readable hold age of at least six
  hours. The clock comes from the hold itself, such as a terminal design handoff, a
  `fix.stood_down` hold, or an exact-head open escalation still holding a fixable PR.
  A qualifying open-escalation hold is rewritten from `blocked-fixable` to `refused-escalate`.
  The action can run after same-head escalation deduplication while preserving the prior
  issue's deduplication. [Hold producers](../../src/lib/sweep.ts#L32879)
  [Six-hour predicate](../../src/lib/sweep.ts#L33131) [Action](../../src/lib/sweep.ts#L35655)
- **Redesign hold.** An earlier branch handles a trailerless GRILL or a task-backed
  GRILL or could-not-amend outcome. It needs a delivered escalation receipt for that
  exact head and, with ladder wiring on a non-dry-run pass, a readable age of at least
  six hours since the receipt (using the answer timestamp if the receipt has no timestamp
  string). This branch has no local plan-filing or pending-answer check at the ladder call.
  Both six-hour routes use `decideUnansweredEscalationRung`, start at rebuild, and can
  proceed to digest or return `none`. They use the operator response window without a
  measured blocker deadline. [Redesign branch](../../src/lib/sweep.ts#L31945)
  [Operator-window selector](../../src/lib/pr-blocker.ts#L381)

- **Pure decision and effects.** `decideStrikeLadderRung` holds on unavailable or
  unreadable required inputs. A known absence of attempts (`null`) skips refresh. With
  a prior attempt, refresh requires a newer main commit, a different merge base, and
  no refresh success or conflict recorded at that main tip. Otherwise it selects
  rebuild for a requeueable PR with fewer than two rebuild notes, or digest. The executor
  reads a fresh `OPEN` state and the expected head before acting. Refresh needs
  `updateBranch`. The SLO availability check also requires a known, different merge
  base and a main tip with no recorded refresh or conflict, and can choose refresh
  without the pure selector's last-attempt test. A refresh conflict records the attempt
  and reruns the pure selector with refresh marked as spent. Rebuild requires a task
  ID, an acceptable head branch, a non-filing PR, and a fleet App author read from
  GitHub. It closes the PR, confirms `CLOSED` at the expected head, and writes a durable
  failure note before recording the requeue. Digest opens or appends to a cause issue
  with per-PR deduplication. [Pure decision](../../src/lib/strike-ladder.ts#L17)
  [Executor](../../src/lib/sweep.ts#L30462) [Production effects](../../src/lib/sweep.ts#L5235)
- **Rebuild limits.** Without `fixProgressJudge`, the lifetime backstop is two rebuilds
  and the shared daily cap is one per task per UTC day. Production sweep callers enable
  the judge. With it wired, the SLO selector sees refresh history only and the executor
  skips the daily cap. For a requeueable task, the judge sees the full rung history and
  rebuild-note count, including when the pure selector returned `digest`. Two rebuilds
  become the judge's `formerCeiling`. A continue or change-approach verdict can rebuild
  even after two or on the same UTC day. Escalate selects digest and unavailable holds.
  [Judge wiring](../../src/cli/commands/sweep.ts#L970)
  [Rebuild judgment](../../src/lib/pr-blocker.ts#L334) [Executor call](../../src/lib/sweep.ts#L30549)

## What widening would admit

- **Direct rule.** Replacing the selected-strike-rule check with any `blocked-ambiguous`
  rule would admit stale pending checks, dirty PRs that fell through the conflict rules,
  review setup holds, and the `other` catch-all immediately, including before their
  measured deadlines. It would also admit ambiguous PRs whose SLO clock is unmeasured.
  The earlier remedies and execution guards would still decide which actions can run.
  Removing only the disposition check cannot bring the fixable or refused action arms
  into the direct call, which is inside `case "blocked-ambiguous"`.
  [Conflict fallback](../../src/lib/sweep.ts#L16388) [Stale pending and catch-all](../../src/lib/sweep.ts#L17077)
  [Action arm](../../src/lib/sweep.ts#L35695)
- **Ordinary SLO gate.** Adding `refused-escalate` and long-held `blocked-fixable`
  candidates would need action routing for those dispositions as well as a predicate
  change. A candidate would still need a measured, exceeded deadline and a climbing
  rule blocker or owner `NONE`. For example, real CI and review failures with rule
  blockers `own-red` and `review-failed` stay with `fix-lane`. A later hold rewrite or
  a different recorded clock class does not change the rule blocker evaluated by the
  ordinary SLO. Broadening the owner gate too would let those lane-owned PRs compete
  for ladder actions. Dropping the age gate would let younger qualifying blockers
  compete as well. A wider ordinary path could use refresh before the six-hour path
  would start at rebuild. The W1-T10990 replay widened the dispositions while retaining
  the other guards. Across its two windows it added 533 PR/head pairs and selected zero
  additional refreshes, requeues, or digests. The requeue of #22901 came from the
  existing six-hour route. [Fixable rule examples](../../src/lib/sweep.ts#L16557)
  [W1-T10990 replay](https://github.com/craigoley/remudero/blob/67916b15135d5cbf5cf90990bb94ece50cbb277a/docs/recon/slo-ladder-replay-over-refused-escalate-and-held-blocked-fixable-prs.md)

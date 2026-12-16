# Per-PR fix hold and fix-round push map

The per-PR fix hold stops sweep admission of a fix round; the shared push path checks and publishes a round's committed head.

This is a read-only source map of the checkout. It makes no claim about active
holds, deployed code or live PR state. Symbol names are the navigation anchors;
line numbers below locate the inspected implementation and may drift.

## Hold writer and durable rows

`rmd merge-hold --fix engage|release --pr <n> --by <name> --reason <text> --confirm`
enters `mergeHoldCommand` in `src/run-task.ts:34477`. The parser,
`parseOperatorMergeHoldArgs` in `src/lib/operator-merge-hold.ts`, produces
`scope: "fix"` from the leading `--fix` and requires a positive PR number.
`--task` is optional attribution, not the scope of the decision.

The command requires an interactive caller, gathers actor evidence with
`gatherMergeHoldActor`, authorizes it with `authorizeMergeHoldWrite`, and passes
the authorized input and gathered actor to `applyOperatorMergeHold` in
`src/lib/operator-merge-hold.ts:163`.

That shared writer selects the fix fold when `input.scope === "fix"`. It reads
the prior decision, appends one ledger row, then reads the decision back to
verify the write. Releasing an already-clear scope is an idempotent no-op.

| Action | Ledger step | Material fields |
| --- | --- | --- |
| Engage | `fix.hold_engaged` | `pr_number`, `by`, `reason`, `authority`, optional `hold_actor` |
| Release | `fix.hold_released` | `pr_number`, `by`, `reason`, `authority`, optional `hold_actor` |

Rows use the operator lane and an `OPERATOR-FIX-HOLD-<time>` run ID. An agent
must declare `--by agent:<session>`; an agent engagement is recorded with
`agent-cli` authority for audit only, and an agent release is refused.

`buildMergeHoldRoute` in `src/lib/panel-actions.ts:1439` also calls the shared
writer, with authenticated bearer identity and `console-confirmed` authority.
Its `validateConsoleMergeHold` accepts only `action`, `reason`, `prNumber` and
`taskId`: it rejects `scope`, so this console route does not produce fix holds.

## Hold fold, retention and admission readers

`src/lib/review.ts:9499` defines `FIX_HOLD_ENGAGED_STEP` and
`FIX_HOLD_RELEASED_STEP` as the two steps above. `fixHoldFromLedger` at line
9505 delegates to `standingHoldFromLedger` with fleet rows disabled.

The fold scans the supplied ledger in order: the last applicable valid,
confirmed-authority row wins. Only numeric `pr_number` values matching the
requested PR apply; an unscoped row holds nothing. Engagement requires nonempty
`by` and `reason`. Only `interactive-cli` and `console-confirmed` authority can
change the hold; `agent-cli` rows are audit-only. The hold is not SHA-bound,
so a push does not clear it. An applicable confirmed release clears it.

`DECISION_RELEVANT_LEDGER_STEPS` in `src/lib/ledger.ts:1181` retains both
`fix.hold_engaged` and `fix.hold_released`. Losing either during ledger rotation
could lift or restore a standing hold incorrectly.

`countedYieldingFixClaim` in `src/lib/sweep.ts:25138` consumes
`fixHoldFromLedger` before review precedence or capacity admission. For a held
PR it returns `admitted: false` and logs `FIX_CLAIM_YIELDED_STEP` with
`cause: "fix_hold"`, PR/head identity, setter and reason.

The full sweep constructs this wrapper at `src/lib/sweep.ts:28468`, unless a
claim is supplied directly through `deps.claimFixAdmission`. The light pass
wraps its admission claim at line 37529. This is a dispatch hold: it prevents
new sweep fix rounds on that PR and does not block review, arm or merge. The
push functions below do not consult it or cancel an already-running round.

## Fix command to shared push

| Production path | Adapter chain |
| --- | --- |
| Run loop | Host wiring in `src/run-task.ts:45468` supplies `pushFixRound` and `pushFixRoundPrechecked`; `src/cli/commands/run-task-verb.ts:7914` builds the fix rung's `push` dependency through the prechecked wrapper. |
| Sweep | The fix rung's push adapter in `src/lib/sweep.ts:6499` invokes `pushFixRoundImpl`; `src/cli/commands/sweep.ts:738` connects it to `pushSweepFixRound`; host wiring in `src/run-task.ts:45649` calls the same prechecked wrapper, forwarding any ownership guard. |

The fix command implementation is `src/cli/commands/fix.ts`. Its local
`landRoundPush` helper (line 3660) calls the supplied push callback for generator
repair (4708), design repair (7114), partial repair (7239), and ordinary strikes
(7549). Those callbacks supply the round worktree, branch, expected committed
head, optional prior-head lease and, on guarded sweep paths, ownership evidence.

`pushFixRoundPrechecked` in `src/run-task.ts:11214` rejects detected conflict
markers and a refusing coverage precheck before calling `pushFixRound`.
Unavailable conflict-marker checks are logged; unavailable coverage measurement
does not itself refuse the push. An eligible leased push that loses to a moved
remote tip may be reapplied once through `reapplyFixRoundOnMovedTip`, then
recursively checked and pushed with the new head and lease.

`pushFixRound` in `src/run-task.ts:10891` checks merged-tree typechecking and
calls `gitPushRunBranchAsync`. A supplied prior SHA selects an explicit
`--force-with-lease=refs/heads/<branch>:<prior>` push of the expected head and
verifies the remote result. An operator-session guard requires a plain push of
a two-parent merge commit rooted at the held PR head, current main ancestry,
an unchanged remote PR head and a fresh ownership check before the write.

Success returns a `fixRoundPushedHead` receipt. On a push error, an exact remote
head match can establish success; otherwise the leaf throws a named failure.
`landRoundPush` stores the receipt and handles `FixRoundPushError`, logging
`fix.push_refused` for pre-push refusals. Receipt consumption at
`src/cli/commands/fix.ts:3755` prefers the actual pushed head; the sweep adapter
at `src/lib/sweep.ts:6500` also uses it to record a guarded session push.

## Plan-record gap and existing evidence

The hold comments in `operator-merge-hold.ts`, `review.ts`, `sweep.ts` and
`ledger.ts` cite `W1-T15461`. A checkout search finds no occurrence under
`plan/` or in `MASTER-PLAN.md`, `LEARNINGS.md` or `DECISIONS.md`. As a positive
control, the same identifier is present in those source comments and in
`test/sweep/a-per-pr-fix-hold-stops-fix-dispatch.test.ts`. This establishes a
gap in the checked-out plan corpus, not the absence of a host-side record.

That existing test file covers confirmed writes, full and light sweep
admission, release, unaffected review/merge behavior and ledger retention.
The source map above describes code paths; it does not infer live outcomes
from those test declarations.

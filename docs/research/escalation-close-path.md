# Trace and document the existing escalation close path for sweep reuse

The sweep closes resolved escalation issues through the async issue gateway.
Source inspected at `ccb3c0f7e18051ad330c4377335e5fb1cd75d01d`.

## Escalation producer

`escalateCommand` resolves the code repository and passes `ghIssueGateway(owner, repo)`,
the ledger path, and the run ID to `escalate`. The shared `raiseEscalation` flow used by
`escalate` and `escalateAsync` checks for duplicates and applies triage routing before calling
`createEscalationIssue`. That function renders the `**Task:**` field from the producer's task ID,
creates the issue with the selected queue label (normally `needs-human`), and records its URL
in the opening ledger row (normally `escalation.issue_opened`). A configured shared destination
stamps `**Code-Repository:**` on issue bodies so each code repository's reconciler can identify
its own issues. An unfiled route records `escalation.not_filed` and produces no issue to close.
[Command wiring](../../src/run-task.ts) · [Issue production and routing](../../src/lib/escalate.ts)

For a metadata-only repair failure, `runSweep` includes the failing check names in its call
to `deps.escalate`. The production effect in `buildSweepEffects` passes that reason in the
issue detail, the PR URL in the summary, and `pr.headSha` as the head to `escalateAsync`,
using `ghIssueGatewayAsync` by default. Those are the fields the read plane parses for the
condition-cleared decision. [Sweep escalation producer](../../src/lib/sweep.ts) ·
[Condition parser](../../src/lib/tick-read-worker.ts)

## Sweep disposition

Sweep close call site: the one-shot `sweepCommand` and the daemon's full `buildSweepHook` both
call `sweepEscalationReconcile`. It uses the daemon's `tickRead.escalationCandidates` when
available, or calls `buildEscalationReconcileCandidatesAsync`. That builder reads open
`needs-human` and `fleet-notice` issues through the issue gateway and scopes shared listings to
the code repository. It parses the task field and derives the referent's current state from plan
and GitHub evidence, including direct PR lookups for synthetic `PR-<n>` referents. The wrapper
passes the candidates and `closeIssue: buildEscalationCloserAsync(owner, repo, opts.issues)` to
`runEscalationReconcile`. The reconciler itself awaits `deps.closeIssue(c.issueUrl, comment)`.
[Sweep entry points](../../src/cli/commands/sweep.ts) · [Wrapper](../../src/run-task.ts) ·
[Candidate builder](../../src/lib/tick-read-worker.ts) · [Close call](../../src/lib/sweep.ts)

`runEscalationReconcile` leaves live and indeterminate cases open. It selects a close when the
referent is merged, the PR is closed without merging, or the escalation's named condition has
cleared. For the condition-cleared path, the daemon's tick uses `attachEscalationConditions` to
join the issue's recorded PR, head, and check names to the current open PR and the issue's
comments. Closure requires a different head, all named checks green at that head, and a
confirmed absence of a human reply. The ordinary close loop allows 20 successful closes per
pass by default. Dry-run previews within that cap without calling the close dependency or
appending a close row. [Read-plane evidence](../../src/lib/tick-read-worker.ts) ·
[Disposition and limits](../../src/lib/sweep.ts)

## Close operation and resolution reason

Existing escalation close path: `buildEscalationCloserAsync` defaults to
`ghIssueGatewayAsync(owner, repo)` and awaits `issues.closeWithComment(url, comment)`. The
gateway resolves the escalation repository and invokes
`gh issue close <url> --repo <issue-repo> --comment <citation>` through `ghTextAsync`. If
GitHub rejects the comment because the issue reached its comment cap, the gateway retries the
close without the comment. Other close errors propagate to the reconciler, which logs
`sweep.escalation_close_failed`, returns `close-failed` for that issue, and continues the pass.
[Closer wiring](../../src/run-task.ts) · [Gateway operation](../../src/lib/escalate.ts) ·
[Failure handling](../../src/lib/sweep.ts)

After the close succeeds, the reconciler records `sweep.escalation_closed` with resolution
`merged`, `closed` (closed without merging), or `condition-cleared`. The citation names the
terminal PR or the new head and passing checks. A candidate explicitly typed as a question gets
a mooted citation when its referent goes terminal. That branch is exercised by unit tests
with `askType` supplied on the candidate. The current production candidate builder omits
`askType`. The sweep passes the URL and citation, using the gateway's default GitHub
close reason of completed. The ledger resolution describes the evidence that justified closure.
The panel's `POST /v1/escalation/mark-handled` route is a separate operator action. It calls
`deps.issues.close` and records the operator's disposition in `panel.escalation_marked_handled`.
[Resolution and citation](../../src/lib/sweep.ts) ·
[Operator route](../../src/lib/panel-actions.ts)

## Reuse and verification

Reuse decision: a new `closeIssue` helper or direct `gh issue close` wrapper is unnecessary.
Use `sweepEscalationReconcile` for the full task-referent pass, or use
`buildEscalationCloserAsync` when the caller already owns the disposition and citation.
`buildRegisteredGarden` already wires that closer as its `closeIssue` dependency.
[Existing callers](../../src/run-task.ts)

- The producer test checks the issue label and opening ledger row. The same file tests the
  shared gateway's close command, comment-cap retry, and propagation of other errors.
  [Escalation and gateway tests](../../test/escalate.test.ts)
- The sweep wrapper test supplies open issues and PR state through injected gateways and
  checks that only the resolved issue closes with a citation. The async transport tests
  exercise the default closer with a `gh` shim and check that a rejected close leaves no
  success row while the next issue can still close. [Sweep wrapper test](../../test/run-task.test.ts) ·
  [Async transport tests](../../test/the-freshness-drains-sync-spawns-run-off-the-loop.test.ts)
- Reconciler tests cover merged and closed-without-merging referents, mooted questions,
  live and indeterminate cases, the close cap, and dry-run. The condition-cleared suite
  additionally exercises the daemon tick's production evidence assembly with fixture reads.
  [Reconciler tests](../../test/sweep.test.ts) ·
  [Condition-cleared tests](../../test/sweep/the-reconciler-closes-an-escalation-whose-condition-cleared.test.ts)

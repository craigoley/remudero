# Audit note scoping the fix-dispatch path and its CI-red tests

Source inspection distinguishes the retained fix-dispatch entry-point anchor from live sweep execution and maps the shared rung's CI-red tests.

## OBSERVED

Re-inspected checkout HEAD `2c39ef846f31d2249863e62161be96af92b79683`.
The facts below come from reading code and test assertions at that revision;
they are architectural grounding, not runtime verification. Citations use symbols
because line numbers have drifted.

| File and symbol | Fact read at this HEAD |
| --- | --- |
| [src/run-task.ts](../../src/run-task.ts), `buildSweepEffects`, retained `dispatchFix` arm | This is the fix-dispatch entry-point anchor: its retained text calls `runFixRung` with `await`. The arm is inside a source-text compatibility comment, which says live orchestration moved to `src/lib/sweep.ts`. The executable adapter delegates to `buildSweepEffectsFromModule` with `sweepCommandHost`. |
| [src/lib/sweep.ts](../../src/lib/sweep.ts), `buildSweepEffects` / `dispatchFix` | This is the live fix-dispatch implementation. It checks terminal state, review holds and head identity, prepares ownership and checkout context, and calls `runFixRung` with `buildFixRungDispatchArgs` and runtime dependencies. Its `finally` releases the branch claim after checkout cleanup. |
| [src/cli/commands/sweep.ts](../../src/cli/commands/sweep.ts), `buildSweepEffects` | The production adapter supplies `runFixRungImpl`; its local wrapper calls the implementation imported from `src/cli/commands/fix.ts` with `host.fixCommandHost()`. This supplies the runtime rung used by the sweep library. |
| [src/run-task.ts](../../src/run-task.ts), `dispatchFixPreflightStandDown` | The W1-T177 terminal-state site reads live state independently. An indeterminate result logs `sweep.fix.indeterminate` and returns no stand-down reason; a positive terminal result logs `sweep.fix.not_open` and returns the reason. The sweep dispatch invokes it before checkout side effects. |
| [src/cli/commands/fix.ts](../../src/cli/commands/fix.ts), `runFixRung` | Implements the shared rung, including the `blocked_review` fix rung identified by its review-mode escalation text. The W1-T76 comment describes showing the worker every unmet criterion. This same implementation also handles CI-log and merge-conflict modes. |
| [src/cli/commands/fix.ts](../../src/cli/commands/fix.ts), `fixDispatchResult` | Maps a spent dispatch to `fixed`; a round that did not run or a declined claim becomes `refused` with a reason. Naming dispatch alone does not prove a worker ran. |
| [src/lib/sweep.ts](../../src/lib/sweep.ts), `fixDispatchSignalDeath`, `fixDispatchErrorClass`, `dispatchFixCatchOutcome` | Error classification considers a structural signal first, then checkout and PR-view command failures. The catch logs `sweep.fix.error`; whether it rethrows depends on whether dispatch started, not on the signal alone. |
| [src/lib/sweep.ts](../../src/lib/sweep.ts), `recheckFixDispatch` | Rechecks holds, live PR identity and task context. For CI-red evidence with a live-CI reader and no resumed CI wait, an unreadable answer or a qualifying live run refuses the round. |
| [src/cli/commands/run-task-verb.ts](../../src/cli/commands/run-task-verb.ts), `RunTaskCommandHost` | Declares the `runFixRung` host contract, including task, branch, checkout, initial review and dependency inputs. This type describes the seam; the production adapter above supplies its implementation. |

The following existing test sources were read, without editing or executing them:

| Repo-relative test path | Assertions inspected |
| --- | --- |
| `test/a-blocked-ci-verdict-names-the-check-that-went-red.test.ts` | Failed-check names and their bounded count reach the `blocked_ci` reason and terminal ledger row; missing evidence differs from an observed empty set; pending checks remain a timeout. |
| `test/sweep/a-fix-round-re-reads-live-ci-at-act-time.test.ts` | `recheckFixDispatch` refuses live or unreadable CI-run answers; no live run proceeds, while non-CI rounds and resumed waits bypass that read. |
| `test/fix-rung-no-task.test.ts` | Synthetic task context and head creditability, including refusing a foreign task's head before checkout side effects and without spending a strike. |
| `test/run-task.test.ts` | CI-red evidence selects CI-log mode, including alongside a failed review; a CI regression after a fix attempt consumes the next bounded strike. |
| `test/sweep.test.ts` | A red PR with no review is fixable rather than mergeable; dispatch carries failed-check names and log tails with no reviewer criteria. |
| `test/fix-lane/a-fix-commit-that-clears-the-reviewed-heads-ci-failures-is-pushed.test.ts` | A commit clearing reviewed-head CI failures is pushed, evidence names the reviewed head and file results, and missing or unresolved evidence prevents a push. |

## INFERRED

- The scoped path spans sweep admission and preparation, the CLI adapter, and the
  shared rung. The retained entry-point comment alone cannot establish live wiring.
- CI-red routing, review repair, terminal-state refusal and error accounting are
  distinct parts of this path. The listed suites provide candidate coverage for
  those boundaries; reading their assertions does not establish that they pass.
- A future behavioral change would need verification at the affected boundary and
  through its runtime producer. This audit identifies the existing surfaces; it
  does not establish a defect or propose a code repair.

## COULDN'T-VERIFY

- The originating record is identified by the supplied task as living in the
  private ops catalog, outside this checkout. It was not independently accessed;
  this note asserts nothing about that record's contents.
- The six CI-red and fix-path suites above were not run for this audit. Their
  current pass status, coverage and ability to reproduce any live incident remain
  unverified.
- No live dispatch, worker, GitHub check state, PR merge state or host ledger was
  observed. Local source inspection cannot establish production outcomes.
- Live remote freshness was not checked. The locally stored `origin/main` is not
  evidence of the live remote state; this note is scoped to the explicit HEAD above.

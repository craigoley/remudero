# W1-T14038 runReview hang in the worker sandbox

All four unmodified criteria passed. An injected HTTP 502 froze the terminal status retry after the fixture's last mock-clock tick.

## First unsettled await

BLOCKING-AWAIT: None in the unmodified fixture runs. In the controlled criterion 3 run, the first unsettled await was `await sleep(backoffMs(attempt))` in `src/lib/review.ts:14155`. Its 500 ms retry timer at line 14126 used the fixture's mocked `setTimeout`. The outer `await runReview` at fixture line 91 stayed pending in terminal publication at `src/cli/commands/review.ts:3188`. [Retry](../../src/lib/review.ts#L14155) · [Fixture](../../test/review/a-reviewer-run-past-its-models-observed-duration-tail-becomes-a-withheld-verdict.test.ts#L91) · [Terminal publication](../../src/cli/commands/review.ts#L3188)

The fixture imports the one-argument wrapper, which delegates to the review command at `src/run-task.ts:7459` and is exported at line 45071. The fixture enables mocked `setTimeout` and `Date` at line 103, ticks the clock inside the provider stub at line 115, and resets it at line 155 after `runReview` returns. The reviewer tail timer is armed at `src/cli/commands/review.ts:2592`, calls `unref()` at line 2597, and is cleared at line 2613. In the controlled run, the 101 ms tick stopped the reviewer before the status POST began. [Wrapper](../../src/run-task.ts#L7459) · [Fixture clock](../../test/review/a-reviewer-run-past-its-models-observed-duration-tail-becomes-a-withheld-verdict.test.ts#L103) · [Tail timer](../../src/cli/commands/review.ts#L2592)

## Bounded runs

Measured on 2026-12-16 at HEAD `413f40838073632a58e3afe7a7a5199790ffb6ef`, on Linux x86-64 with Node v24.24.0 in the managed worker sandbox. Each baseline command ran one named test in a fresh private `TMPDIR`, with the normal test preload, inherited Git config, fixture `gh` on PATH, and no diagnostic preload or permission escalation. Each finished with exit 0, one named TAP pass, zero failures, and zero cancellations. Wall times include test process startup and module loading.

- CRITERION-1: Settled in 19.585 s under the 60 s bound in the worker sandbox with a fresh private `TMPDIR`. The duration-bound calculation runs without the `runReview` fixture. [Criterion 1](../../test/review/a-reviewer-run-past-its-models-observed-duration-tail-becomes-a-withheld-verdict.test.ts#L31)
- CRITERION-2: Settled in 23.566 s under the 60 s bound in the worker sandbox with a fresh private `TMPDIR`. The stopped reviewer returned a withheld verdict. [Criterion 2](../../test/review/a-reviewer-run-past-its-models-observed-duration-tail-becomes-a-withheld-verdict.test.ts#L161)
- CRITERION-3: Settled in 28.619 s under the 60 s bound in the worker sandbox with a fresh private `TMPDIR`. The stopped run posted failure and both completed runs posted success. [Criterion 3](../../test/review/a-reviewer-run-past-its-models-observed-duration-tail-becomes-a-withheld-verdict.test.ts#L180)
- CRITERION-4: Settled in 29.189 s under the 60 s bound in the worker sandbox with a fresh private `TMPDIR`. The in-tail signal retried and the second fixture invocation stopped an over-tail retry. [Criterion 4](../../test/review/a-reviewer-run-past-its-models-observed-duration-tail-becomes-a-withheld-verdict.test.ts#L195)

Run from the checkout with `case_tmp` set to a fresh private directory for each criterion and `n` set to its number.

```bash
fixture=test/review/a-reviewer-run-past-its-models-observed-duration-tail-becomes-a-withheld-verdict.test.ts
TMPDIR="$case_tmp" timeout --signal=TERM --kill-after=1s 60s \
  node --import tsx --import ./test/setup/tmp-hygiene.ts --test --test-reporter=tap \
  --test-name-pattern="W1-T14038 criterion $n:" "$fixture"
```

## Candidate causes

A scratch preload traced child start and completion and mock-clock ticks. These criterion 3 runs used the same sandbox and a private temporary directory with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_SYSTEM=/dev/null`. With tracing only, the test passed in 28.220 s under a 50 s bound. For the controlled runs, the preload inserted one response into the generated fixture shim at the first reviewer spawn. The first terminal `state=failure` POST exited 1 with `gh: Bad Gateway (HTTP 502)`. Subsequent calls used the fixture's existing responses.

RULING: The mocked clock stranded the terminal status retry in the controlled run. The shim returned the 502 after the 101 ms tick. The trace then recorded the 500 ms schedule and the stack at `src/lib/review.ts:14126` and `:14155`. The callback never fired and no second POST began. Both the run with a diagnostic keepalive (50.068 s) and the run with the fixture's existing handles alone (50.051 s) hit the 50 s bound, with exit 124 and no completed TAP summary. Routing only that retry timer through real time let the callback fire, the second failure-status POST exit 0, and criterion 3 pass in 8.504 s under the same 50 s bound. The traces recorded no lifecycle retry while time was mocked. The experiment establishes the failure mechanism under a transient POST error. The trigger for the original reported hang remains unverified. [Status retry](../../src/lib/review.ts#L14155) · [Lifecycle retry](../../src/lib/review.ts#L14634)

RULING: The `gh` shim executed from the sandbox temp directory. The tracing-only run observed 26 successful exits from `gh` calls for the fixture repository, including the failure and success status writes after the mock clock started. The controlled shim's own event log recorded a paired start and end for the POST that exited 1. The stall started after that child exited. [Shim creation and event logging](../../test/helpers/gh-shim.ts#L123)

RULING: Real Git setup completed in the sandbox. The tracing-only run saw `gitRepo`'s init, commits, add, and HEAD read return for all three criterion 3 reviews. It also saw the production shared clone and detached checkout each exit 0 on all three reviews before the corresponding mock clock started. Both commands exited 0 before the controlled stall as well. [Fixture Git setup](../../test/helpers/git-repo.ts#L134) · [Reviewer checkout](../../src/cli/commands/review.ts#L617)

## Follow-up

RECOMMENDED-FOLLOW-UP: Scope fake time to the reviewer-tail exercise so terminal publication can finish a transient retry. Add a named criterion 3 regression that makes the temporary shim return one HTTP 502 on the first terminal failure POST and then succeed. Under a 60 s external wall-clock bound in the worker sandbox, require the named TAP case to pass, exactly two failure-status POST attempts, a failure verdict, and the recorded reviewer tail stop. The regression should fail or time out with the current clock scope.

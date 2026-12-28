# Stale-gate test process exit investigation

HANG-VERDICT: NOT REPRODUCED — the prescribed sandbox run exited with code 0 after 65.676683397 seconds; all 10 tests passed, with 0 failures, cancellations, skips or todos. No test consumed the 120-second limit, and the process exited after the tests completed.

## Measurement

Measured on 2026-12-28 UTC, Node v24.24.0, at committed source tree
`5bccc3f05fd56c5df01035219909e4bde32d725e`. The worktree was clean before
measurement. The local `origin/main` reference was
`406418117ed1b2056e3fd4bf34a8b6d584801836`, three commits ahead. Its findings
document was absent, so none of the four document proofs already passed there.
The test, helper and freshness/retry source files were unchanged between these
references; `src/run-task.ts` differed only in an unrelated ledger-step comment.
All source line references below describe the measured HEAD.

After verifying that the file exists, ran exactly one test file, without other
test runners in this investigation:

```sh
node --test --test-reporter=spec --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-stale-gate-cannot-publish-a-verdict.test.ts
```

A Python parent measured elapsed time with `time.monotonic()` and captured the
runner's combined stdout/stderr. Its emergency process-group bound was 165
seconds and did not fire. The parent waited for process exit, not merely a
reporter duration line. The spec reporter's final summary reported `tests 10`,
`pass 10`, `fail 0` and `duration_ms 65338.583914`.

The following seconds are the spec reporter's measured per-test durations,
converted from milliseconds. They are elapsed durations, not CPU time. They
exclude file loading and runner overhead; the first result arrived 37.170
seconds after process launch. They must not be added and presented as the
whole process runtime.

PER-TEST-WALL-TIME: 0.002324632 seconds — W1-T3337: the CLI self-reexec guard never suppresses the reviewer code probe
PER-TEST-WALL-TIME: 0.000345601 seconds — W1-T3337: an unreadable guarded diff withholds the terminal verdict
PER-TEST-WALL-TIME: 0.000610200 seconds — W1-T3337: every unreadable Git observation and a no-advance head have distinct freshness outcomes
PER-TEST-WALL-TIME: 0.003197508 seconds — W1-T3337: a material source advance withholds the stale reviewer's failure instead of publishing a binding verdict
PER-TEST-WALL-TIME: 0.005066233 seconds — W1-T3337: an immaterial advance still publishes and makes the reviewer's loaded code SHA visible on the verdict
PER-TEST-WALL-TIME: 0.819636597 seconds — W1-T3337: a throwing just-in-time reader is converted to an unreadable refusal before the review status can post
PER-TEST-WALL-TIME: 4.773616761 seconds — W1-T3337: a withheld re-review stands the fix rung down without another worker strike
PER-TEST-WALL-TIME: 0.410485542 seconds — W1-T3337: rmd review exits non-zero and names a withheld terminal verdict
PER-TEST-WALL-TIME: 22.510490071 seconds — W1-T3337: the implementation run records a blocked verdict when its injected terminal review was withheld
PER-TEST-WALL-TIME: 0.048714403 seconds — W1-T3337 wiring: every production terminal-review path supplies a just-in-time code-freshness reader

The implementation-run case at test line 377 was the slowest test, but it
finished well within the limit. Its output reached fallback push at process
wall 50.226 seconds, the orchestrator push message at 50.490 seconds, pre-push
checks at 63.647 seconds, PR reporting at 64.944 seconds, and the expected
blocked-verdict message at 65.294 seconds. The test passed at 65.440 seconds;
the final test passed at 65.443 seconds. The runner exited at 65.677 seconds.
Thus the late fallback-push output did not mark an indefinite CI wait.

## Awaits and hypotheses

BLOCKING-AWAIT: none remained parked in the measured run. The implementation test awaits runTask through withLiveWritesAllowed at test/a-stale-gate-cannot-publish-a-verdict.test.ts:436; its CI await is src/cli/commands/run-task-verb.ts:7805. Potential retry blocking is src/run-task.ts:7083 or :7086 awaiting retryPollRead, whose src/lib/poll-read-retry.ts:35 awaits real timers of 5, 10, 20, 30 and 60 seconds (125 seconds total before a sixth failed read throws). Potential pending-CI blocking is src/run-task.ts:7145 awaiting a real 6-second timer between polls. Neither schedule exhausted the test limit in this run.

### H1: real polling is reached; retry exhaustion is not reproduced

The test supplies a fake worker and review at test lines 429–447, but no CI
reader or sleep. The production caller at
`src/cli/commands/run-task-verb.ts:7805–7809` supplies only freshness/recycle
handoff options. `waitForCiGreen` therefore selects `ghJsonAsync` and
`yieldingSleep` at `src/run-task.ts:7071–7072`. This is a real runtime path,
not just a symbol named in a fixture.

The actual response producer is the test's PATH shim (test lines 385–396 and
421). Its PR, check-runs and status routes at lines 389–391 supply an open PR
with head `deadbeef`, a completed successful `ci`, and no commit statuses.
`src/lib/open-prs-rest.ts:99–103,193–194` constructs endpoints matching those
routes. `rollupForAsync` at lines 489–501 composes those responses; its optional
workflow read is not required for this single check without Actions identity
(`needsWorkflowIdentity`, lines 267–286). The green branch returns at
`src/run-task.ts:7098` before the six-second sleep.

The unmatched shim fallback really is empty stdout with exit 0
(`test/helpers/gh-shim.ts:132`). JSON parsing would reject it
(`src/lib/github-transport.ts:504–509`), and the resulting API error is
retryable (`src/lib/poll-read-retry.ts:7,14–16`). The default retry schedule at
lines 27–35 really exceeds 120 seconds. This is a source-confirmed conditional
risk, not the observed cause: there was no `poll.read_retry` output, and the
entire implementation test finished in 22.510490071 seconds, incompatible
with exhausting that 125-second schedule. Required-context reads happen
separately at `src/run-task.ts:7079`; their thin wrapper can return undefined
for an unreadable result (`src/lib/status.ts:4889–4899`), rather than routing
that read through `retryPollRead`.

### H2: unbounded moving-pending loop exists, but did not hold this run

`src/run-task.ts:7082` is an unconditional loop, with no elapsed-time cap.
`STALL_WINDOW` is 5 at line 6999; lines 7039–7055 require five identical
readings, and a running check prevents a stall verdict. Other exits include
red/green at lines 7090–7098, freshness handoff at lines 7112–7130, recycle at
lines 7133–7136 and a stall at lines 7139–7141. The inter-poll await at line
7145 uses `everySec * 1000`, defaulting to six seconds at line 7068; its real
timer is defined at line 6672. H2 holds as a structural observation. It is
ruled out as this run's hang cause because the fixture produces terminal
success, not a moving pending rollup, and the run completed.

### H3: frozen Date.now

CLOCK-MOCK-RULING: H3's proposed exclusion is supported for this run: test/a-stale-gate-cannot-publish-a-verdict.test.ts:383,396 freezes Date.now at 1785000000000 throughout the implementation-run await, restoring it at :457, yet that test passed in 22.510490071 seconds and the process exited. The read spawn-bound code at src/run-task.ts:8046–8133 uses Date.now for elapsed fields (:8046,:8079,:8130), while its bound is a real setTimeout at :8051 and is cleared at :8132. CI waiting at :7079–7145 uses response states and real timers, with no Date.now-driven wait condition. No frozen-clock wait was observed.

The spawn-bound routine is the fix-rung routine; it does not explain a later
implementation-run wait merely because its elapsed fields use Date.now. The
implementation's injected withheld review returns at
`src/cli/commands/run-task-verb.ts:7894–7905`, before its fix rung begins.
`systemClock.now` does delegate to Date.now (`src/lib/clock.ts:30–33`), so the
mock is not isolated to the test's branch naming. This successful run rules
it out as a sufficient cause here, not as a universal claim about every
clock consumer in the repository.

### H4: the two earlier review cases finish; reader wiring differs

The real `runReview` case begins at test line 251 (line 254 constructs its
shim). Its await is line 267, and it explicitly supplies the throwing
freshness reader at lines 279–281. Production invokes that reader and
converts its exception to an unreadable result at
`src/cli/commands/review.ts:3578–3582`. The test completed in 0.819636597
seconds and checked the expected refusal.

The `reviewCommand` case starts at test line 348 and awaits at line 355.
It injects `fetchView`, `fetchHead`, `materialize`, `postReviewPending` and
`runReview` at lines 356–367. It does **not** inject a freshness reader.
Production installs a default reader at
`src/cli/commands/review.ts:4699`, but skips the own-start freshness call
because this caller replaces materialization and review without naming a
reader (`judgedByThisCode`, lines 4729–4735). The publication reader is
passed as an option at line 5526; the injected review returns its canned
withheld result without calling it. The default async reader exists at
`src/lib/self-sync.ts:1627` and would await service freshness at line 1636,
but its existence does not mean this test invokes it. This case completed
in 0.410485542 seconds. H4 is ruled out as an observed blocker; the stronger
claim that both cases inject every freshness reader is false.

## Limits of the finding

The supplied historical evidence contained 914 parsed ledger rows, with
newest timestamp `2026-12-28T19:24:02.604Z`, matching its supplied coverage
summary. Worker statements at `02:59:01.549Z` and `03:05:52.744Z` describe
all tests passing without process exit and the same behavior on original
sources. Those are historical reports, not per-test timing or handle-owner
measurements. This single completed sandbox run neither reproduces nor
identifies the cause of that earlier process non-exit. No await or leaked
handle is assigned ownership without a reproduction. No source/test changes
or scratch source copies were used, and no code fix is proposed here.

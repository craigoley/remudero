# Capture the last entered await and child result in the original failing environment

The W1-T14038 criterion 3 fixture stalled in the managed worker sandbox before the proof child started. The trace reached proof CPU admission without reaching the mock-clock tick or terminal publication.

original-environment=The original hang was reported from the W1-T16321 managed worker sandbox during verification of the W1-T14038 runReview cases. The reproduction used a new managed worker sandbox on Linux x86-64 with Node v24.24.0 and checkout revision `13cf897a01f2a95c1c34ae134c6093230db0c6db`. The original worker's exact launch state and raw failing trace were unavailable. [Original change](https://github.com/craigoley/remudero/pull/21889) · [Earlier sandbox investigation](../forensics/w1-t14038-runreview-hang.md)

bounded-run=`TMPDIR="$rmd_capture/case" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null timeout --signal=TERM --kill-after=1s 65s node --import tsx --import "$rmd_capture/trace.mjs" --import ./test/setup/tmp-hygiene.ts --test --test-reporter=tap --test-name-pattern='W1-T14038 criterion 3:' test/review/a-reviewer-run-past-its-models-observed-duration-tail-becomes-a-withheld-verdict.test.ts`. Started at 2026-12-23 10:41:15 UTC from the checkout root. The outer command exited 124 after 65.138 s. TAP ended at `Interrupted while running` before a test summary. [Capture excerpt](#capture-excerpt)

last-entered-await=`await (ports.sleep ?? sleepAsync)(ports.pollMs ?? PROOF_CPU_ADMISSION_POLL_MS)` was the last traced await entered, at event 248. Earlier waits at that line returned and repeated. The proof spawner's `admission ??= await admit(signal)` at event 201 remained pending through the bound. The first wait reading was width 1, one proof in flight, and four waiters ahead. [Admission wait](../../src/lib/test-slot.ts#L500) · [Pre-spawn admission](../../src/lib/review.ts#L3161) · [Capture excerpt](#capture-excerpt)

triggering-child-result=No proof child started. The last child to close was a fixture `gh` read, exit 0 with no signal at event 181. The preceding close was `git diff`, exit 128 with no signal at event 180. Review advanced past both closes into preliminary proof execution and then waited for CPU admission. The original incident's triggering child result remains unknown. [Capture excerpt](#capture-excerpt)

mock-clock-distinction=The earlier controlled probe injected an HTTP 502 on the terminal failure POST after the fixture's 101 ms mock-clock tick. It stalled in the subsequent 500 ms retry sleep. This capture kept the fixture responses intact and stopped before the tick and any terminal POST. The landed `terminal_error` representation carries an already-thrown error across run-child settlement. This run was still waiting before proof spawn when the outer bound expired. [Controlled probe](../forensics/w1-t14038-runreview-hang.md#candidate-causes) · [Terminal error change](https://github.com/craigoley/remudero/pull/14177)

recommendation=No implementation task from this capture. The recorded admission decision matches the available width and queue position, and the wait checks continued to run. The capture leaves open whether a later check would grant admission and whether the original incident waited at this point. [Admission decision](../../src/lib/test-slot.ts#L463) · [Capture excerpt](#capture-excerpt)

## Capture excerpt

The scratch preload used synchronous module hooks to add entry and successful-return markers to explicit awaits in the test file, `src/cli/commands/review.ts`, and `src/lib/{review,github-transport,worker,test-slot}.ts` before TypeScript transformation. It also logged the fixture's clock tick, numeric CPU wait readings, and asynchronous child starts and closes. Child records contain only a program name, command category, exit code, and signal. The quoted command's `rmd_capture` was a fresh private scratch directory for the preload and test temp files. The sanitized excerpt below retains the relevant events from the same test process. Event numbers are per process.

```text
143 child-start c5 git diff
179 child-start c6 gh read other
180 child-close c5 exit=128 signal=null
181 child-close c6 exit=0 signal=null
186 settle src/cli/commands/review.ts:2492
194 enter src/cli/commands/review.ts:2722
200 enter src/lib/review.ts:4718
201 enter src/lib/review.ts:3161
202 enter proof_cpu_wait width=1 in_flight=1 ahead=4 wait_ms=3
203 enter src/lib/test-slot.ts:500
206 enter src/lib/review.ts:8186
207 settle src/lib/test-slot.ts:500
...
247 settle src/lib/test-slot.ts:500
248 enter src/lib/test-slot.ts:500
outer_exit_status=124
elapsed_seconds=65.138
```

Two earlier runs at this revision used a 90-second bound. The narrower trace reached the fixture's outer `await runReview` and exited 124 after 90.177 s. The second trace reached the proof batch and CPU admission and exited 124 after 90.304 s. The December 16 investigation reported passing unmodified runs. The December 7 revision had a pre-spawn CPU admission wait, and the current revision uses a newer admission queue. The current capture leaves the original incident's trigger unresolved. [December 16 runs](../forensics/w1-t14038-runreview-hang.md#bounded-runs) · [December 7 proof spawner](https://github.com/craigoley/remudero/blob/ab38079b5538a3db9a6a8d5c47b908dfee4f83d0/src/lib/review.ts#L3084)

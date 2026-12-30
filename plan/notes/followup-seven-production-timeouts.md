# Seven production timeouts: evidence-limited diagnosis

Reviewed at b405b58570118290e7621491bb8f8d3da91cabc2 (two commits behind origin/main). The findings note is absent on origin/main; its classifier retains the same timeout policy.

## Evidence and limits

The staged ledger was parsed in full: 39,156 JSON rows, spanning the selected window 2026-12-23T02:12:19.002Z inclusive to 2026-12-30T02:12:19.002Z exclusive. The supplied coverage summary reports 245 gzip sources, one live source, no unread archives, and newest row 2026-12-30T02:04:34.543Z. There is no evidence for the remaining minutes of the window. The full parse is the positive control for the step census: zero rows have step `changed_files_cache.fetch_failed`. An independent line-oriented search also found no such step. This establishes absence in this selected extract only.

The available evidence is secondary:

- Extract line 319, `question.logged`, run `W1-T19933-1798564248943`, asks whether the seven timeouts were transient.
- Line 324, `fallback_push.cause`, same run, preserves the earlier worker report: all seven paginated pull-files children exhausted their 60-second budget. That report says the rows do not distinguish network I/O from other stalls and leaves production recurrence unverified. The enclosing row records a missing push, not a timeout event.
- Line 8635, `report.followups`, run `DAEMON-1798565101118`, and line 39098, `followup.harvested`, same run, preserve the unresolved question: the ledger rows showed timeouts without their underlying cause.

Neither the seven original rows nor their individual run logs are present. The report's run id must not be assigned to the seven original children. The labels below are unresolved inventory slots, not fabricated event identities or an inferred chronological order.

| Label | Original run id / ledger step | Cause evidence | Classifier verdict | W1-T19933 coverage |
| --- | --- | --- | --- | --- |
| timeout-1 | Unavailable / unavailable | Only aggregate report of 60-second pull-files budget exhaustion; underlying cause unknown | Individual verdict unverified; bare budget text alone → strike | Reported pull-files class; individual membership unverified |
| timeout-2 | Unavailable / unavailable | Only aggregate report of 60-second pull-files budget exhaustion; underlying cause unknown | Individual verdict unverified; bare budget text alone → strike | Reported pull-files class; individual membership unverified |
| timeout-3 | Unavailable / unavailable | Only aggregate report of 60-second pull-files budget exhaustion; underlying cause unknown | Individual verdict unverified; bare budget text alone → strike | Reported pull-files class; individual membership unverified |
| timeout-4 | Unavailable / unavailable | Only aggregate report of 60-second pull-files budget exhaustion; underlying cause unknown | Individual verdict unverified; bare budget text alone → strike | Reported pull-files class; individual membership unverified |
| timeout-5 | Unavailable / unavailable | Only aggregate report of 60-second pull-files budget exhaustion; underlying cause unknown | Individual verdict unverified; bare budget text alone → strike | Reported pull-files class; individual membership unverified |
| timeout-6 | Unavailable / unavailable | Only aggregate report of 60-second pull-files budget exhaustion; underlying cause unknown | Individual verdict unverified; bare budget text alone → strike | Reported pull-files class; individual membership unverified |
| timeout-7 | Unavailable / unavailable | Only aggregate report of 60-second pull-files budget exhaustion; underlying cause unknown | Individual verdict unverified; bare budget text alone → strike | Reported pull-files class; individual membership unverified |

A separate directly observed timeout at extract line 13333 is run `DAEMON-1798565101118`, step `log_request.pass_failed`, timestamp 2026-12-29T18:22:30.644Z. Its error names a `gh api` ops-repository Git tree read stopped at its 60000ms loop-available budget. That is another class, not a pull-files read, and cannot substitute for any of the seven. Its message establishes budget exhaustion, not why the child stalled. That error text alone would classify as strike; the row records no classifier invocation or verdict.

## Classifier and retry path

`FailureSignal` in `src/lib/classify.ts:38–50` carries no timedOut field. `classifyFailure` at lines 87–94 returns transient for `apiError`, matching transient text (including ETIMEDOUT, ECONNRESET and HTTP 5xx), or an ambiguous CI conclusion. `TIMED_OUT` CI conclusions remain transient, exactly as on origin/main. With none of those signals, a timeout reaches classify as STRIKE (the returned literal is `strike`). A bare loop-budget exhaustion message does not match the transient patterns. This is a conditional classifier result, not evidence that production called the classifier or charged a strike for these events.

`LoopBoundedChildTimeout` (`src/lib/loop-bounded-child.ts:27–48`) preserves signal, stdout and stderr; its budget-exhaustion message alone cannot distinguish a network stall from another child stall. Any matching stderr supplied to the classifier could change the verdict, so missing original text prevents individual verdicts.

The production cache producer (`src/lib/changed-files-cache.ts:115–125`) runs the paginated pull-files read and retries once only for `LoopBoundedChildTimeout`. Its final rejection handler (lines 215–217) logs repository, PR and error under `changed_files_cache.fetch_failed`; it does not call `classifyFailure`. The retry is driven by the typed exception independently of classifier policy. The W1-T19933 suite `test/ci/scout-changed-files-cache-fetch-failed-w1-t19933.test.ts` covers retry success, no retry for other failures, and exhausted retry logging/cooldown. Its injected child outcomes prove behavior, not recovery of the seven production events. The aggregate report places all seven in this covered class, but the selected extract cannot independently establish that membership for each event.

## Conclusion

The classifier hole is loss of structured child-timeout information at the FailureSignal boundary: absent matching text or an ambiguous CI conclusion, a child timeout falls through to strike. This policy gap does not establish that these seven were transient, nor that they consumed strikes; the cache handler itself does neither classification nor strike accounting. No classifier change is made, no golden is minted, and no task is filed.

overall: undetermined from the available original-event evidence. All strike is the conditional answer for seven bare budget-exhaustion messages with no other signals; all transient or mixed cannot be established either. Choosing an unconditional answer among those three would invent evidence. Individual run ids, ledger steps, causes and classifier inputs remain unavailable.

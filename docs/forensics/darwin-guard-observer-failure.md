# Darwin guard-observer failure

CPU contention reproduced the same pending-receipt assertion on the saved revision and the merge base.

## Failing assertion

On saved revision `d942868845545151b58bd5beff28555299aa096c` and merge base
`4ce5a9d1557ac5d4f9ada4cfd88c8baeadb8a65a`, the TAP stack identifies
`test/a-test-slot-holder-whose-heartbeat-stopped-is-reclaimed.test.ts:644:12`.
The failing call is `assert.equal(result.state, state, result.reason)` in the first
fixture case, which expects `open` from exit 0 and stdout `812\n`. Both revisions
reported `ERR_ASSERTION` with the same message. [Assertion](../../test/a-test-slot-holder-whose-heartbeat-stopped-is-reclaimed.test.ts#L644)

```text
lsof failed: Error: lsof observation pending; no terminal receipt yet

'unknown' !== 'open'
```

The test and `src/lib/test-slot-mutation.ts` have identical Git blobs at both
revisions and at inspected `origin/main` (`a22d02476360aacd204a0a6e642c1e3bd8744de9`).
The TAP above comes from the reruns below. The original failing TAP was unavailable
for comparison.

## Repeated runs

Ran each revision from its own Git archive on Linux x86-64 with Node v24.23.0,
tsx 4.23.15 and a private `TMPDIR`. The test selects the Darwin probe explicitly
and executes its own Node-backed fake `lsof`. Each invocation reported
`# tests 1` and named the selected test in TAP.

```sh
node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts \
  --test-name-pattern='W1-T9928: the darwin guard observer reads terminal receipts' \
  test/a-test-slot-holder-whose-heartbeat-stopped-is-reclaimed.test.ts
```

| Condition | Saved revision fail count | Merge base fail count | TAP result |
| --- | ---: | ---: | --- |
| Scoped test under ambient host load | 0/20 | 0/20 | All passed |
| Ambient load with guard identity and receipt tracing | 0/3 | 0/3 | Every observed replacement had a new identity |
| Receipt helpers at nice 19 on one CPU with one normal-priority busy loop | 0/1 | 0/1 | All passed |
| First receipt helper at Linux `SCHED_IDLE` on one CPU without added busy loops | 0/2 | 0/2 | All passed |
| First receipt helper at Linux `SCHED_IDLE` on one CPU with two normal-priority busy loops | 3/3 | 3/3 | Line 644. Pending receipt on 3/3 saved and 1/3 base. Terminal `SIGTERM` on the other two base runs. |
| Controlled late write of a successful receipt | 2/2 | 2/2 | Line 644 with the pending-receipt message |
| Controlled reuse of the old guard identity | 2/2 | 2/2 | Line 659 with `the old terminal receipt cannot judge a replacement`, actual `closed`, expected `unknown` |
| Controlled missing `lsof` | 2/2 | 2/2 | Line 644 with `lsof failed: Error: lsof exited ENOENT`, actual `unknown`, expected `open` |

The scheduling runs used a temporary preload to wrap the receipt helper's launch
with `taskset -c 0` and either `nice -n 19` or `chrt --idle 0`. The tracked test and
probe code ran byte-for-byte from each archive. The fault controls used the
preload to hold the first receipt write for 10.25 s after the callback, keep the
old guard in place until its silent-1 receipt was ready, or set the first helper's
`PATH` to a nonexistent directory.

## Candidate causes

- **Poll deadline elapsed.** The test polls for 10 s and then compares the state
  even if the reason is still pending. The contention rows reproduce that result
  on both revisions. In every late-write control, the helper wrote status 0,
  stdout `812\n` and empty stderr 10.42–10.90 s after launch, after the assertion
  had already failed. The failure is a timing race under load. [Poll loop](../../test/a-test-slot-holder-whose-heartbeat-stopped-is-reclaimed.test.ts#L629) · [Receipt read](../../src/lib/test-slot-mutation.ts#L82)
- **Guard identity reused.** The loaded failures occurred on the first fixture
  case, before the test recreated the guard. Retaining the original identity and
  giving it a ready silent-1 receipt failed at line 659 with a stale `closed`
  result. [Identity check](../../src/lib/test-slot-mutation.ts#L60) · [Replacement assertion](../../test/a-test-slot-holder-whose-heartbeat-stopped-is-reclaimed.test.ts#L655)
- **Fake `lsof` failed to exec.** The pending-receipt failures had no terminal
  status at the comparison. The missing-executable control produced a terminal
  `ENOENT` receipt and a different message at the same line. The two loaded base
  runs with a terminal `SIGTERM` receipt had a third message,
  `lsof failed: Error: lsof exited SIGTERM`. That result is consistent with the
  helper's separate 2 s `execFile` timeout. [Helper timeout](../../src/lib/test-slot-mutation.ts#L40) · [Terminal error mapping](../../src/lib/test-slot-mutation.ts#L124)

## Implement follow-up

Make the integration fixture wait for terminal receipt completion within the
runner's test budget and report a receipt deadline separately from a terminal
`lsof` failure. Keep the synchronous blocked-loop assertion and verify the
fixture under CPU contention and with a deliberately missing receipt.

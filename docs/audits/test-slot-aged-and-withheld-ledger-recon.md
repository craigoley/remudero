# Test-slot aged holds and withheld reclaims

This audit traces when a waiter reports an aged hold or withholds reclaim, and how those rows reach the ledger.
Source snapshot `9ef5d950ff1fea5be4cae538d4f04bc199282093`.

## Emit sites

| Event | Site | Decision |
| --- | --- | --- |
| `test_slot.owner_aged` | `src/lib/test-slot.ts:2827` | `retainUnknown` reports a foreign hold whose heartbeat has passed the age bound and whose end has yet to be established. The row records the missing evidence and the steps for recovery from the owner lane. |
| `test_slot.reclaim_withheld` | `src/lib/test-slot.ts:2890` | For a same-host owner in a different PID namespace with a complete recorded cgroup identity, a `live` or `unknown` tree result emits the row. `live` retains the hold. `unknown` proceeds to the aged namespace checks and can also produce `test_slot.owner_aged` for the same hold. |
| `test_slot.reclaim_withheld` | `src/lib/test-slot.ts:2921` | In the local `isStale` arm, a record with a valid heartbeat cadence or a work identity requires evidence about its reserved work after the owner PID is gone or reused. The row records a `live` or `unknown` result and the reclaim is withheld. |

`judgeTestSlotHoldAge` uses three recorded heartbeat intervals for a valid cadence and a
90-minute lease otherwise. The age check applies across a host or PID namespace boundary
and skips records whose boot is known to differ. Both withheld emitters carry the evidence
state, coverage, and reason. See `src/lib/test-slot.ts:64`, `src/lib/test-slot.ts:71`,
`src/lib/test-slot.ts:2047–2073`, and `src/lib/test-slot.ts:2882–2924`.

## Deduplication

`testSlotAcquisition` starts a `testSlotPolls` generator, which creates its own `observed`
set before polling. Deduplication is per acquisition and per observation key. The aged key
is `aged:${i}:${held.ownerNonce}`, where `i` is the slot number. Once a waiter observes a
qualifying unchanged hold, that acquisition emits one `test_slot.owner_aged` diagnostic
and calls the ledger writer once for that hold across all polls. A successful append yields
one durable row. A new acquisition gets a fresh set and can emit again. The withheld keys
also include evidence state and reason, so changed evidence can produce another row.
See `src/lib/test-slot.ts:2245–2254`, `src/lib/test-slot.ts:2302–2314`,
`src/lib/test-slot.ts:2825–2828`, `src/lib/test-slot.ts:2890`, and `src/lib/test-slot.ts:2921`.
The existing multi-poll test asserts one aged row reaches the writer. See
`test/ci/suites/test-slot-aged-and-withheld-rows-also-reach-the-ledger.test.ts:43–60`.

## Default ledger writer

`writeTestSlotLedgerRow` writes nothing without an installed config. It returns when
`configPath()` is absent. With a config present it loads the config and appends to
`<config.root>/state/ledger.ndjson`. See `src/lib/test-slot.ts:1919–1922`,
`src/lib/config.ts:343–345`, and `src/lib/ledger-path.ts:27–29`. The test
“W1-T15113: the default writer appends to the configured live ledger and writes nothing without a config”
checks for `ENOENT` before installing a fixture config and reads back one row afterward.
See `test/ci/suites/test-slot-aged-and-withheld-rows-also-reach-the-ledger.test.ts:106–122`.

`observeOnce` records the key and logs the diagnostic before calling the writer with
`slot_path`, `owner_pid`, `waiter_pid`, and `reason`. A throwing writer is caught and
reported as `test_slot.ledger_unwritten` through `cleanupLog`, with the event name and
error. The slot decision proceeds unchanged. The recorded key also prevents later polls
from retrying that write for the same observation. See `src/lib/test-slot.ts:2281–2288`
and `src/lib/test-slot.ts:2304–2316`. The existing throwing-writer test checks that the
waiter still reaches `wait_bound_exceeded` and emits one failure diagnostic. See
`test/ci/suites/test-slot-aged-and-withheld-rows-also-reach-the-ledger.test.ts:89–104`.

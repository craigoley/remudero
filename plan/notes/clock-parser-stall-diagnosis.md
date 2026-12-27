# Clock and parser ownership of daemon loop stalls

The W1-T187 console parser stall did not appear in the sampled daemon profiles.
Status ledger parsing was the most common parser owner. Blocking sleep in the
GitHub transport was the most common clock owner.

## Evidence window

The staged ledger covers `2026-12-13T20:23:32.332Z` inclusive through
`2026-12-27T20:23:32.332Z` exclusive. A streaming recount of the staged NDJSON
found 113,604 profiles and agreed with the extraction summary. The summary
reports one live source, zero plain archives, 291 gzip archives, and zero unread
archives. Profiles appear in all 337 UTC hours touched by the window. The first
row was at `2026-12-13T20:24:12.972Z` and the newest was at
`2026-12-27T20:20:32.315Z`, three minutes before the cutoff.

## Leading self-time owner

Each `daemon.loop_stall_profile` row counts once. The profiler ranks `top_frames`
by self-time before rounding to milliseconds, so the first entry owns the row,
including when displayed times tie. Use its recorded `module`, or the source
path from `url` when `module` is absent, together with its function name. The
counts describe where the watchdog sampled the thread. A thread waiting for CPU
or I/O can be sampled in the same frame. [Profiler](../../src/lib/loop-stall-profiler.ts)

| Class | Leading frame owner | Profiles |
| --- | --- | ---: |
| Clock | GitHub transport blocking sleep (`defaultBlockingSleepSync`) | 774 |
| Clock | Clock reads and helpers (`clock.ts`, native `now`, Node performance clock) | 109 |
| Clock | Node timers, including `listOnTimeout` and `_unrefTimer` | 52 |
| Clock | Other named sleeps and cadence waits | 8 |
| Parser | Status ledger `parseLedgerContent` | 4,349 |
| Parser | Host-memory `parseSamples` | 2,555 |
| Parser | Task lookup canonical parse and validation | 2,444 |
| Parser | Ledger union `parseObject` | 1,135 |
| Parser | V8 `RegExp:` frames | 442 |
| Parser | YAML decoding and plan parsing | 288 |
| Parser | Other named parsers and text scanners | 927 |
| Other | Garbage collector | 37,294 |
| Other | `spawn` | 16,744 |
| Other | Remaining leading frames | 46,469 |
| Other | Empty `top_frames` | 14 |

Clock covers timer machinery, clock helpers, and named sleep or pacing
functions. Parser covers JSON and YAML decoding, regex execution, and named
text or ledger scanners. It includes task lookup's `malformedSnapshot`,
`matchCells`, `canonicalParseVerdict`, and `hashedParseVerdict`, which perform or
support canonical plan validation. It also includes `runClocks` because that
function parses timestamps from existing ledger rows. Other covers all remaining
frames, including generic reads, serialization, and ambiguous labels. A parser
elsewhere in the stack does not change the leading frame's class.

**STALL-CLASS-TOTALS** — 943 clock + 12,140 parser + 100,521 other = 113,604 profile rows.

## Profiler failures

**PROFILE-FAILED-REASONS** — 0 `daemon.loop_stall_profile_failed` rows in the window. There are no timestamps or reasons to list.

Both steps were selected in the extract. The profiler emits its failure with a
`reason`, and the daemon's tick observer also emits that step with a `reason`
if handing off the lag reading throws. [Profiler](../../src/lib/loop-stall-profiler.ts) · [Daemon](../../src/lib/daemon.ts)

## Console recurrence

W1-T187 was the console stall where `projectPlan` caused `deriveStatus` to read
and parse the entire ledger once per task. The current `projectPlan` reads once
and shares the same ledger rows across derivations. [Incident record](../tasks.yaml#L2210) · [Projection](../../src/lib/status.ts#L4520)

The recurrence check looked at self-time frames, inclusive frames, ranked
callers, and direct caller links for console and board ownership, the status
projection, and its ledger readers. It found zero console-owned parser frames
or direct parser-to-console caller pairs. The 15 frame entries with an explicit
console label were Node logging frames. Seven profiles named the status
`projectPlan` alongside `run-task-verb.ts` in the inclusive stack. All seven
were led by `spawn`, and none named the status `parseLedgerContent` or
`readLedgerLines` in the recorded frames or callers. As a positive control, the
same scan found ledger-union `parseObject` in 7,736 profiles and status
`parseLedgerContent` in 15,090.

**Verdict.** The sampled daemon profiles show no recurrence of W1-T187 in
this window. The frame lists are capped at five entries per ranking. Serve
emits its own `runtime.loop_stall_profile` rows, which are outside this extract,
so the verdict is limited to the daemon evidence. [Serve profiler](../../src/lib/serve.ts#L3387)

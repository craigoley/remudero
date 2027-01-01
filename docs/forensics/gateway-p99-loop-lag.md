# Gateway p99 loop-lag attribution

The offending histogram is identifiable, but the available profiles cannot establish what caused its elevated p99.

## Replay coverage

The task's originating feedback is the reopened gateway alert, rather than the earlier feedback with the same fingerprint.
Its first-seen time selects one `incident.event` with `template_id: invariant.loop-lag` and source `gateway`.
That event reports **p99 656.4 ms over six samples**, with a 500 ms bound.
The reconnaissance example reporting 705.7 ms and the firing examined by W1-T18856 are different events.

All times below are relative to **T**, the evaluation time encoded by the selected event's producer.
The event was written at T + 7 ms. Private feedback identifiers, hostnames, process identifiers and ledger rows are omitted.

The replay parsed all 177,602 rows in the task's staged extract and checked their timestamps against its summary.
The counts agree: 12,836 `incident.event`, 19,894 `runtime.loop_lag`, 144,872 `runtime.loop_stall_profile`, and zero `runtime.loop_stall_profile_failed`.
The nonempty populations provide positive controls for the selected corpus.
Zero failure rows means none was recorded in this selection; it does not prove uninterrupted profiling.

The extract starts about 12 days, 2 hours and 44 minutes before T and ends about 45 hours and 16 minutes after T.
Its newest row precedes the exclusive endpoint by 1.732 seconds.
The staging summary records one live source, zero plain sources, 354 gzip sources, and no unread archives.
These source counts are the daemon's extraction coverage, not an independent scan of the host ledger.
The summary supplies no per-source bounds or historical live-tail membership.

The current [`evaluateIncidentInvariants`](../../src/lib/incident-invariants.ts) selects rows with timestamps strictly after the lower bound and at or before T.
The loop-lag rule reads lag and profile steps. It applies no host or process filter.
Both windows must breach; the published message comes from the long window.
Each window uses the highest histogram p99, rather than averaging p99 values or merging histograms.
Its separate maximum-stall condition requires `maxMs > 30000`.

| Selection at T | Lag rows | Profile rows | Highest p99 | Highest maximum | Replay result |
| --- | ---: | ---: | ---: | ---: | --- |
| Short window, (T − 75 s, T] | 2 | 0 | 656.4 ms | 2317.4 ms | Breaches through p99 |
| Long window, (T − 900 s, T], complete staged union | 15 | 92 | 656.4 ms | 2317.4 ms | Breaches through p99 |
| Long window, emitting host and process only | 2 | 0 | 656.4 ms | 2317.4 ms | Diagnostic subset; not an evaluator filter |

Calling the production evaluator on the staged union reproduces the breach and p99, but reports 15 samples rather than six.
Calling it on the emitting generation alone reports two samples. Neither selection reproduces the original message's sample count.
Thirteen long-window lag rows belong to another host/process pair; archive membership does not establish their presence in the emitting monitor's ledger view.
The monitor's [`createLiveLedgerTail`](../../src/lib/live-ledger-tail.ts) begins with its live file and retains subsequently observed rows across rotations.
An archive union cannot reconstruct that historical view without its membership evidence.

The last preceding lag row from the other host/process pair is at T − 171.941 s.
The next selected lag row is at T − 60 s, leaving a 111.941-second gap between ledger timestamps.
No emitting-generation lag row is available earlier in the long window.
The selected steps contain no generation-start record to distinguish startup from missing sampling or extraction coverage.
The available rows therefore identify the p99 source, but do not certify the original six-row evaluation population.

**Historical evidence request:** use the authorized daemon ledger-evidence staging route to supply the incident slice from T − 15 minutes through T + 5 minutes.
This request spans 20 minutes, below the one-day limit.
Include the four selected steps, source-specific coverage, and evidence identifying the six rows visible to the emitting monitor.
Preserve the generation boundary when retrieving that evidence.
The installed `LedgerEvidenceSpec` accepts a trailing `window_days` and step/run selectors; it exposes no historical start/end fields.
No historical request was submitted through an invented option or direct host-state access; fulfillment requires the authorized daemon route.

## Offending histogram

There is **one** eligible row with p99 656.4 ms in the staged long window, and it also belongs to the short window.
No other eligible lag row ties that p99.

| Lag row relative to T | p99Ms | maxMs | windowMs | Meaning |
| --- | ---: | ---: | ---: | --- |
| −60 s | 656.4 | 2317.4 | 59997 | Unique highest p99; supplies both windows' breach |
| 0 s | 301.7 | 2317.4 | 119997 | Confirms the same retained maximum, but its p99 is below the bound |

The offending histogram covers approximately **(T − 119.997 s, T − 60 s]**.
These endpoints use the ledger timestamp and recorded duration; its producer timestamp is 1 ms earlier than its write timestamp.
Exact histogram reset and sample boundaries were not persisted.

[`createEventLoopLagMonitor`](../../src/lib/daemon-health.ts) resets only after a reading spans at least 60,000 ms.
The 59,997 ms reading does not reset it. The 119,997 ms reading includes that preceding interval before resetting.
The repeated 2317.4 ms maximum therefore does not establish a second stall.
The next reading, at approximately T + 60 s, has p99 120.5 ms over 59,999 ms.
That shows the later histogram was below the bound, without locating recovery within the offending window.

The current `stallTopFrames` lookup runs only for the highest maximum exceeding 30 seconds.
Neither eligible maximum reaches that threshold.
In [`startIncidentInvariantsMonitor`](../../src/lib/serve.ts), profile linking also requires a candidate near that separate maximum-stall threshold.
Absent `top:` text and absent shared run identifiers therefore do not establish absent profiles for this p99 alarm.

## Blocker verdict

**Attribution remains inconclusive.** No frame, stage or pressure mechanism can be assigned to the elevated p99 from this evidence.

Matching the emitting host and process yields 119 lag rows and **670 profile rows** across the staged generation, with zero recorded profiler failures.
Its first available lag row is the offending reading. Its first available profile is written at T + 6.630 s.
There are no profile writes inside the offending histogram interval.
Six profiles arrive within five minutes after the histogram ends; all 670 arrive within the following day.
The comparison inspected that entire available generation for delayed writes, rather than requiring a shared run identifier.

No profile in that generation matches the 2317.4 ms maximum within the monitor's duration tolerance of about 42.3 ms.
That leaves the maximum unattributed; it does not prove the profiler missed every elevated delay contributing to p99.
None of the generation's profile rows persists recovery timestamps.
The profiler computes recovery time and passes it to the sink, but ordinary standalone profile writes retain delivery time instead.
Consequently, delayed profiles cannot be assigned to this histogram by recovery time.

The first six later writes show several distinct activities and pressure signals:

| Write relative to T | lag_ms | profiled_ms | unprofiled_ms | cpu_ms | run_queue_ms | Process major faults | Sampled activity |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| +6.630 s | 1832 | 23 | 1823 | 826 | 845 | 900 | Anonymous frames in `board-worker.ts` |
| +6.632 s | 764 | 90 | 679 | 192 | 203 | 244 | `hostFileParts` view computation; `parseLedgerContent` contributes 32 ms self time |
| +87.120 s | 1363 | 667 | 685 | 249 | 720 | 2866 | `drainWrites`, including `update` |
| +140.804 s | 941 | 1 | 940 | 1 | 941 | 0 | No ranked frame |
| +157.161 s | 747 | 72 | 681 | 681 | 70 | 5 | `redeliverFailed` and delivery-log work |
| +188.478 s | 1051 | 381 | 712 | 351 | 650 | 199 | Host/account view computation, ledger parsing and garbage collection |

All six report `sync_spawn_ms: 0`. This applies to those heartbeat intervals, not the whole offending histogram.
Profiled and unprofiled durations use different sampling boundaries; their rounded values are not an exact additive accounting of `lag_ms`.
The CPU and run-queue fields span a heartbeat gap, including up to one normal heartbeat period.
Major faults count the whole process, not just the main thread, and do not distinguish file paging from swap.

These profiles establish that profiling worked in the same generation and that sampled work, scheduling delay and paging warrant comparison.
They do not establish that any listed activity caused the offending histogram's elevated delays.
These later profiles use an adaptive bound of 676 ms, above the offending p99 of 656.4 ms.
Their presence does not guarantee coverage of the delays responsible for that percentile; the bound during the histogram is unknown.
In particular, a nearby `drainWrites` frame or delivery-log frame cannot identify this alarm's blocker.
Even a matching maximum would explain one stall, rather than the distribution underlying p99.
The stored histogram has no sample count or buckets from which to associate all elevated delays with profiles.

The smallest corrective follow-up is a bounded attribution capture, before choosing a code-path remedy:

1. Persist each profile's existing recovery timestamp and generation identity, alongside its delivery timestamp.
2. Record histogram start/reset boundaries, sample count, and buckets covering delays above 500 ms.
3. Capture delays above 500 ms throughout that bounded window, with profiles and their CPU, run-queue and process-fault deltas.

This capture would distinguish repeated synchronous application work from scheduler pressure and paging during the actual p99 window.
If the historical slice cannot recover the six-row membership and recovery timing, repeat this capture on the next p99 breach.
The evidence does not support changing a named blocker or a threshold yet.

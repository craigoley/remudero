# Why the architecture fixture overruns the census suite child's backstop (W1-T18195)

Measured 2026-12-24 at HEAD `80712a199a`, clean checkout, Node v24.24.0, 8 cores, shared and busy host.
No bound, pin, timeout or source file was changed.

## Answer

`test/architecture-fitness.test.ts` does more scanning than one 120000 ms child can hold on this host. Its
dependency-cruiser spawns run one after another and summed to 260801–526912 ms, 2.17 to 4.39 times
`CENSUS_SUITE_CHILD_TIME_BOUND_MS` (120000 ms). The limit that bound was the whole-child backstop. No single
spawn reached its own 120 s timeout.

The load was high in every run (1-minute load 34–60 as sampled at each spawn), so these numbers do not say how long the file takes on
an idle host.

## Method

The file was run alone through `runCensusSuitesViaChild` in `scripts/census-precheck.mjs` with its default
runner (`runCensusChild`), priority wrapper and judged reporter. A driver and a preload kept outside the
repository saved the child's TAP and timed each `spawnSync` / `execFileSync` in the test process.

- The child was `node --test --test-timeout=<bound> --test-concurrency=1 --test-reporter=tap` with the `tsx`,
  `tmp-hygiene` and pool-run imports, read from the running processes. It ran at niceness 19, because the
  measuring shell was already at 10 and the wrapper adds 10. A census started from an un-niced shell may be faster.
- run1–run3 passed `timeoutMs: 1800000`, so that every test finishes and reports. This changes only the outer
  bound and `--test-timeout`; the file's own spawn timeouts stay.
- bound1 passed no override, so the real 120000 ms applied.
- The preload is one difference from a real census child. It adds one log line per spawn.

## Host load per run

| Run | Bound | Start (UTC) | 1/5/15 min load at start | at end | CPU PSI `some avg10` start / end | Outcome |
|---|---|---|---|---|---|---|
| run1 | 1800000 ms (measurement only) | 11:52:41 | 48.62 / 46.54 / 47.67 | 56.84 / 53.41 / 50.6 | 87.50 / 90.29 | 14/14 pass, 567439 ms |
| run2 | 1800000 ms (measurement only) | 12:02:09 | 56.84 / 53.41 / 50.6 | 36.68 / 44.6 / 47.68 | 90.29 / 78.58 | 14/14 pass, 327425 ms |
| run3 | 1800000 ms (measurement only) | 12:07:37 | 36.06 / 44.34 / 47.58 | 37.91 / 40.48 / 45.17 | 78.58 / 85.98 | 14/14 pass, 267668 ms |
| bound1 | 120000 ms (real) | 12:12:05 | 37.91 / 40.48 / 45.17 | 46.99 / 42.23 / 45.18 | 85.98 / 88.99 | stopped at 121251 ms |

## Raw TAP duration_ms per test

### run1

```
ok 1  duration_ms: 8.944647
ok 2  duration_ms: 3922.023434
ok 3  duration_ms: 2418.745946
ok 4  duration_ms: 1186.620824
ok 5  duration_ms: 56439.981982
ok 6  duration_ms: 94417.20543
ok 7  duration_ms: 98809.272048
ok 8  duration_ms: 7039.593853
ok 9  duration_ms: 115286.046289
ok 10  duration_ms: 148578.471479
ok 11  duration_ms: 972.191511
ok 12  duration_ms: 13707.090292
ok 13  duration_ms: 17417.631265
ok 14  duration_ms: 2356.224649
# duration_ms 566425.398277
```

### run2

```
ok 1  duration_ms: 242.866452
ok 2  duration_ms: 5531.459973
ok 3  duration_ms: 11252.209343
ok 4  duration_ms: 3650.198534
ok 5  duration_ms: 69844.2161
ok 6  duration_ms: 61569.618417
ok 7  duration_ms: 36860.914907
ok 8  duration_ms: 957.538034
ok 9  duration_ms: 56527.491572
ok 10  duration_ms: 73026.753375
ok 11  duration_ms: 192.384425
ok 12  duration_ms: 4235.793373
ok 13  duration_ms: 751.552957
ok 14  duration_ms: 175.287471
# duration_ms 326806.247842
```

### run3

```
ok 1  duration_ms: 2.686487
ok 2  duration_ms: 1087.369254
ok 3  duration_ms: 1148.48411
ok 4  duration_ms: 789.971043
ok 5  duration_ms: 39864.343541
ok 6  duration_ms: 42407.276899
ok 7  duration_ms: 55147.672351
ok 8  duration_ms: 1700.916226
ok 9  duration_ms: 68847.74509
ok 10  duration_ms: 52490.733427
ok 11  duration_ms: 566.274578
ok 12  duration_ms: 1977.52391
ok 13  duration_ms: 610.489592
ok 14  duration_ms: 103.649251
# duration_ms 267389.851245
```

Test names by number:

1. W1-T16488 criterion 1: npm run depcruise runs dependency-cruiser's own CLI and nothing reaches into its internal modules
2. depcruise BLOCKS a planted src/lib -> src/spike.ts import: nonzero exit, citing lib-no-spike-or-cli
3. depcruise BLOCKS a planted src/lib -> src/run-task.ts (CLI) import: nonzero exit, citing lib-no-spike-or-cli
4. depcruise is a clean fixture (no spike/CLI import from src/lib): zero exit, no rule cited
5. depcruise over remudero's OWN src tree is clean today (the rule is live, not just fixture-tested)
6. W1-T10946: the default full-source architecture scan completes within its unchanged heap bound
7. W1-T16488 criterion 2: the default full-source scan loads SWC and matches a scan that counts every SWC parse
8. W1-T16488 criterion 3: every planted forbidden import is still detected by the default scan
9. W1-T10946: planted forbidden imports remain detected and removal of the memory fix restores the measured retention failure
10. W1-T16464: the installed dependency-cruiser bounds syntax-tree retention itself, so its native scan of a large chain finishes within the heap bound
11. no serve test returns a bare (un-awaited) page.<method>(...) — the teardown-race anti-pattern is forbidden fleet-wide
12. no test imports a mutated module copy from outside the project root — the coverage-record anti-pattern is forbidden fleet-wide
13. no test compiles the real src graph as CommonJS through a generated module outside an ESM scope — the <define:import.meta> record is forbidden
14. W1-T16377 criterion 3: no scripts/*.mjs file passes a src .ts path to a createRequire()-made require
bound1 reported no test at all. Its whole TAP was the version line and
`# Interrupted while running: test/architecture-fitness.test.ts`, so it has no per-test `duration_ms`.

## Wall time by dependency-cruiser spawn

Spawns are matched to tests by call order, which is the file's source order. Test 7 also starts one `node -e`
child that must fail to load the rules without SWC; it is not a scan and is not timed. Tests 1 and 11–14 start
no dependency-cruiser process. `largeChainScan` is one `architectureScan` call over the 60-file chain.

| Test | Spawn | Tree scanned | run1 ms | run2 ms | run3 ms | bound1 ms |
|---|---|---|---|---|---|---|
| 2 | runDepcruise | planted fixture | 3921 | 5514 | 1086 | 1077 |
| 3 | runDepcruise | planted fixture | 2414 | 11250 | 1147 | 780 |
| 4 | runDepcruise | clean fixture | 1186 | 3620 | 789 | 1054 |
| 5 | runDepcruise | real src (no timeout) | 56438 | 69837 | 39861 | 28996 |
| 6 | defaultScan | real src | 94299 | 61519 | 42204 | 35647 |
| 7 | hookedScan count | real src | 98262 | 36476 | 53161 | not finished |
| 8 | architectureScan | planted fixtures | 7025 | 950 | 1672 | not finished |
| 9 | architectureScan | planted fixtures | 3852 | 1167 | 1362 | not finished |
| 9 | hookedScan count | planted fixtures | 5660 | 1152 | 1906 | not finished |
| 9 | largeChainScan | 60-file chain | 42780 | 18162 | 35983 | not finished |
| 9 | hookedScan retain | 60-file chain, must abort | 50617 | 34126 | 28024 | not finished |
| 9 | architectureScan | compact 60-file chain | 11994 | 1749 | 1188 | not finished |
| 10 | largeChainScan | 60-file chain | 72104 | 28232 | 23014 | not finished |
| 10 | hookedScan count | 60-file chain | 76360 | 44554 | 29404 | not finished |
| all | **sum** | | **526912** | **318308** | **260801** | 67554 (5 finished) |
| | sum ÷ 120000 ms | | 4.39 | 2.65 | 2.17 | |
| | share of the file's TAP duration | | 93.0% | 97.4% | 97.5% | |
| | longest single spawn | | 98262 | 69837 | 53161 | 35647 |

Tests 5, 6 and 7 each scan the whole `src` tree. Tests 9 and 10 scan the 60-file large-syntax chain.

## Which 120-second bound binds

| Bound | Where | Scope | In these runs |
|---|---|---|---|
| Backstop `CENSUS_SUITE_CHILD_TIME_BOUND_MS` | `scripts/census-precheck.mjs` | the whole child; also passed as `--test-timeout` | **binds**: bound1 stopped at 121251 ms with `native step exceeded 120000 ms` |
| Pin `childTimeBoundMs = 120_000` | `src/run-task.ts`, `fixCensusSnapshotSteps` | the fix lane's snapshot budget check | not exercised |
| `defaultScan` timeout `120_000` | `test/architecture-fitness.test.ts` | one spawn | not reached; longest 94299 ms |
| `architectureScan` timeout `120_000` | `test/architecture-fitness.test.ts` | one spawn | not reached; longest 72104 ms |
| `hookedScan` timeout `120_000` | `test/architecture-fitness.test.ts` | one spawn | not reached; longest 98262 ms |
| `runDepcruise` | `test/architecture-fitness.test.ts` | one spawn | sets no timeout |

In bound1 the first five spawns finished in 67554 ms and test 7's full-tree `hookedScan` was still running
when the backstop fired.

The per-spawn timeouts are not far away. In run1 the two longest full-tree spawns were 94299 and 98262 ms,
so more load could reach them.

The `--test-timeout` value equals the backstop. In run1, test 10 took 148578 ms and test 9 115286 ms, although no
spawn inside either reached 120000 ms. What Node's per-test timeout would do to test 10 was not measured.

## What the census does with this file (read from code, not run end to end)

- The file has a `structural` triggered entry, and `discoverSourceTextReaders` also returns it as a
  census-shaped reader of `src/`, `test/`, `package.json` and `.dependency-cruiser.cjs` (run at this HEAD).
  When both join, the merged member keeps `readerRuntimePolicy`, so the child takes the reader path: a
  calibration run under the backstop, then a qualification run. It runs alone, but not as a plain structural child.
- A reader child does not read the suite-child history, and `censusReaderHistoryBudget` is capped at the
  backstop.
- In the fix lane's snapshot mode, `runSnapshotReaders` does not start a reader whose source spawns git. This
  file matches that test, so the `src/run-task.ts` pin should not be what stops it.

`census-precheck` itself was not run; the runs above call its child function directly.

## The reported incident and what is unverified

The ledger extract supplied to this task (`followup.harvested` rows only) holds one row, dated 2026-12-21 and
attributed to W1-T13416, asking for this 120-second timeout to be investigated. It records no elapsed time,
load or bound source. It is context for the report, not a measurement, and it says nothing about how often the
census has run this file.

- **UNVERIFIED: the overrun pin.** A recorded overrun keeps a suite child at the backstop. Whether that pin
  played any part in the reported incident, and what should clear it, is not answered here.
- **UNVERIFIED: the W1-T13416 child log.** The failing log was not available. That it was this file, this limit
  or a loaded host is not established.
- Also not measured: an idle host, and CPU time per spawn.

## Recommendation

**Split the file into census units.** No other follow-on is proposed, and no bound changes here.

The numbers that decide it:

- **A bound change** would have to cover 267390–566425 ms for the file at these loads, 2.2 to 4.7 times
  120000 ms. Raising a bound is also an operator decision (W1-T9919).
- **A learned-history path** does not apply to this file as the code stands: the reader path ignores
  suite-child history and caps its own history budget at 120000 ms.
- **A split** fits under the bound in two of the three runs. Per-unit sums of the raw durations:

| Candidate unit (tests) | run1 s | run2 s | run3 s |
|---|---|---|---|
| small fixtures and text sweeps (1-4, 8, 11-14) | 49.0 | 27.0 | 8.0 |
| full-tree CLI scan (5) | 56.4 | 69.8 | 39.9 |
| shared default scan and its references (6, 7) | 193.2 | 98.4 | 97.6 |
| planted rules and retention (9) | 115.3 | 56.5 | 68.8 |
| large-chain bound (10) | 148.6 | 73.0 | 52.5 |

In run2 and run3 (1-minute load 34–55) the largest unit was under 99 s. In run1 (load 46–60) two units were
over 120 s (193.2 s and 148.6 s), so a split alone does not guarantee a fit on the busiest host. The margin in
run2 is also small for tests 6 and 7 (98.4 s).

The follow-on has to keep each new file in the census (the triggered entry names only today's file, and whether
discovery picks up each unit as a reader is untested), keep every assertion, and keep tests 6 and 7 together or
accept a second default scan. It should measure the units again before it is called done.

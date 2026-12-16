# Core memory-shed incident replay, 2026-11-26–27 UTC

The retained core ledger extract contains 1,261 loop-lag rows and no shed or shed-held rows in the incident window.

The replay selected `memory.shed`, `memory.shed_held` and `daemon.loop_lag` with
`ledgerRowsFor(stateDir, { steps, since: '2026-11-26T00:00:00.000Z' })`.
It omitted `refuseIncomplete` to keep readable rows alongside any unread paths.
After the read, it kept only rows with `ts < 2026-11-28T00:00:00.000Z` and used
timestamp order for the event tables. [Ledger reader](../../src/lib/ledger-union.ts#L2722)

## Shed rows

| ts | run_id | kind | task_id | pr | age_ms | memory_current_mib | memory_high_mib | psi_full_avg60 | calm_band | band_source | missed_ticks | outcome |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

The replay observed zero `memory.shed` rows in the retained extract. The header
uses the ledger timestamp and the fields from the daemon's shed log call, which
emits `outcome` after the child end resolves. [Shed and hold log calls](../../src/lib/daemon.ts#L3253-L3286)

The replay observed zero `memory.shed_held` rows in the window, so the count by
`reason` is empty. The wider extract contains 87 hold rows, with the first at
`2026-11-28T11:53:21.161Z`. The commit introducing the two steps,
`ecb5e5a556ba` (#21169), entered main at 10:19 UTC on November 28, after the
window closed. [Step definitions](../../src/lib/daemon-memory-policy.ts#L1317-L1320)

## Loop lag

| UTC date | `daemon.loop_lag` rows | Maximum `lag_ms` |
| --- | ---: | ---: |
| 2026-11-26 | 604 | 457163 |
| 2026-11-27 | 657 | 1417900 |
| Window | 1261 | 1417900 |

The two largest lag rows both came from the `pulse` phase at a 60,000 ms
interval. The daemon calculates `lag_ms` from the observed tick time minus its
due time. [Loop-lag log call](../../src/lib/daemon.ts#L3363-L3375)

| ts (UTC) | lag_ms | missed_ticks | last_step_before_block | Incident figure |
| --- | ---: | ---: | --- | ---: |
| 2026-11-27T10:45:49.191Z | 528729 | 8 | `wipetest.cadence.skipped` | 528 s |
| 2026-11-27T16:52:09.871Z | 1417900 | 23 | `garden.lifecycle` | 1417 s |

The replayed maximum was **1417.900 s**, and the other row was **528.729 s**.
They agree with the recorded **1417 s** and **528 s** when the ledger durations
are truncated to whole seconds. [Incident figures in the memory policy](../../src/lib/daemon-memory-policy.ts#L1307-L1313)

## Coverage

| Corpus | State directory and input | `archivesOpened` | `archivesSkipped` | `unindexed` | Unread paths |
| --- | --- | --- | --- | --- | --- |
| Local replay of the staged extract | Temporary `w1-t15716-ledger-*` directory under `TMPDIR` with `.rmd-evidence/W1-T15716.ledger.ndjson` copied to `ledger.ndjson` | `[]` | 0 | `[]` | None |
| Checkout state probe | `./state` | UNKNOWN | UNKNOWN | UNKNOWN | `./state` |
| Original core ledger | Host state unavailable for direct replay. The staging summary reports one live file, zero plain archives and 440 gzip archives read. | UNKNOWN path list | UNKNOWN | UNKNOWN | No unread archive paths reported by staging. Direct access to `/home/node/Remudero/state` is unavailable. |

The staged extract covers `2026-11-16T08:43:32.091Z` through
`2026-12-16T08:43:32.091Z` (exclusive). Its newest row is
`2026-12-16T08:31:48.257Z`. The first and last replayed incident rows are
`2026-11-26T00:13:44.850Z` and `2026-11-27T23:59:54.941Z`, all from the logged
host `620b751300d0`. The rows on both days and the hold rows after the cutoff
verify that the reader saw the selected corpus and that the upper bound
excluded later events. The staging summary records read counts and unread
archive paths. It omits its source state directory, opened archive paths,
skipped and unindexed archive metadata, and unread live paths.
[Extract producer](../../src/lib/ledger-evidence.ts#L50-L91)

Coverage for the unread checkout state, any other host, and any missing portion
of the original window is **UNKNOWN**. Rows removed by rotation that survived in
neither the live ledger nor an available archive are unrecoverable from this
replay. The number of such rows is **UNKNOWN**. W1-T209 and W1-T244 describe the
rotation and retention gap. [Rotation records](../../plan/tasks.yaml#L3930-L4041)

## Exact replay command

Run from the repository root with the staged NDJSON and its companion summary
available. The command uses a temporary directory for the union reader and
removes that directory after the read.

```bash
node --import tsx --input-type=module <<'NODE'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ledgerRowsFor } from './src/lib/ledger-union.ts';

const evidence = '.rmd-evidence/W1-T15716';
const since = '2026-11-26T00:00:00.000Z';
const until = '2026-11-28T00:00:00.000Z';
const steps = ['memory.shed', 'memory.shed_held', 'daemon.loop_lag'];
const shedFields = ['ts', 'run_id', 'kind', 'task_id', 'pr', 'age_ms',
  'memory_current_mib', 'memory_high_mib', 'psi_full_avg60', 'calm_band',
  'band_source', 'missed_ticks', 'outcome'];
const summary = JSON.parse(readFileSync(`${evidence}.summary.json`, 'utf8'));
const stateDir = mkdtempSync(join(tmpdir(), 'w1-t15716-ledger-'));
const live = join(stateDir, 'ledger.ndjson');

try {
  copyFileSync(`${evidence}.ledger.ndjson`, live);
  const { rows, ...coverage } = await ledgerRowsFor(stateDir, { steps, since });
  const chronological = rows.toSorted((a, b) => a.ts.localeCompare(b.ts));
  const window = chronological.filter((row) => Date.parse(row.ts) < Date.parse(until));
  const shed = window.filter((row) => row.step === 'memory.shed');
  const held = window.filter((row) => row.step === 'memory.shed_held');
  const lag = window.filter((row) => row.step === 'daemon.loop_lag');
  const rankedLag = lag.toSorted((a, b) => b.lag_ms - a.lag_ms);
  const heldByReason = Object.groupBy(held, (row) => row.reason ?? '(missing)');
  const lagByDay = Object.groupBy(lag, (row) => row.ts.slice(0, 10));
  const lagColumns = ({ ts, host, phase, lag_ms, interval_ms, missed_ticks, last_step_before_block }) =>
    ({ ts, host, phase, lag_ms, interval_ms, missed_ticks, last_step_before_block });
  console.log(JSON.stringify({
    stateDir, coverage, summary,
    firstWindowRow: window.at(0)?.ts,
    lastWindowRow: window.at(-1)?.ts,
    newestReadRow: chronological.at(-1)?.ts,
    firstHeldAfterWindow: chronological.find((row) =>
      row.step === 'memory.shed_held' && Date.parse(row.ts) >= Date.parse(until))?.ts,
    windowHosts: [...new Set(window.map((row) => row.host))],
    shed: shed.map((row) => Object.fromEntries(shedFields.map((field) => [field, row[field] ?? null]))),
    heldCount: held.length,
    heldByReason: Object.fromEntries(Object.entries(heldByReason).map(([reason, rows]) => [reason, rows.length])),
    lagCount: lag.length,
    lagByDay: Object.fromEntries(Object.entries(lagByDay).map(([day, rows]) =>
      [day, { count: rows.length, maxLagMs: Math.max(...rows.map((row) => row.lag_ms)) }])),
    maxLagMs: rankedLag.at(0)?.lag_ms ?? 'UNKNOWN',
    largestLagRows: rankedLag.slice(0, 2).map(lagColumns),
  }, null, 2));
} finally {
  if (existsSync(live)) unlinkSync(live);
  rmdirSync(stateDir);
}
NODE
```

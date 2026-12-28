# Six-minute review holds

Capacity and refresh holds account for 69.22% of unacted six-minute observations and 75.83% of their row-to-action waiting minutes in the seven-day window.

## Unacted six-minute rows

The window is **2026-12-21T09:47:04.061Z inclusive to 2026-12-28T09:47:04.061Z exclusive**.
The supplied extract contains **55,972 `sweep.disposed` rows**. Select rows with
`disposition == "post-review"` and `reason` beginning literally with
`checks pending 6m, review never posted`, then require `acted == false`.
There are **905 six-minute rows: 796 unacted and 109 acted**. The unacted rows cover
**628 PRs and 717 PR/head pairs**. All 796 selected observations have distinct
`(ts, pr_number, head_sha)` identities; none were deduplicated away.

This selects the literal **6m** reason, not every blocker aged at least six minutes.
The earlier 8,903-observation reconnaissance used a different population and is not
this report's denominator. At the inspected source revision
`4846c39c057dbd4f84e88722cf4a4d19fac7278c`, `src/lib/sweep.ts:16903` produces the
reason with `Math.floor(pendingAgeMinutes(pr, now))`; this is a minute bucket, not
an elapsed-age threshold. The branch was three commits behind local `origin/main`
when inspected; the target report was absent from that reference.

The prerequisite [light-pass admission recon](light-pass-review-admission-order-and-width.md)
settles that disposed observations can be deduplicated/backed off, do not enumerate
every light pass, and do not establish full per-pass width or causal added delay.
Those findings are retained here without re-deriving admission order or width.

The supplied coverage manifest reports 1 live file, 0 plain rotations and 252 gzip
rotations read, with no unread archives. Independently parsing every extract line
reproduced its row and step totals, window bounds and newest timestamp. The earliest
row is `2026-12-21T09:47:13.235Z`; the newest is `2026-12-28T09:47:04.019Z`, 42 ms
before the window end. These are positive corpus controls, not evidence of events
that leave no ledger row. Extract SHA-256:
`c9bb159e32423c76c36e6bb1d8ba1d75779e1e7a77ed179e1a0a115fbe076f3f`.

## Capacity and refresh share

Classification uses `stand_down_reason`, falling back to `reason` only if no
stand-down is written, in the precedence specified below. Every selected row has
a nonempty stand-down, so no fallback was needed.

| Hold class | Unacted rows | Share of 796 |
|---|---:|---:|
| Restart | 0 | 0.00% |
| Capacity | 327 | 41.08% |
| Build-memory | 0 | 0.00% |
| Overtaken | 2 | 0.25% |
| Refresh | 224 | 28.14% |
| Other | 243 | 30.53% |
| **Capacity + refresh** | **551** | **69.22%** |
| **All classes** | **796** | **100.00%** |

**The claim that most unacted six-minute rows are capacity or refresh holds stands**
for this population. Capacity contains 326 semantic-bound rows and 1 plan-lane-bound
row; flow-allocation matches contribute none. Refresh contains 220 running refresh
asks and 4 completed refreshes that transfer review to a replacement head.
The 63 generic cgroup-memory headroom holds remain **other** under the specified
classification; they do not contain the narrower build-memory stem. Likewise,
2 `restart latched` rows remain other rather than matching `restart decided`.

## Waiting minutes by hold class

For each selected row R, find the next strictly later `sweep.disposed` row with the
**same `pr_number` and full `head_sha` and `acted == true`**, across all dispositions
and reasons in the extract. Its waiting minutes are `(next.ts - R.ts) / 60000`.
If none exists, use `(windowEnd - R.ts) / 60000`. Sort by timestamp, not file order.
A different head's action does not terminate the interval. Sum these intervals by
R's class; do not multiply row counts by six. Calculations use integer milliseconds
before rounding the displayed minutes to two decimals.

| Hold class | Waiting minutes | Share of all minutes | Rows ending at action | Rows ending at window end | Minutes ending at window end |
|---|---:|---:|---:|---:|---:|
| Restart | 0.00 | 0.00% | 0 | 0 | 0.00 |
| Capacity | 624,504.98 | 46.81% | 221 | 106 | 619,879.73 |
| Build-memory | 0.00 | 0.00% | 0 | 0 | 0.00 |
| Overtaken | 10.72 | 0.0008% | 2 | 0 | 0.00 |
| Refresh | 387,136.34 | 29.02% | 157 | 67 | 384,103.23 |
| Other | 322,445.53 | 24.17% | 151 | 92 | 319,914.45 |
| **Capacity + refresh** | **1,011,641.31** | **75.83%** | **378** | **173** | **1,003,982.95** |
| **All classes** | **1,334,097.56** | **100.00%** | **531** | **265** | **1,323,897.40** |

**Capacity and refresh also carry most of the waiting minutes under this metric.**
However, 99.24% of all minutes come from the 265 window-ended observations. These
are censored intervals: no later action at the same head was observed, which does
not prove the PR remained waiting or the original hold persisted. A replacement
head can act without ending the old head's interval under this rule. Repeated
observations of the same head also overlap. Thus the total is a sum of row-level
remaining waits, not unique PR-minutes, wall-clock fleet downtime, or a causal
estimate of delay removed by increasing capacity or removing refresh holds.

Two replay controls, using full head SHAs:

- Capacity: #23074 at `2026-12-21T16:28:51.413Z`, head
  `454e1ab261eb7431817b36da3f1378fdaf187ebd`, next acted at
  `2026-12-21T16:47:47.210Z`: **18.92995 minutes**.
- Refresh: #23097 at `2026-12-21T21:02:07.518Z`, head
  `32e4321b83f9e13f16543e6e8f0ddadc6e831ff7`, no subsequent same-head acted row:
  **9,404.942383 minutes** to the window end.

## Prose stems matched

Apply the following case-sensitive substring tests in order; the first match wins.
The refresh test is `refresh`, covering the running refresh hold and completed
branch-refresh prose enumerated below. No other refresh spelling occurs in the
selected rows. Angle brackets below denote variable text; square brackets denote
optional suffixes, not literal ledger characters.

| Precedence | Class | Matching substring(s) | Rows |
|---|---|---|---:|
| 1 | Restart | `restart decided` | 0 |
| 2 | Capacity | `flow allocation review slots`; `plan-lane bound`; `semantic post-review admission bound` | 327 |
| 3 | Build-memory | `re-review held for a build` | 0 |
| 4 | Overtaken | `overtaken by a repair` | 2 |
| 5 | Refresh | `refresh` | 224 |
| 6 | Other | Every remaining stem, enumerated below | 243 |

These are all observed prose families, with only variable values collapsed:

| Class | Stand-down prose | Rows |
|---|---|---:|
| Capacity | `not admitted this pass: semantic post-review admission bound <N>[, in-flight <N>][; admitted <PRs> ahead]` | 326 |
| Capacity | `not admitted this pass: plan-lane bound 1, in-flight 0` | 1 |
| Overtaken | `overtaken by a repair queued before it — this review keeps its place in the queue, re-derived next pass` | 2 |
| Refresh | `refresh-before-review ask running for this head[, <N> s so far]` | 220 |
| Refresh | `refreshed before review at eligibility; its new head is reviewed instead (baseline)` | 3 |
| Refresh | `refreshed before review at eligibility; its new head is reviewed instead (task_record_corrected)` | 1 |
| Other | `review already in flight for this head (admitted by an overlapping light pass)` | 77 |
| Other | `duplicate review key (input:<key>) already claimed this pass — see PriorActions.reviewDelivered/reviewRefused's docs` | 70 |
| Other | `held for a later pass: daemon cgroup memory.high headroom (W1-T15116) — <memory calculation>` | 63 |
| Other | `fleet PAUSE hold: PAUSE requested: container recycle (deploy/recycle-container.sh); actor: craigoleyagent on Remudero; host automation` | 9 |
| Other | `a verdict was already DELIVERED for input:<key> — the action-time re-read deduped the re-post` | 7 |
| Other | `not admitted this pass: recycle pause, and no review would end before the first run the wait waits for` | 6 |
| Other | `not admitted this pass: a live fix round (<round>) holds this branch; the review waits for it to end` | 3 |
| Other | `not admitted this pass: a live fix round holds this branch; the review waits for it to end` | 3 |
| Other | `a verdict was already DELIVERED for input:<key> — the re-post is deduped by this arm, not lost to an admission and not unwired` | 2 |
| Other | `not admitted this pass: restart latched, and the review would outlast its drain` | 2 |
| Other | `its task is on hold (dispatch_hold), so no review starts until the hold is lifted` | 1 |

The zero restart/build-memory counts are measured absences in the selected subset:
the full parsed corpus contains 31 `restart decided` matches and 16
`re-review held for a build` matches, demonstrating those queries see positive
examples outside the subset. It contains 30 plan-lane and 15,330 semantic-bound
matches; the flow-allocation stem has no matches in the full corpus either.

Reproduction, from the supplied extract and manifest in the checkout (Python 3;
no host ledger access needed). This prints row counts, total integer milliseconds,
and window-ended row counts for every class. A separate Node replay reproduced
all four nonempty classes' exact millisecond sums.

```python
import bisect
import collections
import datetime
import hashlib
import json
from pathlib import Path

base = Path('.rmd-evidence')
raw = (base / 'W1-T19654.ledger.ndjson').read_bytes()
assert hashlib.sha256(raw).hexdigest() == (
    'c9bb159e32423c76c36e6bb1d8ba1d75779e1e7a77ed179e1a0a115fbe076f3f')
manifest = json.loads((base / 'W1-T19654.summary.json').read_text())
rows = [json.loads(line) for line in raw.splitlines()]  # fail on unread JSON

def ms(ts):
    dt = datetime.datetime.fromisoformat(ts.replace('Z', '+00:00'))
    epoch = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc)
    return (dt - epoch) // datetime.timedelta(milliseconds=1)

start, end = ms(manifest['windowStart']), ms(manifest['windowEnd'])
assert len(rows) == manifest['rows'] == 55972
assert all(r['step'] == 'sweep.disposed' and start <= ms(r['ts']) < end
           for r in rows)
assert max(r['ts'] for r in rows) == manifest['newestTs']
acted = collections.defaultdict(list)
for r in rows:
    if r.get('acted') is True:
        acted[r['pr_number'], r['head_sha']].append(ms(r['ts']))
for times in acted.values():
    times.sort()

rules = [('restart', ['restart decided']),
         ('capacity', ['flow allocation review slots', 'plan-lane bound',
                       'semantic post-review admission bound']),
         ('build-memory', ['re-review held for a build']),
         ('overtaken', ['overtaken by a repair']), ('refresh', ['refresh'])]
stats = {name: [0, 0, 0] for name in
         ['restart', 'capacity', 'build-memory', 'overtaken', 'refresh', 'other']}
for r in rows:
    if not (r.get('disposition') == 'post-review' and r.get('acted') is False
            and r.get('reason', '').startswith(
                'checks pending 6m, review never posted')):
        continue
    text = r.get('stand_down_reason') or r['reason']
    name = next((name for name, stems in rules
                 if any(stem in text for stem in stems)), 'other')
    at = ms(r['ts'])
    times = acted[r['pr_number'], r['head_sha']]
    i = bisect.bisect_right(times, at)
    censored = i == len(times)
    stop = end if censored else times[i]
    stats[name][0] += 1
    stats[name][1] += stop - at
    stats[name][2] += int(censored)
assert sum(v[0] for v in stats.values()) == 796
for name, values in stats.items():
    print(name, *values)
```

## Unread rows

**None.** All 55,972 nonblank extract lines parsed as JSON and had readable
timestamps within the window; every selected row had a readable full head SHA,
PR number, reason and stand-down. All acted rows used for endpoint searches had
readable PR/head identities and timestamps. There are no row identifiers to list
as unread, and no unread row was assigned zero waiting minutes.
The supplied manifest lists no unread archives. This verifies the supplied
extract and its declared coverage; it does not claim a fresh read of host archives
or of steps other than `sweep.disposed`. The two zero-row hold classes above are
observed absences, not substitutes for missing evidence.

# Landing-review abort causes

The supplied seven-day window contains **zero aborted landing-review failure rows**. No abort site can be assigned to a landing-review failure in this window.

## Census and coverage

The window starts at `2026-12-24T01:48:08.306Z` inclusive and ends at
`2026-12-31T01:48:08.306Z` exclusive. The census selects
`feedback.landing_review.failed` rows whose `error` equals
`This operation was aborted`, exactly. Counts refer to rows, not distinct pull requests.

All 82 supplied NDJSON rows parsed. The extraction summary records one live source,
zero plain rotations, 221 gzip rotations and no unread archives. Its newest row is
`2026-12-30T20:18:21.507Z`, before the window endpoint. This report measures the
supplied extraction; it does not independently re-read the host's ledger or establish
activity after that newest timestamp.

| Step in the supplied extraction | Rows |
| --- | ---: |
| `feedback.landing_review.failed` | 1 |
| `review.run_threw` | 0 |
| `daemon.in_flight_review_abandoned` | 20 |
| `review.in_process_reclaimed` | 61 |
| **Total** | **82** |

Positive control: the sole landing-review failure is extraction line 42, at
`2026-12-26T04:57:19.885Z`, for PR 24214. It records `exit_code: 2` and has no
`error` property. Its process identity is host `727f50987cdb`, PID `672343`,
run `DAEMON-1798260241568`. It is excluded from the aborted census; its exit cause
is not established here.

The [earlier recurrence report](ops-catalog-recurrence.md) counted five aborted
rows in **2026-12-09T08:46:17.000Z to 2026-12-16T08:46:17.000Z**. That is a different
window. Those rows are absent from this extraction and cannot receive retrospective
cause assignments from it.

## Assignments, one cause per target row

There are no eligible target rows, so there are no per-row assignments or deciding
companion rows to list. The unexplained count is also zero: the excluded exit-code
row is not an unexplained aborted row.

| Abort site | Assigned landing-review failure rows |
| --- | ---: |
| Restart drain: `drainInFlightReviews` | 0 |
| Off-list reclaim: `reclaimStuckOffListReviews` | 0 |
| Ceiling abort: `abortInProcessReviewPastCeiling` | 0 |
| Unexplained aborted landing-review failures | 0 |
| **Total aborted landing-review failures** | **0** |

For a target row, a companion must name the same pull request and daemon process
(host, `actor_pid`, and `run_id`) within the preceding 30 minutes, including the
target timestamp. Normalize `pr`, `pr_number` and the number in `pr_url` when comparing
pull requests. A nearby event for another review does not establish causation.
If companions cannot distinguish one site, retain the target as unexplained.

## Source trace at the measured checkout

Source revision: `b7cc073371fc03b5d000b4438da3bfcc6617a4ea`, also local
`origin/main` when measured (zero commits behind). The output document was absent
from that revision, so none of its three text proofs already passed there.
These are current source paths, not claims about historical executing revisions.

- **Restart drain.** `drainInFlightReviews` in `src/lib/sweep.ts:25840` waits to its
  bound, calls `onAbandon`, then calls the review controller's `abort()` at line
  25872. Its callers in `src/lib/daemon.ts:7883` and `:7904` supply callbacks
  writing `daemon.in_flight_review_abandoned` before that abort. Both waits may
  observe the same review. The STOP caller at `src/lib/daemon.ts:6674` supplies no
  such callback, so absence of that step alone cannot exclude a drain abort.
- **Off-list reclaim.** `reclaimStuckOffListReviews` in `src/lib/sweep.ts:39341`
  calls the controller's `abort()` at line 39386, then writes
  `review.in_process_reclaimed` with `outcome: "aborted"` and `live_state`.
  A moved head also supplies `live_head_sha`. Landing reviews keep the pending
  ceiling before this path acts; lane reviews can be stopped earlier.
- **Ceiling abort.** `abortInProcessReviewPastCeiling` in `src/lib/sweep.ts:25804`
  calls `stop?.abort()` at line 25809. Its caller, `reclaimStuckInProcessReviews`
  at `src/lib/sweep.ts:39276`, records the result through its `record` closure.
  That closure uses `REVIEW_IN_PROCESS_RECLAIMED_STEP`, whose value at line 39181
  is **`review.in_process_reclaimed`**. The aborted record at line 39282 carries
  `review_run_id`, `last_step`, `last_row_at` and `decision_locks_released`.
  The ceiling therefore shares a ledger step with off-list reclaim; the step name
  alone does not distinguish these sites.

The failure producer is `makeLandingReviewRequest` in `src/run-task.ts:11439`.
It logs `exit_code` for a resolved nonzero result and `error` for a rejected promise
at lines 11464 and 11467. It registers the review with `LANDING_REVIEW_KIND`.
The production host supplies it at `src/run-task.ts:28144`; the daemon constructs
the callback at `src/cli/commands/daemon.ts:2817`. Thus `exit_code: 2` is not itself
evidence of the rejection message selected by this census.

The other 81 supplied rows are controls, not landing-review failure assignments:
20 abandonment rows all say `kind: "full-review"` and represent nine distinct
`(run_id, pr, admitted_at_ms)` identities. The 61 reclaim rows contain 47
`aborted` outcomes and 14 `released-unsettled` outcomes. Of the 47, 25 name
`child_run_id`; `stopChildReviewsLeftBehind` (`src/lib/sweep.ts:39298`) writes this
shape and invokes the child's stop callback at line 39322. These child stops and
later releases must not be counted as aborted landing-review failures.

## Reproduce

Run this command from the checkout with the supplied evidence files present.
It reads the extracted ledger, checks its coverage metadata and positive controls,
and prints every count above. It stops if the target census is nonempty, rather
than assigning new rows an unsupported cause. The private extraction is not committed.

```sh
python3 - <<'PY'
import json
from collections import Counter
from pathlib import Path

base = Path('.rmd-evidence/W1-T19635')
summary = json.loads(base.with_suffix('.summary.json').read_text())
rows = [json.loads(line) for line in
        base.with_suffix('.ledger.ndjson').read_text().splitlines()]
start, end = '2026-12-24T01:48:08.306Z', '2026-12-31T01:48:08.306Z'
assert (summary['windowStart'], summary['windowEnd']) == (start, end)
assert summary['sourcesRead'] == {'live': 1, 'plain': 0, 'gzip': 221}
assert summary['unreadArchives'] == []
assert all(start <= row['ts'] < end for row in rows)
steps = Counter(row['step'] for row in rows)
assert len(rows) == summary['rows'] == 82
assert dict(steps) == summary['byStep']
assert max(row['ts'] for row in rows) == summary['newestTs']
for step in summary['steps']:
    print(step, steps[step])
print('all supplied rows', len(rows))
print('newest', summary['newestTs'])
failures = [r for r in rows if r['step'] == 'feedback.landing_review.failed']
assert len(failures) == 1
assert failures[0]['pr_url'].endswith('/24214')
assert failures[0]['exit_code'] == 2 and 'error' not in failures[0]
print('excluded non-abort control', failures[0]['ts'], failures[0]['pr_url'])
targets = [r for r in failures if r.get('error') == 'This operation was aborted']
print('total aborted landing-review failures', len(targets))
assert not targets, 'Nonempty target census: inspect companions before assigning causes'
for site in ('drainInFlightReviews', 'reclaimStuckOffListReviews',
             'abortInProcessReviewPastCeiling', 'unexplained'):
    print('assigned', site, len(targets))
abandoned = [r for r in rows if r['step'] == 'daemon.in_flight_review_abandoned']
print('abandonment kinds', dict(Counter(r['kind'] for r in abandoned)))
print('abandonment identities', len({(r['run_id'], r['pr'], r['admitted_at_ms'])
                                    for r in abandoned}))
reclaimed = [r for r in rows if r['step'] == 'review.in_process_reclaimed']
print('reclaim outcomes', dict(Counter(r['outcome'] for r in reclaimed)))
print('child abort rows', sum(r['outcome'] == 'aborted' and 'child_run_id' in r
                            for r in reclaimed))
PY
```

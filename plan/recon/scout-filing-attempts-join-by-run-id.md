# Scout filing attempts joined to scorecards, refusals and landing outcomes (W1-T18700)

The counted window is 75 days: `2026-10-11T01:10:39.621Z` (inclusive) to
`2026-12-25T01:10:39.621Z` (exclusive). The selected steps are `scout.scorecard`,
`scout.garden_filing_failed`, `scout.landing_repeat_skipped` and `scout.record_refused`.

## Coverage

The daemon extracted 456 rows for these steps. Its summary reports 1 live file, 0 plain
rotations, 522 gzip rotations and no unread archives, but not which form each row came from.
To get that, and the newest parsed timestamp per form, I re-read the host ledger on 2026-12-25 and kept only the same steps and window.
By then there were 547 gzip rotations. The rows found matched the extract exactly: none
missing and none extra.

| Step | Form | Files read | Rows | Newest parsed timestamp |
|---|---|---:|---:|---|
| `scout.scorecard` | live | 1 | 0 | none |
| `scout.scorecard` | plain rotation | 0 | 0 | none |
| `scout.scorecard` | gzip rotation | 547 | 294 | `2026-12-24T19:22:36.279Z` |
| `scout.garden_filing_failed` | live | 1 | 0 | none |
| `scout.garden_filing_failed` | plain rotation | 0 | 0 | none |
| `scout.garden_filing_failed` | gzip rotation | 547 | 74 | `2026-11-24T16:58:21.856Z` |
| `scout.landing_repeat_skipped` | live | 1 | 0 | none |
| `scout.landing_repeat_skipped` | plain rotation | 0 | 0 | none |
| `scout.landing_repeat_skipped` | gzip rotation | 547 | 0 | none |
| `scout.record_refused` | live | 1 | 0 | none |
| `scout.record_refused` | plain rotation | 0 | 0 | none |
| `scout.record_refused` | gzip rotation | 547 | 88 | `2026-12-23T15:50:32.850Z` |

## Join result

Filing-failure, repeat-skip and refusal rows were joined by run ID to the `scout.scorecard`
row of the same run. No run ID has more than one scorecard.

- All 74 `scout.garden_filing_failed` rows join to a scorecard. On each, the scorecard's
  `filing_failed` equals the row's `attempt`, `pr_url` is null and `landing_refused` is absent.
- There are 0 `scout.landing_repeat_skipped` rows, so there is nothing to join for that step.
- The 88 `scout.record_refused` rows come from 12 runs. Ten of them also have a
  filing-failure row, one opened a PR, and one (`GARDEN-scout-1798018781423`) has no scorecard.
- That makes 75 joined runs that carry a failure or a refusal, plus 1 unjoined run.

## Positive control

The positive control is `GARDEN-scout-1798040226509`, a known scout run with a scorecard.
The same run-ID join returns it, with 15 refusals, 17 actions and
`pr_url` `https://github.com/craigoley/remudero-ops/pull/6763`. It has a refusal row but no
filing-failure row. For filing attempts, the 74 failure rows all return their scorecards.
The join also reports a miss when there is one: `GARDEN-scout-1798018781423`.

## Filing failures by recorded reason

The `reason` field holds full error messages, so the table groups them by message.
No row lacks a reason.

| Recorded reason (grouped by message) | Rows | First | Last |
|---|---:|---|---|
| PR did not open | 33 | 2026-10-27 | 2026-11-23 |
| guard: not selectable or missing path | 20 | 2026-10-11 | 2026-10-13 |
| guard: sizing | 10 | 2026-10-22 | 2026-10-26 |
| `git worktree remove` failed | 8 | 2026-11-12 | 2026-11-15 |
| GitHub rate limit | 1 | 2026-11-13 | 2026-11-13 |
| plan destination unreadable | 1 | 2026-11-19 | 2026-11-19 |
| task file missing (ENOENT) | 1 | 2026-11-24 | 2026-11-24 |
| UNKNOWN bucket (no reason recorded) | 0 | - | - |
| **Total** | **74** | | |

No scorecard in the window carries `landing_refused`. No failure row records a `refusal`
of `repeat`. The rows that have the field say `not_opened` (33) or `guard` (30).

## Record refusals by recorded reason

| Recorded `reason` | Rows |
|---|---:|
| `sizing` (bare) | 74 |
| `sizing: spans 2 distinct subsystems/concerns` (full text, W1-T9263) | 10 |
| `sizing: spans 2 distinct subsystems/concerns` (full text, W1-T10232) | 2 |
| `sizing: spans 2 distinct subsystems/concerns` (full text, W1-T9939) | 2 |
| UNKNOWN bucket (no reason recorded) | 0 |
| **Total** | **88** |

A row with no reason would be counted in the UNKNOWN bucket, never in a named group.

## Landing outcomes

Landing outcome is read from the scorecard's `pr_url` only. No merged-state step is among
the selected steps, so every run below has merge state UNKNOWN.

Six runs in the window carry a `pr_url`: `remudero` PRs 11445, 11778, 12446, 12762 and
13029 (2026-10-13 to 10-20), and `remudero-ops` PR 6763 (2026-12-23). All six have
merge state UNKNOWN.

### Runs with refusals

| Run ID | Refusals | Scorecard `actions` | `filing_failed` | `landing_refused` | Landing outcome (`pr_url`) | Merge state |
|---|---:|---:|---:|---|---|---|
| GARDEN-scout-1794997723599 | 3 | 20 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795001456374 | 3 | 20 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795008029556 | 3 | 20 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795021465629 | 3 | 18 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795030631849 | 3 | 19 | 5 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795078278239 | 3 | 20 | 7 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795141953858 | 4 | 19 | 8 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795261946726 | 6 | 18 | 9 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795358626284 | 13 | 21 | 10 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795448183825 | 16 | 26 | 11 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1798018781423 | 16 | absent | absent | absent | UNKNOWN (no scorecard) | UNKNOWN |
| GARDEN-scout-1798040226509 | 15 | 17 | absent | absent | https://github.com/craigoley/remudero-ops/pull/6763 | UNKNOWN |

### Runs with filing failures

| Run ID | Failed at (UTC) | Reason group | `actions` | `filing_failed` | `landing_refused` | Landing outcome (`pr_url`) | Merge state |
|---|---|---|---:|---:|---|---|---|
| GARDEN-scout-1791723816268 | 2026-10-11T13:04Z | guard: not selectable or missing path | 18 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791728095626 | 2026-10-11T14:17Z | guard: not selectable or missing path | 18 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791733065322 | 2026-10-11T15:39Z | guard: not selectable or missing path | 18 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791738695666 | 2026-10-11T17:12Z | guard: not selectable or missing path | 17 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791749234669 | 2026-10-11T20:08Z | guard: not selectable or missing path | 18 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791750384297 | 2026-10-11T20:31Z | guard: not selectable or missing path | 18 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791753667630 | 2026-10-11T21:24Z | guard: not selectable or missing path | 18 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791757867070 | 2026-10-11T22:34Z | guard: not selectable or missing path | 18 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791765693109 | 2026-10-12T00:42Z | guard: not selectable or missing path | 15 | 5 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791783170199 | 2026-10-12T05:34Z | guard: not selectable or missing path | 20 | 6 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791818302772 | 2026-10-12T15:19Z | guard: not selectable or missing path | 21 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791821754336 | 2026-10-12T16:17Z | guard: not selectable or missing path | 21 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791826525256 | 2026-10-12T17:37Z | guard: not selectable or missing path | 22 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791831993664 | 2026-10-12T19:08Z | guard: not selectable or missing path | 21 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791842062418 | 2026-10-12T22:01Z | guard: not selectable or missing path | 21 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791845591906 | 2026-10-12T22:59Z | guard: not selectable or missing path | 17 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791850924038 | 2026-10-13T00:25Z | guard: not selectable or missing path | 16 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791857635916 | 2026-10-13T02:16Z | guard: not selectable or missing path | 17 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791865741664 | 2026-10-13T04:32Z | guard: not selectable or missing path | 16 | 5 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1791882648467 | 2026-10-13T09:13Z | guard: not selectable or missing path | 13 | 6 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1792672996181 | 2026-10-22T12:45Z | guard: sizing | 40 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1792681972476 | 2026-10-22T15:15Z | guard: sizing | 38 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1792696015230 | 2026-10-22T19:09Z | guard: sizing | 39 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1792699920497 | 2026-10-22T20:15Z | guard: sizing | 38 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1792715342767 | 2026-10-23T00:30Z | guard: sizing | 39 | 5 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1792730838155 | 2026-10-23T04:49Z | guard: sizing | 38 | 6 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1792763237962 | 2026-10-23T13:49Z | guard: sizing | 35 | 7 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1792846773046 | 2026-10-24T13:01Z | guard: sizing | 34 | 8 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1792944593598 | 2026-10-25T16:12Z | guard: sizing | 41 | 9 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793034051931 | 2026-10-26T17:04Z | guard: sizing | 34 | 10 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793128442020 | 2026-10-27T19:22Z | PR did not open | 30 | 11 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793216413403 | 2026-10-28T19:46Z | PR did not open | 32 | 12 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793305220333 | 2026-10-29T20:31Z | PR did not open | 34 | 13 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793403294198 | 2026-10-30T23:46Z | PR did not open | 40 | 14 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793637421963 | 2026-11-02T16:57Z | PR did not open | 30 | 8 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793727928585 | 2026-11-03T17:56Z | PR did not open | 31 | 9 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793821542713 | 2026-11-04T20:10Z | PR did not open | 36 | 10 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793929389781 | 2026-11-06T02:00Z | PR did not open | 36 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793937157027 | 2026-11-06T04:03Z | PR did not open | 34 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793942330243 | 2026-11-06T05:27Z | PR did not open | 34 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793949782120 | 2026-11-06T07:31Z | PR did not open | 32 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793961411572 | 2026-11-06T10:44Z | PR did not open | 38 | 5 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1793984084867 | 2026-11-06T17:20Z | PR did not open | 37 | 6 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794021792694 | 2026-11-07T03:41Z | PR did not open | 41 | 7 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794106217113 | 2026-11-08T03:01Z | PR did not open | 49 | 8 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794208733614 | 2026-11-09T07:48Z | PR did not open | 51 | 9 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794327987161 | 2026-11-10T16:42Z | PR did not open | 39 | 10 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794417115917 | 2026-11-11T17:18Z | PR did not open | 35 | 11 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794504957220 | 2026-11-12T20:36Z | `git worktree remove` failed | 33 | 12 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794613173268 | 2026-11-13T23:40Z | GitHub rate limit | 32 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794626594185 | 2026-11-14T05:57Z | `git worktree remove` failed | 37 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794632847506 | 2026-11-14T07:55Z | `git worktree remove` failed | 40 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794647426982 | 2026-11-14T10:59Z | `git worktree remove` failed | 42 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794666779493 | 2026-11-14T17:14Z | `git worktree remove` failed | 43 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794676004809 | 2026-11-14T20:06Z | PR did not open | 43 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794694724625 | 2026-11-15T00:10Z | `git worktree remove` failed | 44 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794703436649 | 2026-11-15T02:37Z | `git worktree remove` failed | 43 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794712164655 | 2026-11-15T05:56Z | `git worktree remove` failed | 40 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794728284357 | 2026-11-15T08:57Z | PR did not open | 43 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794767805487 | 2026-11-15T22:24Z | PR did not open | 50 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794774940382 | 2026-11-15T23:36Z | PR did not open | 50 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794790679949 | 2026-11-16T01:04Z | PR did not open | 47 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1794997723599 | 2026-11-18T10:32Z | PR did not open | 20 | 1 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795001456374 | 2026-11-18T11:33Z | PR did not open | 20 | 2 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795008029556 | 2026-11-18T13:27Z | PR did not open | 20 | 3 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795021465629 | 2026-11-18T17:06Z | PR did not open | 18 | 4 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795030631849 | 2026-11-18T19:42Z | PR did not open | 19 | 5 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795048728704 | 2026-11-19T00:41Z | plan destination unreadable | 19 | 6 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795078278239 | 2026-11-19T08:53Z | PR did not open | 20 | 7 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795141953858 | 2026-11-20T02:37Z | PR did not open | 19 | 8 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795261946726 | 2026-11-21T11:58Z | PR did not open | 18 | 9 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795358626284 | 2026-11-22T14:52Z | PR did not open | 21 | 10 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795448183825 | 2026-11-23T15:50Z | PR did not open | 26 | 11 | absent | none (`pr_url` null) | UNKNOWN |
| GARDEN-scout-1795538931602 | 2026-11-24T16:58Z | task file missing (ENOENT) | 34 | 12 | absent | none (`pr_url` null) | UNKNOWN |

## Reading of the causes

None of the filing-failure groups appears after `2026-11-24`. That alone does not show a
repair: from `2026-11-25` to `2026-12-22` the scorecards read `blocked`, so filing was not
attempted. After the block lifted, one run opened a PR (12-23) and one recorded a waiting
landing (12-24). Neither wrote a filing-failure row.

Some groups have a change in the source history that addresses them. These links come from
commit subjects and dates, not from the selected rows, and I did not test any of them.

| Group | Change on `main` |
|---|---|
| `git worktree remove` failed | W1-T12550 (#18427, 2026-11-15) |
| PR did not open | W1-T14640 (#20688, 11-24) and W1-T14657 (#20801, 11-25) drop refused actions; the rows do not say why each PR failed to open |
| sizing refusals | #23518 (2026-12-23 22:47Z), after the last refusal row |

For the other groups (not selectable or missing path, rate limit, unreadable destination,
missing task file) I identified no specific change. The last three have one row each.

## Limits

- The private contract not read: only the selected ledger rows and this checkout were used.
- Refusals written under a symptom step before the step-name fix (W1-T13428, #19230,
  merged `2026-11-18T00:25Z`) are outside the selected steps. They are not counted here.
- Merge state is not measured.
- Three things stay unexplained because the selected steps do not record a cause:
  `GARDEN-scout-1798018781423` (16 refusals, no scorecard); 22 passes with `actions: 0` and no
  PR, wait or failure (4 more such passes record a mint timeout); and the 2026-12-24 pass, with
  18 actions but 16 waiting paths. Actions and paths may not map one to one.
- Refusals stopping after #23518 rests on a single later pass.

No recorded failure or refusal reason points to a new cause that needs its own record. This
covers the recorded reasons only, not the unexplained passes above.

VERDICT: no uncovered cause

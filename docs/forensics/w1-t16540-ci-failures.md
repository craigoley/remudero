# W1-T16540 task provenance and affected CI failures

The W1-T16540 record identifies three CI runs. Each had a first-pass assertion failure and recovered on the in-job retry.

## task record custody:

W1-T16540 is held in the ops catalog at `plan/tasks.d/w1-t16540-flake-incident.yaml`.
The filing merged on 2026-12-10 at 19:02:59 UTC. The shard at that merge,
`1aa4ef1888e3750bf6cff88d79b1cfff6eec2e3a`, is blob
`5c8cb92e349b94eb488a86656dc57f56780cb97b` and declares `W1-T16540`.
The status reconciliation at `01e49c02f3d99ba2d0bbb2cfbe50f5d80ad66647` carries
blob `fdaef67d3f6148f5ffd46daac634426186ef30fb`, which marks the record merged.
The catalog's `main` returned that same blob when checked on December 18. The shard
precedes the implementation and supplies the affected PR and workflow-run sets.
Public W1-T5943 is the capability-inspection replay specification under its own task ID.

The implementation ran as `W1-T16540-1797398733367`. PR #22460 records branch
`run-W1-T16540-1797398733367`, the `Remudero-Task: W1-T16540` trailer and the
published head `52303ea44e46defcefe1387e774f9a6a8ba8f450`. The local commit
has the same task trailer and its sole parent is
`705da2a7465f60497f364f68626838c54788e9fd` (2026-12-16 05:28:09 UTC),
the base of the published implementation commit. The timestamp encoded in the
run ID is 05:25:33.367 UTC, before that parent commit's timestamp. A host checkout
receipt would be needed to verify the exact initial checkout and when the run
picked up that parent.
GitHub reports the merge at 2026-12-16 07:07:06 UTC as
`e7cd08cf6ebd866ed7aaf467c84030ddc893109d`.
[Implementation PR #22460](https://github.com/craigoley/remudero/pull/22460) ·
[Published fix commit](https://github.com/craigoley/remudero/commit/52303ea44e46defcefe1387e774f9a6a8ba8f450)

## CI failure inventory:

All three rows are from the `CI / coverage-shard (13/16)` job in Actions attempt 1.
The heads are the affected workflow runs' `head_sha` values, joined to the PRs
by their head branches. Failure times are the first UTC timestamps on the original TAP
`not ok` lines. Recovery times are from the same logs' `FLAKE-RETRY-RECOVERED`
lines. Each shard and its workflow ultimately reported success.

| Affected PR | Workflow run / job log | Run head | First failure (UTC) | Retry recovered (UTC) |
| --- | --- | --- | --- | --- |
| [#21648](https://github.com/craigoley/remudero/pull/21648) | [47211411237 / 144629686652](https://github.com/craigoley/remudero/actions/runs/47211411237/job/144629686652) | `410594eba0fc92e06b2c7b646c61ae903fda7416` | `2026-12-03T22:00:39.5424475Z` | `2026-12-03T22:17:26.5295569Z` |
| [#21635](https://github.com/craigoley/remudero/pull/21635) | [47213387040 / 144636530883](https://github.com/craigoley/remudero/actions/runs/47213387040/job/144636530883) | `c1935b2a03eebf31430247b94f6009c2336e7e32` | `2026-12-03T22:11:42.2251519Z` | `2026-12-03T22:26:40.2615278Z` |
| [#21650](https://github.com/craigoley/remudero/pull/21650) | [47213502211 / 144636960213](https://github.com/craigoley/remudero/actions/runs/47213502211/job/144636960213) | `0a2371ff99e496266e6b5c94539c0a9061effb56` | `2026-12-03T22:12:03.0204472Z` | `2026-12-03T22:30:48.7907668Z` |

The three original TAP lines, in table order, retain their GitHub log timestamps.

```text
2026-12-03T22:00:39.5424475Z not ok 396 - real command reports missing, malformed and oversized files without upstream error text
2026-12-03T22:11:42.2251519Z not ok 529 - real command reports missing, malformed and oversized files without upstream error text
2026-12-03T22:12:03.0204472Z not ok 556 - real command reports missing, malformed and oversized files without upstream error text
```

Each log's failure summary contains the same assertion text.

```text
AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

143 !== 2
```

The recorded stack frames in `test/capability-inspection-cli.test.ts` are
`94:12` for #21648, `98:12` for #21635 and `81:14` for #21650. The logs
establish the returned value and assertion site. The cause of the returned value
in each original attempt remains unverified.

## coverage control:

The catalog record supplied three affected PRs and three Actions run IDs. The
job lists contained all 16 coverage shards in each run. Each of the three
`flake-retry-aggregate` logs listed artifacts from shards 1 through 16. The
downloaded shard-13 job logs each contained the file selection, the original
failure and, as a positive control, the later
`test-judge: node --test run complete — 1/1 file(s) reported, # tests 3, # fail 0.`
line for the retry. Their last log entries were dated December 3 at
22:21:58.9585692 UTC, 22:30:41.0793878 UTC and 22:35:12.8309936 UTC in
table order, after all three first failures.
[Aggregate for #21648](https://github.com/craigoley/remudero/actions/runs/47211411237/job/144652341480) ·
[Aggregate for #21635](https://github.com/craigoley/remudero/actions/runs/47213387040/job/144657731230) ·
[Aggregate for #21650](https://github.com/craigoley/remudero/actions/runs/47213502211/job/144661423218)

The public checkout at `b3eb869b46365832809b02fe5067426a5b8855c3` was
zero commits behind its local `origin/main`. Searches of `plan/` and
`MASTER-PLAN.md` there and at the implementation parent and PR head found
W1-T5943's shard at all three revisions and no W1-T16540 record. The fix
head's separate December 16 `CI` run `49737525263` returned success, which
confirms access to workflow metadata for the implementation run.
[Fix-head CI run](https://github.com/craigoley/remudero/actions/runs/49737525263)

Coverage is bounded to the three occurrences recorded in the ops task. The
retained Actions job logs supplied all three signatures. The host ledger,
including its live and rotated forms, was outside this session's read scope,
so the filing event and any observations outside the catalog's recorded set
were unverified when the sections above were written. The next section records
the filing row from a later ledger extract.

## filed row and final run conclusions:

A daemon-supplied ledger extract for W1-T18757 contains one `flake_incident.filed` row
with `task_id` `W1-T16540`, stamped `2026-12-10T19:02:11.936Z`. The extract selected that
step for rows naming W1-T16540 from 2026-12-03T19:57:25.710Z (inclusive) to
2026-12-24T19:57:25.710Z (exclusive). Its coverage summary reports one live and 300 gzip
sources read, with no unread archives. This verifies the filing event. It does not establish
that there were no other occurrences of the failure.

| Field | Recorded value |
| --- | --- |
| `origin` | `flake-incident:test/capability-inspection-cli.test.ts#real command reports missing, malformed and oversized files without upstream error text` |
| `pr_url` | `https://github.com/craigoley/remudero-ops/pull/3745` |
| `prs` | `[21635, 21648, 21650]` |
| `run_ids` | `[47211411237, 47213387040, 47213502211]` |
| `recovered` | 3 |
| `also_failed` | 0 |
| `also_failed_prs` | 0 |

The row's `prs` and `run_ids` hold the same three PRs and three runs as the CI table above,
and `recovered` matches its three retry recoveries. The one difference is order: the two
arrays cannot be paired by position. Their first entries are #21635 and 47211411237, while
the table pairs that run with #21648.

The GitHub Actions API, read on 2026-12-24, reported each run and its shard job as
`completed` at attempt 1, with the following results.

| Affected PR | Workflow run | Run final conclusion | Shard 13/16 job final conclusion |
| --- | --- | --- | --- |
| #21648 | 47211411237 | `success` | `success` |
| #21635 | 47213387040 | `success` | `success` |
| #21650 | 47213502211 | `success` | `success` |

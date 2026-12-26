# The 25 historical now-view failures compared with two repaired causes

Historical rows examined: 25

Cause comparison conclusion: Neither cause explains any of the 25 rows; strict foreign-dependency plan parse 0 matches, malformed question store 0 matches, overlap 0, unmatched 25.

Every row's error is `database is locked`. This replaces the UNKNOWN result in [the earlier row accounting](now-view-failed-row-accounting.md), which did not have the original rows.

## How the rows were selected

The [scout filing](https://github.com/craigoley/remudero/blob/c8c24a64ef0e4d11da7bdccceb60efebe9c84761/plan/tasks.d/W1-T9519-scout-read-model-now-view-failed.yaml) records 25 `read_model.now_view_failed` rows in a trailing seven days: 10 in the older half and 15 in the newer. `scoutSymptoms` in [scout-gardener.ts](../../src/lib/scout-gardener.ts) counts rows from seven days before the scan through the scan, with the midpoint in the newer half.

- **Scan time.** Filing commit `c8c24a64ef` (`2026-10-14T19:44:23Z`) falls inside scout pass `GARDEN-scout-1792007004880`, whose first row read here is at `2026-10-14T19:43:45.823Z` and whose scorecard at `19:45:47.310Z` names the filing PR [#11778](https://github.com/craigoley/remudero/pull/11778).
- **Window used.** The seven days ending `2026-10-14T19:43:24.880Z`, the time in the pass's run id. Ending at the commit time selects the same rows.
- **Reconciliation.** The window holds 25 distinct rows, split 10 older and 15 newer, as filed. The row before it is `2026-10-07T18:01:53.502Z`; the next after it is on October 15.
- **Source coverage.** The host ledger was read on 2026-12-24: 539 gzip archives, 0 plain rotations and 1 live file, with 0 unread. Its oldest row is `2026-09-15T00:00:05.240Z`, before the window. Identical lines were counted once.

The 30-day ledger extract supplied for this task starts on 2026-11-24, so it holds none of these rows.

## Row dispositions

All rows have instance `core` and no `class` field. "Unmatched" means the error is neither of the two compared causes.

| # | Half | Timestamp (UTC) | Serve run | Exact error text | Foreign-dependency parse | Question store | Disposition |
| ---: | --- | --- | --- | --- | --- | --- | --- |
| 1 | older | `2026-10-07T19:45:47.536Z` | `SERVE-1791401786607` | `database is locked` | no | no | unmatched |
| 2 | older | `2026-10-07T21:37:28.346Z` | `SERVE-1791408344257` | `database is locked` | no | no | unmatched |
| 3 | older | `2026-10-07T21:37:38.439Z` | `SERVE-1791408344257` | `database is locked` | no | no | unmatched |
| 4 | older | `2026-10-07T23:27:46.673Z` | `SERVE-1791415033636` | `database is locked` | no | no | unmatched |
| 5 | older | `2026-10-08T00:27:53.104Z` | `SERVE-1791418454793` | `database is locked` | no | no | unmatched |
| 6 | older | `2026-10-08T01:43:32.842Z` | `SERVE-1791422689899` | `database is locked` | no | no | unmatched |
| 7 | older | `2026-10-08T02:04:05.886Z` | `SERVE-1791424821906` | `database is locked` | no | no | unmatched |
| 8 | older | `2026-10-08T04:49:09.534Z` | `SERVE-1791433373673` | `database is locked` | no | no | unmatched |
| 9 | older | `2026-10-08T04:49:14.679Z` | `SERVE-1791433373673` | `database is locked` | no | no | unmatched |
| 10 | older | `2026-10-08T05:04:33.082Z` | `SERVE-1791433373673` | `database is locked` | no | no | unmatched |
| 11 | newer | `2026-10-12T22:39:31.482Z` | `SERVE-1791820599189` | `database is locked [connection=595b0aba-9d4f-4d1f-be0a-d38d4f842b15/writer pid=162 thread=10 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 12 | newer | `2026-10-12T22:39:37.005Z` | `SERVE-1791820599189` | `database is locked [connection=595b0aba-9d4f-4d1f-be0a-d38d4f842b15/writer pid=162 thread=10 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 13 | newer | `2026-10-13T12:23:29.900Z` | `SERVE-1791874566497` | `database is locked [connection=32fc68be-f6a7-47d5-8d13-b876ca524934/writer pid=127 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 14 | newer | `2026-10-13T12:31:30.722Z` | `SERVE-1791874566497` | `database is locked [connection=32fc68be-f6a7-47d5-8d13-b876ca524934/writer pid=127 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 15 | newer | `2026-10-13T13:33:16.994Z` | `SERVE-1791874566497` | `database is locked [connection=32fc68be-f6a7-47d5-8d13-b876ca524934/writer pid=127 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 16 | newer | `2026-10-13T13:56:44.887Z` | `SERVE-1791874566497` | `database is locked [connection=32fc68be-f6a7-47d5-8d13-b876ca524934/writer pid=127 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 17 | newer | `2026-10-13T13:56:49.327Z` | `SERVE-1791874566497` | `database is locked [connection=32fc68be-f6a7-47d5-8d13-b876ca524934/writer pid=127 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 18 | newer | `2026-10-13T14:18:19.836Z` | `SERVE-1791900607569` | `database is locked [connection=30e545c6-e103-4262-9948-55d794c5dcc7/writer pid=127 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 19 | newer | `2026-10-13T14:19:06.442Z` | `SERVE-1791900607569` | `database is locked [connection=30e545c6-e103-4262-9948-55d794c5dcc7/writer pid=127 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 20 | newer | `2026-10-13T14:34:24.493Z` | `SERVE-1791900607569` | `database is locked [connection=30e545c6-e103-4262-9948-55d794c5dcc7/writer pid=127 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 21 | newer | `2026-10-13T14:35:38.490Z` | `SERVE-1791900607569` | `database is locked [connection=30e545c6-e103-4262-9948-55d794c5dcc7/writer pid=127 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 22 | newer | `2026-10-13T21:29:39.404Z` | `SERVE-1791921349179` | `database is locked [connection=a0670d45-938c-4941-bc94-aa6bceee0dd7/writer pid=162 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 23 | newer | `2026-10-13T21:56:17.258Z` | `SERVE-1791921349179` | `database is locked [connection=a0670d45-938c-4941-bc94-aa6bceee0dd7/writer pid=162 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 24 | newer | `2026-10-13T22:15:26.830Z` | `SERVE-1791921349179` | `database is locked [connection=a0670d45-938c-4941-bc94-aa6bceee0dd7/writer pid=162 thread=9 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |
| 25 | newer | `2026-10-14T12:28:04.649Z` | `SERVE-1791980175174` | `database is locked [connection=21045f48-60b1-4cdc-9e63-9a7d5dcabea6/writer pid=128 thread=12 path=/home/node/rmd-scratch/read-model/core.v1.sqlite]` | no | no | unmatched |

| Count | Rows |
| --- | ---: |
| Matched: strict foreign-dependency plan parse | 0 |
| Matched: malformed question store | 0 |
| Matched: both (overlap) | 0 |
| Unmatched | 25 |

The 10 older rows carry the bare message. The 15 newer rows add the connection, writer and database path, all naming `core.v1.sqlite`. The error text names a lock on a database. It does not show what held the lock, and this comparison does not attribute one.

## The two causes and their repairs

### Strict foreign-dependency plan parse

The error is a plan rejection of the form `task <id>: depends_on unknown task '<id>'`. No row has it.

- **Fix.** [PR #19696](https://github.com/craigoley/remudero/pull/19696) (`1361047380`, merged in November) reads another instance's plan with [`nowInstancePlan`](../../src/lib/now-view.ts) and [`instancePlanLoader`](../../src/lib/instance-gateway.ts), which keep another repository's unseen dependencies.
- **Regression coverage.** [W1-T13826 criteria 1 to 3](../../test/serve-reads-an-instance-plan-whose-other-repository-tasks-name-unseen-dependencies.test.ts) cover the kept foreign dependency, the still-strict own-repository dependency and the now view's use of the rule.

### Malformed question store

A line that is valid JSON but not an object, such as `null`, makes `taskQuestionDecisions` in [now-decisions.ts](../../src/lib/now-decisions.ts) throw `Cannot read properties of null (reading 'question')`. No row has that error or any JSON parse error.

**This cause is only partly repaired on main.** Calling `taskQuestionDecisions` with a `null` line at `6a6f9e838a` still throws that error.

- **Lines that are not JSON.** `readQuestionStore` already skipped them on October 1 (`c1758e87d2`). [PR #19873](https://github.com/craigoley/remudero/pull/19873) added the skipped count that marks the source partial. Coverage is `the question store skips a torn line and names an unreadable store` in [now-decisions.test.ts](../../test/now-decisions.test.ts).
- **Valid JSON that is not a record.** Commit [`3265c29492`](https://github.com/craigoley/remudero/commit/3265c2949261422131b419ee59fea2306d75dfdc) validates records before projection. Its [regression fixture](https://github.com/craigoley/remudero/blob/4d002893ea5f424598942dd77185466d1c49a7ca/test/scout-read-model-now-view-failed.test.ts) supplies `null` and other invalid entries. Neither is in main's history; both belong to [PR #21139](https://github.com/craigoley/remudero/pull/21139), which the earlier row accounting read as closed without merging.

## Lock recurrence after 2026-10-14

Locked now-view failures continued after the tabled window. The last one in the rows read is `2026-10-26T15:41:23.567Z`.

A "locked" row is one whose error contains `database is locked`. The rows are a host ledger extract for the four steps below, from `2026-10-06T08:25:53.958Z` to before `2026-12-25T08:25:53.958Z`: 50,217 rows from 535 gzip archives and 1 live file, with 0 unread. The newest row is `2026-12-25T07:45:41.578Z`. October and December are partial months.

### Control

Control result: 25 locked `read_model.now_view_failed` rows from `2026-10-07T19:43:24.880Z` to `2026-10-14T19:43:24.880Z`. Their timestamps are identical to the 25 tabled above.

### After the window

Lock recurrence result: yes, 196 locked `now_view_failed` rows exist after `2026-10-14T19:43:24.880Z`, all on `core`, on 2026-10-15, 10-17, 10-18, 10-19, 10-20, 10-21, 10-22, 10-23, 10-24, 10-25 and 10-26.

| Instance | Month | Locked rows after the window | First (UTC) | Last (UTC) |
| --- | --- | ---: | --- | --- |
| core | 2026-10 | 196 | `2026-10-15T12:23:48.380Z` | `2026-10-26T15:41:23.567Z` |

No locked `now_view_failed` row was read for any instance in November or December.

| Date (2026) | 10-15 | 10-17 | 10-18 | 10-19 | 10-20 | 10-21 | 10-22 | 10-23 | 10-24 | 10-25 | 10-26 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Rows | 2 | 22 | 44 | 43 | 9 | 25 | 5 | 12 | 8 | 6 | 20 |

### All four steps by instance and month

An instance and month with no line for a step had no rows read for it. That is not a measured count of zero failures. `read_model.now_view_recovered` had no rows read at all.

| Step | Instance | Month | Rows read | Locked | First locked (UTC) | Last locked (UTC) |
| --- | --- | --- | ---: | ---: | --- | --- |
| `now_view_failed` | askthebot | 2026-12 | 1 | 0 | none | none |
| `now_view_failed` | core | 2026-10 | 259 | 259 | `2026-10-06T18:22:44.081Z` | `2026-10-26T15:41:23.567Z` |
| `now_view_failed` | core | 2026-11 | 761 | 0 | none | none |
| `now_view_failed` | neondrift | 2026-12 | 8 | 0 | none | none |
| `now_view_failed` | oleyarcade | 2026-11 | 30194 | 0 | none | none |
| `now_view_failed` | ops | 2026-11 | 3254 | 0 | none | none |
| `now_view_failed` | site | 2026-11 | 77 | 0 | none | none |
| `now_view_failed` | wildtrails | 2026-12 | 3 | 0 | none | none |
| `now_view_failed` | wordisles | 2026-12 | 3 | 0 | none | none |
| `tick_failed` | askthebot | 2026-12 | 9 | 0 | none | none |
| `tick_failed` | core | 2026-10 | 10003 | 10003 | `2026-10-06T13:53:37.969Z` | `2026-10-28T16:14:03.113Z` |
| `tick_failed` | core | 2026-11 | 3 | 3 | `2026-11-05T02:15:50.526Z` | `2026-11-05T02:16:01.191Z` |
| `tick_failed` | core | 2026-12 | 6 | 6 | `2026-12-24T02:07:49.949Z` | `2026-12-25T04:55:03.126Z` |
| `tick_failed` | neondrift | 2026-12 | 413 | 0 | none | none |
| `tick_failed` | oleyarcade | 2026-11 | 128 | 0 | none | none |
| `tick_failed` | ops | 2026-11 | 13 | 0 | none | none |
| `tick_failed` | wildtrails | 2026-12 | 65 | 0 | none | none |
| `tick_failed` | wordisles | 2026-12 | 279 | 0 | none | none |
| `view_cost_write_failed` | (no instance field) | 2026-10 | 3436 | 3436 | `2026-10-12T17:20:18.157Z` | `2026-10-26T15:47:27.330Z` |
| `view_cost_write_failed` | console | 2026-10 | 562 | 562 | `2026-10-13T06:01:45.397Z` | `2026-10-26T15:50:59.986Z` |
| `view_cost_write_failed` | core | 2026-10 | 19 | 19 | `2026-10-13T12:20:06.996Z` | `2026-10-23T01:26:43.720Z` |
| `view_cost_write_failed` | core | 2026-12 | 1 | 1 | `2026-12-22T21:57:52.667Z` | `2026-12-22T21:57:52.667Z` |
| `view_cost_write_failed` | site | 2026-10 | 720 | 720 | `2026-10-12T22:39:22.724Z` | `2026-10-26T15:46:23.424Z` |

### Other now-view errors

These are all the other error texts on `read_model.now_view_failed` in the window. The locked rows total 259: 38 before the tabled window, 25 in it and 196 after it.

| Rows | Error text |
| ---: | --- |
| 30,194 | `cannot read plan file (/home/node/rmd-instances/oleyarcade/repos/oley-arcade/plan/tasks.yaml): Error: ENOENT: no such file or directory, stat '/home/node/rmd-instances/oleyarcade/repos/oley-arcade/plan/tasks.yaml'` |
| 3,254 | `task W1-T13722: depends_on unknown task 'W1-T10840'` |
| 761 | `Cannot read properties of undefined (reading 'map')` |
| 77 | `cannot read plan file (/home/node/rmd-instances/site/repos/remudero-site/plan/tasks.yaml): Error: ENOENT: no such file or directory, stat '/home/node/rmd-instances/site/repos/remudero-site/plan/tasks.yaml'` |
| 8 | `cannot read plan file (/home/node/rmd-instances/neondrift/repos/neon-drift/plan/tasks.yaml): Error: ENOENT: no such file or directory, stat '/home/node/rmd-instances/neondrift/repos/neon-drift/plan/tasks.yaml'` |
| 3 | `cannot read plan file (/home/node/rmd-instances/wordisles/repos/v0-word-archipelago/plan/tasks.yaml): Error: ENOENT: no such file or directory, stat '/home/node/rmd-instances/wordisles/repos/v0-word-archipelago/plan/tasks.yaml'` |
| 3 | `cannot read plan file (/home/node/rmd-instances/wildtrails/repos/wild-trails/plan/tasks.yaml): Error: ENOENT: no such file or directory, stat '/home/node/rmd-instances/wildtrails/repos/wild-trails/plan/tasks.yaml'` |
| 1 | `cannot read plan file (/home/node/rmd-instances/askthebot/repos/askthebot/plan/tasks.yaml): Error: ENOENT: no such file or directory, stat '/home/node/rmd-instances/askthebot/repos/askthebot/plan/tasks.yaml'` |

Since [W1-T14586](https://github.com/craigoley/remudero/pull/20600) (`662be1d599`, committed `2026-11-24T03:10:16Z`), `eachInstance` in [now-view.ts](../../src/lib/now-view.ts) does not log a repeat of an instance's previous error class and message. Later row counts are therefore not failure counts. All locked `now_view_failed` rows read here predate that change.

### Connection the now view writes through

Now-view write connection: the views thread's own connection from `attachReadModel`, not the projector's writer connection. Line numbers are at `bc9f8d51f3`.

- **Open.** `attachViews` opens `slot.db` with `attachReadModel` at `src/lib/read-model-worker.ts:1368`. `attachReadModel` creates a second, writable `DatabaseSync` at `src/lib/read-model-db.ts:808`. The views ticker is created with `viewsOnly: true` at `src/lib/read-model-worker.ts:2721`.
- **Hand-off.** The worker passes that `db` and `lease` to views at `src/lib/read-model-worker.ts:2331`. The now view passes them to `createBoardProjection` at `src/lib/now-view.ts:1523-1524`.
- **Writes.** `withWriteTransaction` runs `BEGIN IMMEDIATE` on that connection from `src/lib/board-projection.ts:1946` and `:2090`, and from `src/lib/board-resume.ts:33`. `createBoardProjection` also runs its table DDL on it outside that wrapper, at `src/lib/board-projection.ts:928`.
- **Projector writer.** The projector opens a different connection with `openProjectorReadModel` at `src/lib/read-model-worker.ts:1390`. Its ticker is given `views: []` at `src/lib/read-model-worker.ts:3282`, so it builds no now view.

The two connections open the same store file and use the same lease name and holder (`src/lib/read-model-worker.ts:1378`). The `/writer` tag in an error names a writable connection, so it does not identify the projector. This is a reading of current source. It does not show which statement raised a historical row or what held the lock.

### The three lock repairs

Merge dates of the lock repairs: taken from the commits on `origin/main` (`fd214b01a8`) that carry each task's `Remudero-Task` trailer. A locked `now_view_failed` row follows all three.

| Task | Commit | Merged (UTC) | Locked now-view rows after it | First after it (UTC) |
| --- | --- | --- | ---: | --- |
| W1-T5177, readers on read-only connections ([#10267](https://github.com/craigoley/remudero/pull/10267)) | `c9415c335a` | `2026-10-09T07:24:30Z` | 211 | `2026-10-12T22:39:31.482Z` |
| W1-T9501, names the holder, diagnostic only ([#12817](https://github.com/craigoley/remudero/pull/12817)) | `5944e9cd52` | `2026-10-18T20:29:50Z` | 130 | `2026-10-18T22:19:15.376Z` |
| W1-T10207, ordinary tick projection ([#12938](https://github.com/craigoley/remudero/pull/12938)) | `a627e45b97` | `2026-10-19T16:05:52Z` | 96 | `2026-10-19T16:25:21.585Z` |

The last locked row after each is `2026-10-26T15:41:23.567Z`. A merge date is not a deployment time, and the builds running at those rows were not checked.

### Not established

- What held the lock in any row.
- What ended the locked now-view rows after October 26.
- The store lock errors have not all stopped: `read_model.tick_failed` on `core` has locked rows on 2026-12-24 and 12-25.

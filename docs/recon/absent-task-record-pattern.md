# Absent task record: how it is rendered, ledgered and delivered

Read at HEAD 404248d0e4. Line numbers are from this worktree and drift; the task text cited
some older ones (noted where they differ).

## 1. Render paths (`src/lib/task-record-context.ts`)

`renderTaskRecordContext` (line 55) picks one of four forms:

1. Inline contract, when `taskRecordDelivery(contract)` (line 51) is `"inline"`, i.e. the contract
   is from the ops catalog or carries `absentInWorktree`. It renders through `inlineContract`
   (line 105). For a public record that is absent it opens with `absentRecordNotice` and then the
   contract (title, files, criteria, design).
2. Absent notice, when `recordPath` is empty and `criteria` is `undefined`:
   `renderAbsentTaskRecordContext` (line 82). It returns the notice, the `plan#<id>` citation and
   any criteria passed. It is never an empty string.
3. Unlocated form, when `recordPath` is empty and `criteria` is passed: `unlocatedRecord`
   (line 88). It tells the worker to look in its own worktree and carries the criteria.
4. Pointer, when `recordPath` is set and the contract is not inline.

The inline contract for an absent public record is built by
`absentPublicTaskRecordContract(task)` (line 34). It sets `absentInWorktree: true` and the visible
criteria.

## 2. The live dispatch choice (`src/cli/commands/run-task-verb.ts`)

Line 6089: `recordContract = opsTaskContract ?? (recordPath === undefined ?
absentPublicTaskRecordContract(task) : undefined)`. With no ops contract and no worker-visible
`recordPath`, the dispatcher therefore delivers the contract inline, with `absentInWorktree`.
Line 6091 then feeds those criteria into `promptTask`. The inline transport is the one that
reaches the worker in a live run.

## 3. The ledger row

`TASK_RECORD_ABSENT_STEP` is `"task_record.absent"` (`src/lib/ledger.ts` line 705). It is written
at `run-task-verb.ts` line 6306 (the task text said 6344), once per dispatch, with `task_id` and
`resolver` (`taskRecordPath` or `workerVisibleRecordPath`). The guard at line 6305 is
`!opsTaskContract && recordPath === undefined`, so an ops contract never writes it.
`test/recon-degrade.test.ts` pins it: "an unresolvable task record is ledgered once as
task_record.absent" (line 670), the no-row case for a resolvable record (line 678), the row shape
(line 729) and "names no absolute path or guessed filename" (line 755).

## 4. `taskRecordContextLine` has no caller in src

`taskRecordContextLine` is defined at `run-task-verb.ts` line 2651 (task text: 2691). It is only
bound into the helpers object (line 4254) and re-exported by the wrapper in `src/run-task.ts`
line 9398 (task text: 9391). Nothing else in `src/` calls it. Its callers are tests
(`test/recon-degrade.test.ts` and others). It calls `renderAbsentTaskRecordContext` for the
absent case, which always returns a non-empty notice. The empty-string premise of the blocked
absent-record task is therefore stale: it does not describe live code. The live transport is the
inline contract from `absentPublicTaskRecordContract(task)`, not a rendered line.

## 5. Test gap

No test under `test/` drives the public-absent inline path (`absentPublicTaskRecordContract` into
`inlineContract` via `recordContract`). W1-T18841 is the guard for it.

## 6. Public absence is not catalog absence

`findTaskInCatalogs` (`src/lib/task-lookup.ts` line 208) resolves the public plan first, then the
ops catalog. The outcome type is at lines 30-35 (`found`, `absent`, `unreadable`). `absent` is
returned at line 225 (ops destination off) and line 233 (id not in the ops snapshot). A task
missing from the worker's tree can still be `found` in the public plan, which is why the dispatcher
builds the contract from `task` rather than from a lookup miss.

## 7. Ledger count (30 days, 2026-11-25 to 2026-12-25)

4 `task_record.absent` rows (1 live and 352 gzip ledger sources read, none unread; newest
2026-12-24T22:45:08Z). All four have `resolver: taskRecordPath`:

| resolver | rows |
|---|---|
| taskRecordPath | 4 |
| workerVisibleRecordPath | 0 |

Task ids: `wt-sbx-29` (2 rows, 2026-12-21) and `wt-sbx-32` (2 rows, 2026-12-24); both look like
sandbox worktree names, not plan tasks. This doc does not establish why they were dispatched.

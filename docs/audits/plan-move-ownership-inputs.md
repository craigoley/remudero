# Plan-move ownership inputs

The plan mover reads each open PR's changed files, but ownership compares them with the task record's own path, not its declared `files:`.

Verified at checkout `d7fdf5fd383caec574d9f2eebeb010817450f5fb`. The citations below are pinned to that revision.

## What reaches the ownership check

`publicOwner(id, path, remote, open)` checks a dispatch claim, a run branch, or an open PR
that names the task through its run branch or exact `Remudero-Task:` body line, or changes
the record path. It returns the ownership reason, or `undefined` when none applies
([plan-task-move.ts:306–314](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-move.ts#L306-L314)).

The production data path is:

1. `readState` reads the public repository through the supplied GraphQL reader or the
   default `graphqlRead`, which calls GitHub's GraphQL API. It builds `state.open` with
   `openSnapshot(await wholeOpen(...))`
   ([plan-task-migration.ts:38](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L38),
   [readState:398–415](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L398-L415)).
2. `wholeOpen(` follows every page of the open PR list and every page of each PR's
   changed files. It replaces each PR's `files` connection with the collected path nodes
   and completed pagination metadata. `openSnapshot` rejects incomplete PR or file counts
   and malformed paths, so missing evidence cannot silently become an unowned result
   ([plan-task-migration.ts:292–335](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L292-L335)).
3. `movePlanTask` obtains that state from `readState`. Its converge loop passes the public
   and ops catalog originals into `plannedConverge`, which calls
   `publicOwner(id, pub.path, publicRefs, state.open)` after the amendment, referrer and
   citation checks
   ([plan-task-move.ts:372–378](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-move.ts#L372-L378),
   [read:420](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-move.ts#L420),
   [converge:447–478](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-move.ts#L447-L478)).

## Why declared files do not reach it

`plannedConverge` receives `CatalogOriginal` values: `path`, serialized `text`, `blob`,
`single` and `shard`. It does not receive a parsed `Task`. Although the original text
contains the record's declarations, the ownership call reads only `pub.path`; it never
extracts `Task.files`. The parsed task is available in the surrounding converge loop
through `ops.plan.byId`, where its `moved_from` value is read, but its declared files are
not passed onward
([CatalogOriginal:18](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L18),
[plan-task-move.ts:372–378](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-move.ts#L372-L378),
[converge:450–457](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-move.ts#L450-L457)).

`CarriedTask.files` is the only declared-file-shaped value on this ownership path, and it
carries only the record path. Selection's `carriedOf` constructs `files: [path]`; the
mover supplies `files: [m.path]` to `liveHeadJudge`. The stable re-read passes those paths
to `taskOwned`. Selection's `indexedOwnership` likewise supplies `[path]` to
`ownedByOpenPull`, not the record's declared files
([CarriedTask:416–419](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L416-L419),
[carriedOf:695–696](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L695-L696),
[mover:509–511](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-move.ts#L509-L511),
[stable:431–434](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L431-L434),
[indexedOwnership:357–364](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L357-L364)).

This exclusion is deliberate. The **2026-11-26 operator ruling**, recorded in the
`taskOwned` and `CarriedTask` comments, says that a PR editing only code in a record's
declared `files:` does not own the task. Shared hot files otherwise kept records pinned
on the public catalog indefinitely. Naming the task or editing its record still owns it.
Threading declared files into `publicOwner` would reverse that ruling and requires a new
operator ruling first
([plan-task-migration.ts:346–354](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L346-L354),
[CarriedTask comment:416–418](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L416-L418)).

## Duplicate ownership rule

`publicOwner` and `taskOwned` (with `ownedByOpenPull`) implement two copies of one
ownership rule: dispatch claim, run branch, task-naming PR, or PR editing the record path.
The mover returns a reason string; migration returns a boolean. Neither implementation
uses overlap with the record's declared files
([publicOwner:306–314](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-move.ts#L306-L314),
[migration ownership:342–354](https://github.com/craigoley/remudero/blob/d7fdf5fd383caec574d9f2eebeb010817450f5fb/src/lib/plan-task-migration.ts#L342-L354)).

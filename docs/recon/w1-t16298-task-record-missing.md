# W1-T16298 task record location

W1-T16298 was filed in the ops catalog and never merged into the public `plan/tasks.d` history checked here.

## OBSERVED

- The public `origin/main` at `f52a38c23bfff5e93c068772fa4d2c98dc01f4fe`
  matched the advertised remote tip on 2026-12-17. That tree and the reported
  worker checkpoint `32560ff081edc74d0589ca95a99357dc53c1741e` each contain
  5,350 tracked shards. An exact ID search of each monolith and shard directory
  found W1-T10000 and no W1-T16298 declaration. The public
  `git log --all -S W1-T16298 -- plan` returned no changes, and the shard
  filename search found no addition or removal. The same history searches for
  the W1-T10000 shard found its filing at `b5bc797efe`. These checks used Git's
  tracked trees and history, independent of the worktree search ignore rules.
- The public remote advertises the reservation ref `refs/rmd-id/W1-T16298`.
  The earliest filing found is ops main commit `f9818847c7` on December 7,
  which added
  `plan/tasks.d/W1-T16298-a-pinned-codex-reviewer-spawns-on-its-pinned-model.yaml`.
  Ops main snapshot `381ca31184`, dated before the reported checkpoint, already
  contains the shard. Ops commit `ebe5cd061a` later updated the same record's
  status, and the shard remains in the inspected ops tracking tip `e5b5c74840`.
  The public code landed separately at `a7139bdea1`.
  [Public implementation PR #21920](https://github.com/craigoley/remudero/pull/21920)

The ops chronology comes from local tracking history. The original reservation
event, the exact catalog revision used by the December 8 runner, and its full
prompt were unavailable. The checkpoint and current code both contain the reader
chain below. Replaying the historical shard through the current path resolver and
prompt renderers reproduced the missing path in recon and the inline contract in
implement context.

## CAUSE

1. On a public plan miss, the runner calls `findTaskInCatalogs` and composes
   the returned ops plan into its dispatch plan. The ops snapshot reader gives
   each shard a label of the form `tasks.d/<file>`. The plan parser keeps that
   label as the task's `sourcePath`. The label is relative to the ops catalog's
   `plan/` directory. [Catalog lookup](../../src/lib/task-lookup.ts)
   · [Ops reader](../../src/lib/ops-catalog-source.ts)
   · [Runner](../../src/cli/commands/run-task-verb.ts)
2. `taskRecordPath` receives the composed plan and returns the selected task's
   `sourcePath` without reading the worker tree. `workerVisibleRecordPath`
   passes a relative string through unchanged. It rebases absolute paths but
   does not verify that the resulting file exists in the worker checkout.
   The two prompt helpers, `workerVisibleRecordPath` and
   `taskRecordContextLine`, are exposed through `src/run-task.ts` and
   implemented in `run-task-verb.ts`. [Plan resolver](../../src/lib/plan.ts)
   · [Runner exports](../../src/run-task.ts)
   · [Runner helpers](../../src/cli/commands/run-task-verb.ts)
3. The recon spawn passes that string to `renderReconPrompt`, which tells the
   worker the record is one read away. The catalog label and the corresponding
   `plan/tasks.d/` path are both absent from the public checkout. Implement
   context uses the renderer behind `taskRecordContextLine` and already passes
   the inline ops contract from the same host lookup under W1-T14795. That
   inline path was present at the December 8 checkpoint and was used in this
   investigation's implement brief. [Recon renderer](../../src/lib/prompt-render.ts)
   · [Implement context renderer](../../src/lib/task-record-context.ts)

## RECOMMENDATION

Use the existing **W1-T14812** follow-up. Pass the run's existing ops contract
into `renderReconPrompt` and reuse `renderTaskRecordContext` for inline delivery.
Verify at the recon spawn that an ops task gets its contract without a dead file
pointer, and preserve the existing pointer for public-catalog tasks. Keep the
authoritative shard in ops.

W1-T2631 addressed the case where the resolver returns `undefined` and the
prompt silently omits the record line. Here the resolver returns a nonempty ops
label, so recon emits an instruction for a file outside its checkout. W1-T2631
is retired, and W1-T15536 has since added an explicit absence bullet to the
implement renderer. W1-T14812 covers the remaining recon delivery path, so this
finding needs no duplicate task.

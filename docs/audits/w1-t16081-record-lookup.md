# W1-T16081 record lookup

W1-T16081 record lookup result: FOUND in the authoritative `craigoley/remudero-ops` catalog; it is missing from this public checkout's task shards, not from the ops store.

Inspected on 2026-12-18 against public checkout
`cd396e0c20f07c27ef8ad01876565eb3851c6a25`. Locally stored `origin/main`
matched HEAD (behind/ahead counts 0/0); this is not a live public-main freshness claim.

## Authoritative provenance

The authenticated GitHub connector read ops `main` at
`cf9cbbafd25634dee8e5b57dc67e4ee9da34179f` (commit timestamp
2026-12-18T16:58:22Z), then its recursive tree (`truncated: false`, 4,921 entries).
The tree located the shard, and a contents read at the same commit confirmed its
bytes and `id: W1-T16081`:

- Repository: `craigoley/remudero-ops`.
- Ref: `refs/heads/main`, pinned to the commit above.
- Record: `plan/tasks.d/W1-T16081-recon-name-the-outstanding-worker-preference-assignment-path-and-rule-wh.yaml`.
- Blob: `9ce666945117abcc6a6551ffd855a13cd4714183`.
- [Pinned authoritative record](https://github.com/craigoley/remudero-ops/blob/cf9cbbafd25634dee8e5b57dc67e4ee9da34179f/plan/tasks.d/W1-T16081-recon-name-the-outstanding-worker-preference-assignment-path-and-rule-wh.yaml).

The task-path commit history returned two revisions: the original filing
`71c32eea0123d20bf665b471e17431c3c422d7d3` (2026-12-05, ops PR #3091)
and status reconciliation `cb20f4415b03550db3799b93e5f1fe6137dbd72f`
(2026-12-16, ops PR #4635). Reading the same path at the original filing returned
blob `f5351876042e417499aeb64a93d23ad23f04c15a`.
The original and current records differ only in status; the requirement and
references are unchanged. Status is not used here to establish a PR's merge state.

Title: “Recon: name the outstanding worker-preference assignment path and rule whether src/lib/worker.ts needs an open task's scope”.

The recovered requirement allows the investigation to find no outstanding path
and no owner. Its acceptance asks for OUTSTANDING, OWNER, the already-covered
Sol-trial stand-aside, and a final retirement or named-task re-scope verdict.
It does not require an implementation merely because the harvested scope question
mentions `src/lib/worker.ts`.

## Referenced task resolution

referenced open task: no open-task reference was found in either revision of W1-T16081; no exact target task or authoritative target record can be named from those bytes.

The record's provenance points back to W1-T13447 and
[PR #21674](https://github.com/craigoley/remudero/pull/21674). W1-T13447 is the
source of the follow-up, not a named open destination for the scope addition.
GitHub's PR metadata reports #21674 merged at 2026-12-04T20:17:30Z, merge commit
`afadb5096f46da25cc1d0877e5197f8fa79da556`, with trailer
`Remudero-Task: W1-T13447`. The ten returned discussion entries supplied no
matching outstanding-worker-preference scope reference. This does not reconstruct
an unspecified target from private run transcripts.

W1-T9427 and W1-T9428 are unrelated predecessor-transcript tasks. Their authoritative
public shards, at the inspected HEAD, explicitly record retirement:

- `plan/tasks.d/W1-T9427-investigate-access-to-predecessor-transcripts-outside-worktree.yaml`, retirement at line 16.
- `plan/tasks.d/W1-T9428-add-transcript-ingestion-pipeline-to-import-external-predecessor-transcr.yaml`, retirement at line 11.

Neither recovered W1-T16081 revision names them. They are not candidates for the
missing open-task reference. Their historical scope-amendment decision in
`plan/decisions.d/W1-T9427-W1-T9427-1792614580201.md` does not establish an owner
for this separate routing question.

## Existing decisions and coverage

GitHub's API confirms [PR #22521](https://github.com/craigoley/remudero/pull/22521)
merged at 2026-12-16T13:50:46Z, with trailer `Remudero-Task: W1-T16081`.
Its merge commit `46bf43567af578bced5585d120b7c08158fb17e9` was read locally;
the resulting [scope note](../research/worker-preference-assignment-scope.md)
has blob `b73b48a6ce93f1dde8533057790f6fd36b8df575` at that commit.
It says OUTSTANDING: none, OWNER: none, and retires the harvested scope item.

The current checkout supports that narrow ruling:

- The material producer is `.remudero/mounts.yaml`: provider preferences at
  lines 234–236 and the reviewer preference at lines 246–247. `loadMounts` parses
  them in `src/lib/mounts.ts`; `resolveWorkerCapabilities` in
  `src/lib/worker.ts:2323` reads the table. `spawnWorker` passes the preferences
  and reviewer role to `policyForCapability` at line 3080. The returned metadata
  reaches both provider assignment emissions at lines 3369–3370 and 3980–3981.
  `workerSelectionAssignment` retains it, and `emitWorkerSelectionAssignment`
  calls the production callback; `src/lib/benchmark-run.ts:970` supplies a sink
  that records `worker.assignment`. These values have a production producer.
- W1-T12172's public shard is
  `plan/tasks.d/W1-T12172-a-review-goes-to-claude-first-and-to-codex-when-claude-is-not-eligible.yaml`.
  Its criterion-4 test in
  `test/routing/a-review-goes-to-claude-first-and-to-codex-when-claude-is-not-eligible.test.ts:276`
  covers the assignment row, experiment draw and role preference.
- W1-T14297's authoritative ops shard at the pinned ops commit is
  `plan/tasks.d/W1-T14297-build-and-fix-work-prefers-codex-while-reviews-keep-claude.yaml`,
  blob `d8f70308b76d98d493c65535978819f5511a45a8`. Its existing suite,
  `test/routing/build-and-fix-work-prefers-codex-while-reviews-keep-claude.test.ts`,
  covers preference routing, fallback, operator precedence and learner behavior.
- `applyFixLearner` in `src/lib/worker.ts:2160` detects a Sol-trial assignment
  and excludes its Codex model from the learner's re-read. The existing
  `W1-T13447 criterion 3: the fix learner stands aside from a Sol trial task's Codex model`
  test in
  `test/routing/sol-6-2-and-sol-6-1-are-randomized-per-task-on-the-codex-sol-seats.test.ts:355`
  asserts that the assigned, routed and launched model stays Sol 6.1 despite
  learner evidence favoring Sol 6.2.

All three existing routing suites named above were run together at the inspected
public SHA with `node --test --import tsx --import ./test/setup/tmp-hygiene.ts`:
25 tests passed, zero failed, zero skipped; process exit 0. No test or source
implementation was changed for this lookup.

## Lookup boundaries

Stores checked were the public checkout's tracked `plan/` and 5,350 task shards,
the public W1-T16081 implementation commit and note, the pinned private ops tree
and record contents, ops task-path history and original contents, and GitHub PR
metadata for #22521 and #21674 plus #21674's discussion. W1-T12172 was a positive
control in the public catalog; W1-T16081 and this audit's W1-T17369 record were
both found in the ops tree. Before this edit the audit path was absent on
`origin/main`, so none of this task's three report proofs already passed.

This was a targeted lookup, not an all-ref public-history absence proof or a
full strict ops-catalog validation. No host ledger, denied state directory or
private transcript was read. The record-location gap is resolved; the remaining
limit is that the recovered record never specifies an open destination task.

scope recommendation: retain W1-T16081's retirement ruling; do not add src/lib/worker.ts to an unspecified open task. The recovered requirement permits no outstanding path, and the existing preference-assignment and Sol-trial coverage supports that outcome. A new scope addition would need a concrete missing production behavior and a named authoritative task record.

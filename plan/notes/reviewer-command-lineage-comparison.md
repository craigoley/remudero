# Reviewer command summaries vs tool lineage receipts (W1-T15546)

Observation base: checkout HEAD `f7f0afea3ecd780dc924635d2e28b5300572589a` (equal to cached
`origin/main`, 0/0 at observation; no fetch). Source facts below are read from that tree.

## Sample window and inclusion rules

- Intended sample: deployed `review.reviewer` ledger rows carrying `command_kinds`
  (`src/cli/commands/review.ts:2784`), joined by run to that run's `worker.tool_lineage` receipts
  (`src/lib/worker-tool-lineage.ts:235`). Intended inclusion: rows whose run has at least one
  receipt with a `commandKind`; exclusion: rows with no `command_kinds` (spawn carried no `reviewer`).
- Actual sample: **0 rows, 0 receipts.** The live ledger and receipt stream are private operational
  state, absent from this worktree (no `state/` directory) and outside this worker's access.
  No window was queried, so no positive control exists and **no live count is claimed**.
- Consequently every statement below is either a *source observation* (read from code at the HEAD
  above) or an *inference*; none is a measurement of deployed behaviour.

## Matching method

- Summary side: `WorkerToolLineage.commandKinds()` returns per-kind counts
  `{proof-rerun, test-run, read}`; adapters return them as `reviewerCommandKinds`
  (`worker-provider.ts:7980`, `worker.ts:5113`), recorded as `command_kinds`.
- Receipt side: each counted command call emits a receipt with `commandKind`, `commandDigest`
  (sha256 of the command text) and `cwd` (`worker-tool-lineage.ts:269-277`).
- Intended comparison per run: for each kind, count of receipts with that `commandKind` must equal
  `command_kinds[kind]`; plus per-receipt, re-derive the kind from the digest source where text is
  retained. Both sides come from the same `counted()` call, so a mismatch indicates a sink failure,
  duplicate use/result states, unsupported calls, or a shadow stream rather than classification.
  (Inference from code; not executed on live data.)

## Changed-flag reruns and exact argv matching

Observed in source: `classifyReviewerCommand` marks `proof-rerun` only when a simple command's
argv has the same length as the recorded proof argv and `base(argv[0])` equals `base(proof.command)`,
with every word equal after stripping the reviewer cwd / recorded cwd prefix and a leading `./`
(`sameArgv`, lines 136-140). Anything else that is `node --test`/`tsx --test`/vitest is `test-run`;
the rest is `read`.

Implication (inference from that predicate): a rerun of a recorded proof with an added, removed or
reordered flag (e.g. `--test-name-pattern`, `--reporter`, extra file path) has a different argv
length or word and is classified `test-run`, not `proof-rerun`; a changed-flag rerun of a non-test
proof command is classified `read`. Wrappers, env assignments, redirections and `bash -c` are
unwrapped before comparison, so those do not defeat a match. Both summary and receipts use the same
classifier, so the comparison would agree with itself on such rows: the receipts cannot reveal the
miss by kind alone; only the digest/command text (if retained) could.

Coverage gaps (source): the lineage is capped at `WORKER_TOOL_LINEAGE_MAX_CALLS = 2048`; calls without
a turn id or call id are not counted as normal receipts (lines 285-288); the summary is `undefined`
when the spawn is not a reviewer's. How often any of these occur in deployment is **not observed**.

## Evidence bound conclusion and release implication

- Observed: exact-argv matching exists and is the only route to `proof-rerun`; a changed-flag rerun
  cannot match it by construction.
- Not observed: how many deployed reviewer rows contain changed-flag reruns, and whether receipts
  and summaries disagree anywhere. Zero live rows were compared.
- Conclusion bounded to that evidence: exact argv matching **can** under-count proof reruns in
  `command_kinds` (they land in `test-run`/`read`); whether it **does**, or by how much, is
  undetermined. Because summary and receipts share a classifier, `command_kinds` alone is not
  evidence of rerun absence.
- Release implication for W1-T14740: any release decision there should not treat a low
  `proof-rerun` count as evidence that reviewers did not rerun proofs, and should wait for (or
  explicitly accept the absence of) an authorized-ops measurement of the digest/command text on a
  stated window. This note does not make that decision.

## Live measurement of summary counts against receipts (W1-T18619)

This section measures what the sections above could not. It compares counts by kind only, so it
says nothing about changed-flag reruns, which summary and receipts classify the same way.

### Measured window

- Window: 14 whole days, start date 2026-12-10 (08:57:22.325Z, inclusive), end date 2026-12-24
  (08:57:22.325Z, exclusive).
- Source: a host-side extract of `review.reviewer` and `worker.tool_lineage` rows, with no unread
  archives. `worker.tool_lineage_shadow` rows are a separate stream and are excluded.
- `review.reviewer` rows: 2,280. `worker.tool_lineage` receipts: 377,143.
Rows carrying command_kinds: 1,914 `review.reviewer` rows (366 rows carry none); joined receipts: 47,242.
- A "joined receipt" here has state `joined`, a `commandKind`, and a run id matching a carrying row.
  The window holds 68,283 receipts in state `joined` with a `commandKind`; the other 21,041 match no
  carrying row.
- Join: a receipt's run id is the sha256 of the run id (`encoded()` in
  `src/lib/worker-tool-lineage.ts`), so each row's run id was hashed the same way. Nothing was
  matched by time.

### Per-kind agreement counts

Each of the 1,914 carrying rows belongs to a different run. A run agrees on a kind when
`command_kinds[kind]` equals its joined receipt count for that kind.

| Kind | Summary count | Receipt count | Totals | Runs that agree | Runs that disagree |
|---|---|---|---|---|---|
| `proof-rerun` | 168 | 214 | disagree | 1,886 | 28 |
| `test-run` | 2,908 | 3,538 | disagree | 1,704 | 210 |
| `read` | 32,748 | 43,490 | disagree | 1,598 | 316 |

- All three kinds: 1,598 runs agree and 316 runs disagree on at least one kind.
- In every per-kind disagreement the receipt count is the higher one; in none is the summary higher.
- 272 of the 316 disagreeing runs have more than one `review.reviewer` row; 44 have exactly one.
  All 1,598 agreeing runs have exactly one.
- The cause of the excess receipts is **not established** by this measurement.
- Counting state `attempt` receipts instead gives `proof-rerun` 214, `test-run` 3,542 and `read`
  43,492, with the same 316 runs disagreeing on at least one kind.

### Unjoined runs

- Receipts carrying no run id: 51,002, across 3,988 worker streams. They are counted as unjoined and
  were never matched by time. Without a run id, the number of runs behind them cannot be determined.
- Of those receipts, 0 carry a `commandKind`, so they change no count in the table above.
- Separately, 749 run ids have `joined` command receipts but no carrying row: 740 have no
  `review.reviewer` row in the window and 9 have rows without `command_kinds`. They are outside the
  per-kind comparison.
- Carrying rows with no joined receipt at all: 0.

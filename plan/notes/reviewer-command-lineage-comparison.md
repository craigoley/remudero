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

# Where the record lives

W1-T14656 is in the private ops catalog, in
`plan/tasks.d/W1-T14656-the-machine-filing-judge-judges-ops-catalog-records.yaml`.
The local catalog checkout is `/home/node/Remudero/repos/remudero-ops`.
Its locally stored `origin/main` resolves to commit
`bbdd557a14c2649b523fe7d35c0645289560f4fd`; the record's blob is
`cf91c9af7a7e209e17fcb1457ab6b0a915de6806`.

Reproduce the pinned lookup:

```sh
git -C /home/node/Remudero/repos/remudero-ops show bbdd557a14c2649b523fe7d35c0645289560f4fd:plan/tasks.d/W1-T14656-the-machine-filing-judge-judges-ops-catalog-records.yaml
```

Verification read the local commit and its root, plan and shard trees directly,
verified their Git object hashes, and resolved the record's blob SHA. Hashing the
checkout record with Git's `blob <length>\0` header yielded that exact SHA, so
these recovered bytes belong to the pinned commit. No remote refresh was performed;
this establishes the local pin, not the current remote head.

`src/lib/ops-catalog-source.ts` supplies the production lookup contract:
`readOpsCatalogSnapshotAsync` binds repository identity, branch ref, commit, trees
and shard blobs, verifies blob bytes and rechecks the ref. The local-object check
above did not execute that full API snapshot reader or validate the entire catalog.
The first listed store holds the record, so the search stops here. No operator
untracked-file sweep or state-root staging inspection was needed or performed.

# Cited path reconciliation

The cited root-relative `tasks.d/W1-T14656-the-machine-filing-judge-judges-ops-catalog-records.yaml`
is not a path in the public code checkout. The corresponding shard is under
`plan/tasks.d/` in the ops catalog; the pinned lookup above resolves it there.
Searching this checkout's `plan/tasks.yaml` and `plan/tasks.d/` for `W1-T14656`
found no record. Those stores exist; the ops record itself supplies the positive
control for the identifier. The local public `origin/main` and this run's HEAD both
resolve to `c2c25b3f1919d6ecba118080def287e707390ebc`. The requested research
file was absent before this edit, so none of this task's four document proofs
already passed on that base.

`docs/operator-guide.md`, “Filing in the plan destination”, identifies the destination
checkout as `<root>/repos/<name>`, consistent with the ops checkout above.
Uncommitted filing/staging is the existing commit-bridge concern W1-T243, not a
second gap discovered here. The historical premise that `captureFeedback` only
writes locally has drifted: `src/lib/feedback.ts` now writes locally and attempts
best-effort `landFeedback`, retaining the local entry on landing failure.
`stageFeedbackCapture` queues daemon feedback under the state root via
`queueFeedbackRecord` (W1-T5460). No absence claim is made about those uninspected
fallback stores, and no new occurrence of W1-T243 is established.

# Acceptance criteria recovered

The following acceptance block is copied verbatim from the pinned W1-T14656
record, with indentation reduced for display. No criteria were inferred. References
to `origin/main` inside the quoted claims belong to that record's wording; they
are not new findings about current implementation behavior.

```yaml
acceptance:
  - claim: "productionMachineFilingJudgePorts' plan holds every queued ops record next to the public ones, composed by readVerifyHumanCadencePlan; on origin/main it is the public plan monolith at main alone"
    proof: "grep: W1-T14656 criterion 1 in test/plan/the-machine-filing-judge-judges-ops-catalog-records.test.ts"
  - claim: "A judge rewrite of an ops record (a release or a mechanical ruling's landing) opens or extends a remudero-ops plan PR through the destination-aware garden landing, and a rewrite of a public record lands in the public repository as before; no landing mixes the two"
    proof: "grep: W1-T14656 criterion 2 in test/plan/the-machine-filing-judge-judges-ops-catalog-records.test.ts"
  - claim: "verifyHumanSweepCommand lists parked ops records with the public ones; on origin/main it lists public records only"
    proof: "grep: W1-T14656 criterion 3 in test/plan/the-machine-filing-judge-judges-ops-catalog-records.test.ts"
  - claim: "invariant:unreadable-ops-judges-public-only — with the ops snapshot not ok, the judge and the sweep act on the public records exactly as on origin/main and name the ops refusal"
    proof: "grep: W1-T14656 criterion 4 in test/plan/the-machine-filing-judge-judges-ops-catalog-records.test.ts"
```

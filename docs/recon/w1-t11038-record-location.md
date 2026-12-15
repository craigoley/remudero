# W1-T11038 record location

**Outcome: private ops catalog.** The record is in `craigoley/remudero-ops` at
`plan/tasks.d/W1-T11038-fix-lane-commit-refused-non-test-paths-need-scope-shard-drifted-the-amendment-base-differ.yaml`.
An authenticated read of ops `main` and a read of the host checkout at commit
`5a7552b0016ca1f0a29226f0ad1ccf99266add93` returned the same shard blob.
An unreadable ops catalog would make the outcome `UNKNOWN`.

## Retrieve the record

This read-only command returned the verified YAML from the host's ops checkout.

```sh
git -C /home/node/Remudero/repos/remudero-ops show \
  '5a7552b0016ca1f0a29226f0ad1ccf99266add93:plan/tasks.d/W1-T11038-fix-lane-commit-refused-non-test-paths-need-scope-shard-drifted-the-amendment-base-differ.yaml'
```

The shard stores `status: blocked`, `retirement: retired`, and `depends_on: []`.
No open task depends on W1-T11038 in the checked catalogs. A search across the
committed task monoliths and shards at public `8ec195ebaf7ec340dcfbcbb23a46f1138aa76db2`
and ops `5a7552b0016ca1f0a29226f0ad1ccf99266add93` found references to the ID,
including the ops shard itself, and zero incoming `depends_on` edges in the
matching YAML records.

## Public plan history

The investigation started with [feedback incident dc1c49f680be95fb](../../plan/feedback/incident-dc1c49f680be95fb.yaml),
which recorded 1,196.13 stranded minutes from November 5, 2026, with no worker
failure, and the [W1-T11097 rationale](../../plan/tasks.d/W1-T11097-a-ladder-remedy-it-cannot-scope-escalates-instead-of-filing.yaml),
which listed W1-T11038 as a then-queued ladder remedy scoped to
`scripts/test-placement/test-folders.tsv`.

The public history search used both the shard path and the task ID.

```sh
git log --all -- '*T11038*'
git log --all -S 'W1-T11038' --format='%H %s'
```

Commit `ab1d30cee04380c5667931c705a1136154bcbebb` filed the public shard. Public
main last held it at `ccea8463fb420089a5915628374c6273d25f6235`. The next commit,
`0e30eddb07c3c6f34657dcddc1e3b213c0b3a744`, removed the public copy as part of
the move and named the ops destination in its `Remudero-Moved-To` trailer. The
destination commit `a14898bfb3d971f4e1ae287b6c4fd0731ac94b56` contains the shard
with a `moved_from` entry. [Public move PR #20652](https://github.com/craigoley/remudero/pull/20652)

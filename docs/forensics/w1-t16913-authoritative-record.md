# W1-T16913 authoritative record and affected run

The affected run is the W1-T15158 fix run investigated by W1-T16913; the proposal's source run is the later investigation.

## Record resolution

Inspected at checkout HEAD `85f147c720d5928da2c3e837d8a59d276cda98c4` on
2026-12-19. The locally stored `origin/main` was the same commit (behind-count 0).
The requested note was absent there, so none of its five acceptance proofs already
passed. A fresh remote main read returned `9d4e355cc98fd40b2c198479c4b732aa46950d3e`;
the local tracking ref is not a claim about that newer tree.

The public plan loader read 5,621 tasks and found no W1-T16913 declaration, with
the nonempty task population providing the positive control. Its authoritative
record was located in the ops catalog, named here by role only. The catalog shard
was read from local catalog commit `d503615e918ec82a11bfe82a04c18f343c6c43a6`
using `git show`, and its bytes matched the local shard.

Resolution used `findTaskInCatalogs()` in
[src/lib/task-lookup.ts](../../src/lib/task-lookup.ts), lines 208–235 at this HEAD.
The canonical `parseTasksFromYaml()` parser read the pinned shard with its
`tasks.d/` source label. Its indexed record and pinned snapshot were passed through
the composed-source lookup (`allowOpsSourceLabelLookup: true`, `opsSnapshot`).
The result was `outcome: "found"`, `catalog: "ops"`, at the catalog commit above.
This was a local pinned-record lookup, not an authenticated live host catalog read.
No record body or private catalog identity is reproduced here.

The normal public-miss path calls `planDestinationRepository(stateDir)` and then
`readOpsCatalogSnapshotAsync()` unless supplied a snapshot. The composed-source
path calls `bindComposedOpsTask()` (lines 238–255), checking the record's source
label and contract revision against the supplied snapshot. This is the same
resolver described in
[the W1-T16152 note](w1-t16152-authoritative-record.md); that note's cited
198–220 range has drifted to the range above.

## Reconcile the two heads

The proposal's source run is **W1-T16913-1797470999298**, at proposal head
`aff4239726c278a66405cdcd376c59dae513b883`.
The supplied ledger's `worktree.add` row at `2026-12-17T01:33:06.210Z` records
that SHA as its base and local/remote main head. Its `report.followups` row at
`2026-12-17T01:34:14.248Z` records the same proposal head. Reading this commit
locally confirms it predates the investigation's LEARNINGS.md entry.

The catalog record instead identifies the subject of that investigation as
`work-fix-dispatch-W1-T15158-1796836692261-e9a0`, PR #21946, historical head
`4fdbb3a882b89303c09bee43a69e7d602e98e677`.
[LEARNINGS.md:57](../../LEARNINGS.md#L57) agrees and identifies CI run
[48352843044](https://github.com/craigoley/remudero/actions/runs/48352843044).
Reading the historical head locally confirms its W1-T15158 commit trailer.
These are different runs and heads: the proposal head identifies the later
research context, not the head whose shard failures are to be compared.

The source investigation's ledger handoff associates it with
[PR #22619](https://github.com/craigoley/remudero/pull/22619) at
`5d7bbbc87c85b1d9a6e74cd91b1735b96630e537`. A read-only GitHub API check
reports that PR merged on `2026-12-17T02:08:49Z`, with final PR head
`3ae2d757db4b2a7596dac2ce0aa50a91276a74c9`. Neither later head replaces the
proposal head. Similarly, PR #21946's API now reports final head
`c16b2f001a73c1028fca7b2cd18285d8fd4b929c`; that is not the historical
`4fdbb3a882b89303c09bee43a69e7d602e98e677` identified for the failed CI run.

## AFFECTED run pinned for subsequent comparison

The **AFFECTED run** is **work-fix-dispatch-W1-T15158-1796836692261-e9a0**,
CI run **48352843044**, PR **#21946**, at historical head
**4fdbb3a882b89303c09bee43a69e7d602e98e677**. The resolved record and the
learning agree on this identity; it is not UNRESOLVED.

The learning supplies these job references within that CI run:

| Shard | Original timed-out job (attempt 1) | Retry job |
| --- | --- | --- |
| 4/7 | [148478038257](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148478038257) | [148546280460](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148546280460) |
| 6/7 | [148478038187](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148478038187) | [148546277856](https://github.com/craigoley/remudero/actions/runs/48352843044/job/148546277856) |

These are references reconciled from the learning, not a fresh retrieval or
comparison of shard logs. Subsequent comparisons must use this historical CI
run/head, not the proposal's base, the investigation's PR, or either PR's final head.

## Evidence limits

The supplied `.rmd-evidence/W1-T17409.ledger.ndjson` contains 426 rows, verified
by parsing every row. The matching summary reports one live source, zero plain
archives, 29 gzip archives and no unread archives. The measured newest row is
`2026-12-18T23:43:27.768Z`, before the requested window end
`2026-12-19T00:40:36.301Z` (start `2026-12-17T00:40:36.301Z`). These rows
establish the proposal's provenance; they do not cover the window's tail or
measure the December 9 CI jobs. No CI was dispatched and no shard comparison
or runner-load conclusion is made here.

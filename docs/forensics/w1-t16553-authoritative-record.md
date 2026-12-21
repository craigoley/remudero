# W1-T16553 authoritative record lookup

Inspected on 2026-12-18. Result: **no W1-T16553 public plan record at the
inspected revisions; authoritative ops catalog unavailable to this worker**.
This is not a finding that the task is absent from the ops catalog. No task body,
private repository identity, or concrete host checkout path is reproduced here.
No run-history, event records, or ledger were read.

## Revisions and public evidence

| Surface | Inspected commit | Finding |
| --- | --- | --- |
| Worker HEAD and locally stored `origin/main` | `6b161b7aa6d529b5b80a93a184ddc46795137ab4` | No task declaration under `plan/` |
| Originating local tracking ref `origin/run-W1-T16553-1797403283167` | `711b5d0551fa09c80659ffc1db26240dfa0ee49f` | Task trailer present; no declaration under `plan/` |
| Later public implementation commit | `849b4ce26b75a2ef4a6ffa3cc0f3bf181582f891` | Task trailer and reference to PR #22462; changes selector source and tests only |

HEAD is zero commits ahead and zero behind the locally stored `origin/main`.
These refs do not establish live remote freshness or PR #22462's API merge state.
The originating and later commits both change `src/lib/affected-suites.ts` and
`test/the-affected-suite-selector-runs-in-shadow.test.ts`. At HEAD, that test
contains three W1-T16553 titles (lines 71, 84 and 98). Implementation references
identify the task but do not recover its original declaration or contract.

At HEAD, local main and the originating head, `git ls-tree` enumerated 6,352
tracked files under `plan/`, including `plan/tasks.yaml` and 5,350 `.yaml` shards
under `plan/tasks.d/`. A text-mode fixed-string search across all tracked `plan/`
bytes returned exit 1 with no W1-T16553 matches at each revision. Positive control:
the same revisions contain `id: W1-T279` at `plan/tasks.yaml:76`.
Searching all `plan/` also covers any `.yml` shards, rather than assuming only one
filename extension. MASTER-PLAN §2 identifies the monolith and shards as the two
declaration surfaces.

The checkout is not shallow. `git log --all -S'W1-T16553' -- plan` returned no
commits in available local history. Positive control: the equivalent search for
W1-T279 found `86cdfd8ae6abf0312122083de9abe4a37b930262`.
This bounds the history finding to locally available refs, not all remote history.
The newest available `plan/` change is
`56ede5f8103725f1b82d25910cd6e4213f6737e7` (2026-12-18T07:20:20Z).

Reproduce the public checks without changing Git state:

```sh
git rev-parse HEAD origin/main origin/run-W1-T16553-1797403283167
git rev-list --left-right --count HEAD...origin/main
git show --format=fuller --stat 711b5d0551fa09c80659ffc1db26240dfa0ee49f
git show --format=fuller --stat 849b4ce26b75a2ef4a6ffa3cc0f3bf181582f891
git ls-tree -r --name-only HEAD -- plan
git grep -a -n -F W1-T16553 HEAD -- plan
git grep -a -n -F W1-T16553 origin/main -- plan
git grep -a -n -F W1-T16553 origin/run-W1-T16553-1797403283167 -- plan
git grep -a -n -F 'id: W1-T279' HEAD -- plan/tasks.yaml
git grep -a -n -F 'id: W1-T279' origin/main -- plan/tasks.yaml
git grep -a -n -F 'id: W1-T279' origin/run-W1-T16553-1797403283167 -- plan/tasks.yaml
git rev-parse --is-shallow-repository
git log --all --format='%H %s' -S'W1-T16553' -- plan
git log --all --format='%H %s' -S'W1-T279' -- plan
```

The report itself did not exist on local `origin/main` before this change, so its
two acceptance grep proofs did not already pass there.

## Authoritative lookup and unresolved checkout

The installed implementation at the HEAD above supplies this route:

- `src/lib/task-lookup.ts`, `findTaskInCatalogs`: checks the supplied public plan
  first, then resolves the configured destination and reads its ops snapshot.
  A successful snapshot supplies the task through `snapshot.plan.byId.get(id)`.
  A refused read can serve a last-good hit, explicitly marked with its refusal
  and age; a last-good miss remains unreadable rather than proving absence.
- `src/lib/plan-destination.ts`, `planDestinationRepository`: reads the host's
  `plan-destination.json` switch using the instance state directory. Its schema
  is `{repository, kinds}`. A named destination remains readable even when
  `kinds` is empty. The checkout location is derived from the instance root and
  configured repository name, rather than a path supplied by the task ID.
- `src/run-task.ts`, `instanceStateDirIfConfigured`: the production producer of
  that state-directory argument is the loaded instance configuration.
- `src/lib/ops-catalog-source.ts`, `readOpsCatalogSnapshotAsync`: reads repository
  metadata, chooses its default branch, pins its commit, traverses `plan/`,
  verifies blobs, strictly parses the plan and rechecks the branch ref. It does
  not require a local catalog checkout. The logical declaration paths are
  `plan/tasks.yaml` or `plan/tasks.d/<record>.yaml` (also `.yml`); parsed source
  labels omit the leading `plan/`.
- The production daemon in `src/cli/commands/daemon.ts` creates
  `createOpsCatalogShadowSource` from the selected repository, refreshes it via
  the filing feed and supplies `currentOpsCatalog` as `opsCatalogForContract`.
  In `src/lib/sweep.ts`, `readContractTask` reads a public miss from
  `readBoundOpsCatalog`, which requires an `ok` snapshot matching the configured
  destination. A public worktree search cannot stand in for that producer.

The worker's access policy denies the host instance configuration and state.
Those files were not opened, and no catalog network request or local catalog
checkout read was attempted. The configured destination and its derived checkout
therefore remain unresolved here. This is an access-scope result, not a measured
authentication failure, a missing directory, an `off` switch, or an executed
snapshot-reader outcome. No authoritative catalog revision, exact record path,
blob SHA or content digest was obtained. No repository name was inferred from
older reports.

## Safe retrieval route

An authorized operator can use the owning instance's existing configuration to
resolve the destination through `planDestinationRepository`, then call
`findTaskInCatalogs("W1-T16553", {byId: publicPlan.byId, stateDir})` on that host.
These are API examples, not commands executed by this worker. Keep configuration,
raw responses and task bytes on the authorized private surface; do not print the
lookup result wholesale. The reader can maintain its verified local blob cache.

For a fresh `found` result, privately retain the binding commit, branch, exact
logical record path and corresponding blob SHA from the snapshot binding. A
targeted authenticated GET of that path at the pinned commit can retrieve the
original bytes without guessing a slug or requiring the unresolved checkout.
Verify the record ID and blob identity there. Publish only policy-approved
identity evidence, without the task body, private repository identity or host path.

If lookup serves a last-good hit, label its refusal and age; do not describe it as
a fresh authoritative read. If the configured catalog cannot be read, retain the
unreadable result. Only a successfully validated fresh catalog missing the ID can
establish catalog absence at its pinned revision. An `off` destination establishes
only that no secondary catalog was configured for that lookup.

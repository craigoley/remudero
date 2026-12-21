# remudero-ops target profile evidence

Measured on 2026-12-21 against `craigoley/remudero-ops` main commit
`5583d7b6aaf4450d3ce203491a44a3c1f74f963b`. GitHub's recursive tree response
was complete (`truncated: false`, 5,283 entries). The same commit was available
in the host's ops clone for read-only blob inspection and a parsed YAML census.
Core behavior below is pinned to checkout HEAD
`92b0ea50a3dc4ebd18f5654913b6f3858a787f5e`; local `origin/main` was
`2a52af7b20f82c3345be01e721bde6428c8a391c`, one commit ahead. The target
profile manifest on that newer core ref still has no ops row.

## What the ops tree carries

There is no registered suite root for `craigoley/remudero-ops`, and no
`test/`, `tests/` or `__tests__/` directory anywhere in the pinned tree.
There is no `package.json` or `ci.yml` at any path. This is not an absence of
tests: `scripts/` contains four test files:

- `scripts/test-ops-gate.rb`
- `scripts/test-validate-shadow-registry.rb`
- `scripts/a-cross-catalog-superseded-by-refusal-says-what-to-write-instead.test.mts`
- `scripts/a-record-the-plan-review-would-refuse-is-refused-by-the-gate.test.mts`

[ops-gate.yml](https://github.com/craigoley/remudero-ops/blob/5583d7b6aaf4450d3ce203491a44a3c1f74f963b/.github/workflows/ops-gate.yml)
explicitly runs `ruby scripts/test-ops-gate.rb` and `ruby scripts/ops-gate.rb`.
[registry-shadow-config.yml](https://github.com/craigoley/remudero-ops/blob/5583d7b6aaf4450d3ce203491a44a3c1f74f963b/.github/workflows/registry-shadow-config.yml)
runs `ruby scripts/test-validate-shadow-registry.rb` and its validator.
The two `.test.mts` files document manual Node invocations from a core checkout
with `CORE_ROOT` and core's installed dependencies; the workflows do not invoke
them. The ops gate's changed-record step checks out core, installs its dependencies
if needed, and invokes `scripts/core-lint-changed-records.mts`; that is record
linting, not execution of each record's acceptance proof.

## Catalog census

Parsed every YAML record in `plan/tasks.yaml` and `plan/tasks.d/*.{yaml,yml}`
from the pinned commit, without filtering status or retirement. The root file
is `[]`; 3,239 shard files contain 3,239 records. Every record has a `repo`.
Counted acceptance entries whose proof begins with `unit test:` (case-insensitive),
then classified the trimmed body as a whole test-file path, a bare title, or
the unsupported `path::title` combination. Counts describe stored syntax,
not a claim that all proofs resolve or pass.

| Literal `repo` field | Records | `unit test:` entries | Whole file | Bare title | `path::title` |
| --- | ---: | ---: | ---: | ---: | ---: |
| `remudero` | 3,217 | 3,868 | 260 | 3,607 | 1 |
| `remudero-ops` | 21 | 2 | 0 | 2 | 0 |
| `remudero-console` | 1 | 1 | 0 | 1 | 0 |
| Total | 3,239 | 3,871 | 260 | 3,610 | 1 |

This counts criteria, not distinct proof strings or tests. The complete tree and
successful parsing of all 3,240 catalog YAML files control the corpus; the
nonzero core file/title counts control proof detection. Most tasks stored in ops
name core as their build repository. Their storage location alone does not make
them ops-suite tasks.

## What review executes or refuses

In core's [satellite review path](https://github.com/craigoley/remudero/blob/92b0ea50a3dc4ebd18f5654913b6f3858a787f5e/src/cli/commands/review.ts#L4490),
the subject checkout follows the selected PR repository. Catalog lookup supplies
the task's criteria and `repo` (`taskRepo`); `runReviewDep` receives both the PR's
`owner`/`repo` and that task metadata. Its proof evidence sets `target: { owner,
repo }` and `filingTaskRepo: task.repo` (same file, `proofEvidence`, line 2488).

In [judgeReview](https://github.com/craigoley/remudero/blob/92b0ea50a3dc4ebd18f5654913b6f3858a787f5e/src/lib/review.ts#L7463),
a filing diff classified as plan-only with task-record criteria selects the
filed build repository for proof interpretation. Other implementation reviews
use the PR target. Thus a core-bound task filed in ops can select core's
registered `test/` Node runner; an ops implementation target, or a filing naming
`repo: remudero-ops`, cannot inherit that runner.

A normal `unit test:` proof targeting ops refuses with:

> `craigoley/remudero-ops` carries no registered suite for the `unit test:` dialect — the registry names only the repos it has been taught, and an unregistered target is refused rather than silently inheriting another repo's runner

This is the actual `explainUnitTestProofRefusal` result; a direct call to
`parseWhitelistedProof` with the same ops target returned `null`. The same
bare-title input with a core target parsed to a Node test command as a positive
control. No test runner is launched by the refused ops proof.
[suiteRootsFor](https://github.com/craigoley/remudero/blob/92b0ea50a3dc4ebd18f5654913b6f3858a787f5e/src/lib/review.ts#L1371)
reads the named target's row from `contracts/target-profiles.json`. Ops has none;
only an omitted target takes the legacy core default. The installed schema in
`src/lib/target-profiles.ts` permits Node or Vitest runners, with core or npm
consumer preflight profiles; it provides no Ruby runner/profile.

Separately, ops preflight's special case in `resolveProjectPreflight`
(`src/lib/ci-project-preflight.ts:47`) supports record linting without a registry
row. It rejects proof discrimination with `catalog proof discrimination is
unavailable in this preflight profile` and coverage with `target declares no
coverage command`. Also, ops `review-gate.yml` posts success for changes entirely
under `plan/` on the basis that ops-gate is their review; that success is not
evidence that stored unit proofs executed.

RECOMMENDATION: catalog-only with no row; the deciding fact is that ops has no self-contained suite/profile supported by the installed registry contract (its CI suites are Ruby and its Node tests depend on a separate core checkout).

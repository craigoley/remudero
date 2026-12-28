# Consumer quality profiles and isolated fixtures

Inspected checkout: `8b863c72b1325db8d8de52fb3cc723a72f9544cb` (2026-12-28), equal to the locally stored `origin/main` (behind count 0). This records repository contents; it does not establish live consumer declarations or hosted check results.

## Search coverage

The searches below used `rg` on the checkout, including generated declarations. `rg --files packages` enumerated six files across the two packages, providing a corpus control for the package search. Status describes the named query, not every possible meaning of “profile.”

| Directory searched | Query or inspection | Result |
| --- | --- | --- |
| `contracts/` | Read `target-profiles.json`; checked manifest, schema and rows. | hit: reviewed quality-profile source. |
| `src/` (including `src/lib/` and `src/cli/commands/`) | `rg -l 'targetProfileFor\|targetProfiles\|registeredTestRoots\|targetDeclaredEmpty' src`; inspected the reader, preflight and CLI call site; read `src/lib/tmp.ts`. | hit: profile reader, consumers and temp-directory discipline. |
| `test/ci/parity/` | `rg -l 'target-profiles\|resolveProjectPreflight\|runProjectPreflight\|isolatedCheckout' test/ci/parity test/helpers`; read the two profile pinning suites and project-preflight fixture. | hit: profile parity and isolated consumer fixtures. |
| `test/helpers/` | Same query; read `isolated-checkout.ts`, `owned-fixture-dir.ts`, `git-repo.ts` and `repo-root.ts`. | hit: reusable fixture helpers. |
| `test/` | Read `test/consumer-breaking-change.test.ts` referenced by the smoke package. | hit: isolated compiler fixture for a real package consumer. |
| `packages/` | `rg -n -i 'quality\|profile\|fixture\|tmp' packages`; enumerated all six files and read both package manifests. | hit in exactly two files: `api-client/src/client.ts` and `api-client/src/schema.d.ts`; none-found for consumer quality-profile or fixture implementations. |
| `packages/api-client/` (including `src/`) | Same case-insensitive content query. | hit: two incidental files classified below; no package-local quality profile or fixture helper. |
| `packages/daemon-client-smoke/` (including `src/`) | `rg -n -i 'quality\|profile\|fixture\|tmp' packages/daemon-client-smoke`; separately read `src/index.ts`. | searched-no-hit for that query (exit 1); manual inspection found the incidental typecheck consumer below. |

The package query's `quality` alternative also matches the substring in **equality**. The no-hit result for the smoke directory was checked alongside positive matches from the API client in the same six-file corpus; it does not imply that the smoke package is untested.

## Reviewed data and command production

| Path | Exported symbol or data identifier | Class | Observed role |
| --- | --- | --- | --- |
| `contracts/target-profiles.json` | `manifest: target-profiles`, `schemaVersion: target-profiles-v1`, `targets`, `declaredEmpty` | profile-source | Reviewed harness-owned rows: one core row and eight consumer rows; `craigoley/remudero-sandbox` is declared empty. Consumer rows supply exact scripts, run lists, tools, suite roots, and optional script arguments, CI spellings/workflows, coverage replacement and parity additions. |
| `src/lib/target-profiles.ts` | `parseTargetProfiles`, `targetProfiles`, `targetProfileFor`, `targetDeclaredEmpty`, `registeredTestRoots`; types `TargetProfile`, `SuiteRoot` | profile-source | Sole contract reader. Strict Zod validation rejects duplicate owner/repo rows and references to undeclared scripts. The file URL is relative to this harness module, never to the target checkout; loading is lazy and cached. Lookup uses exact owner and repository; registered roots are deduplicated. |
| `src/lib/ci-project-preflight.ts` | `resolveProjectPreflight`, `ciDeclarationGaps`, `runProjectPreflight` | profile-consumer | Resolves checkout identity, selects the reviewed row, validates target declarations and tools, then builds and executes quality commands in the target cwd. Missing or changed declarations resolve unavailable. Failed commands or admission remain failed. |
| `src/run-task.ts` | `preflightCommand` (resolver call at line 19583) | profile-consumer | Passes the resolved project root and CLI coverage/parity/proofs flags to `resolveProjectPreflight`; sends a core result to `runPreflight`, other results to `runProjectPreflight`. |

Production data path: `contracts/target-profiles.json` → module-relative `profilesFile()` → `targetProfileFor(owner, repo).preflight` → `resolveProjectPreflight(root, options)` → `ProjectPreflight.commands` → `runProjectPreflight(project, deps)`. Identity comes from `resolveOwnerRepoAt(root)`, rather than a package name or a profile supplied by the target. The target's `package.json`, `.github/workflows/ci.yml` plus named extra workflows, `tsconfig.json` and executable tool paths provide the declarations checked against the reviewed row.

The resolver emits `node <target>/scripts/<check>.mjs`, followed by `npm run <script>` with reviewed extra arguments. Coverage or parity substitutes a configured coverage script; parity appends its scripts/tools and optional audit. The executor applies shared commit policy using harness tools, admits memory and a test slot, and runs the commands through bounded subprocesses. The ops catalog is a separate resolver branch using readable `scripts/core-lint-changed-records.mts` and changed-record selection. A declared-empty target produces no quality commands and reads no target package/CI/tool files.

The source symbol sweep also located these consumers of suite/profile metadata. They are navigation leads, not additional readers of the JSON file:

| Path | Exported symbol using the metadata | Class |
| --- | --- | --- |
| `src/lib/review.ts` | `registeredSuiteTarget` uses `targetProfiles`; suite selection uses `targetProfileFor`. | profile-consumer |
| `src/lib/check-proof.ts` | `buildBaseProofDir`, `buildBaseProofDirAsync` use `registeredTestRoots` for proof fixture selection. | profile-consumer |
| `src/lib/fix-reproduction-check.ts` | `measureFixReproduction` uses `registeredTestRoots`. | profile-consumer |
| `src/lib/project-init.ts` | `buildProjectInit` derives `hasTestFolders` through `targetProfileFor`. | profile-consumer |
| `src/lib/fleet-standard.ts` | `readRepositoryFacts` derives `hasTestFolders` through `targetProfileFor`. | profile-consumer |
| `src/lib/campaigns.ts` | `campaignShadowPass` defaults its profile predicate to `targetProfileFor`. | profile-consumer |
| `src/lib/sweep.ts` | `reviewReuseReachReader` obtains target suite roots through `targetProfileFor`. | profile-consumer |
| `src/cli/commands/fix.ts` | `runFixRung` looks up the review target with `targetProfileFor`. | profile-consumer |
| `src/cli/commands/review.ts` | `reviewCommand` calls local `prepareReviewWorktreeDependencies`, whose `targetProfileFor` lookup checks for the core preflight kind. | profile-consumer |

## Parity tests and fixture patterns

| Path | Exported symbol or exact test title | Class | Pattern or assertion to reuse |
| --- | --- | --- | --- |
| `test/ci/parity/a-targets-quality-profile-is-reviewed-data.test.ts` | `W1-T15818: console and wreckterra resolve the same commands as before the move`; `W1-T15818: SUITE_REGISTRY entries are read from the profile file` | profile-consumer | Pins default, coverage and parity command lists, required tools and file-backed suite selection. Local `harnessWith` copies harness source to scratch, links dependencies/packages/scripts, writes a substitute contract and starts a fresh child, isolating the lazy module cache. Local `checkout` uses `gitRepo`, a synthetic origin, scripts, CI YAML and executable tool stubs; cleanup is registered with the test. |
| `test/ci/parity/every-registered-product-has-a-quality-profile.test.ts` | `W1-T18748: every registered product instance has a quality profile`; `W1-T18748: each new profile resolves the commands its product's CI runs` | profile-consumer | Compares `.remudero/daemon-instances.yaml` with registered profiles and explicit exceptions. Local `checkout` builds product-specific scripts, alternate workflows and executable tools; cases pin emitted command arguments and refusal when a named CI line disappears. |
| `test/ci/parity/project-preflight.test.ts` | `W1-T10674: consumer preflight runs the target checkout declared quality commands` | fixture-pattern | Local `fixture` uses `gitRepo`, synthetic origin, package/CI files, executable Node tool stubs and a private test-slot directory. Besides injected recording spawns, the test runs real bounded subprocesses and checks recorded cwd/argv and failing-check output. |
| `test/ci/parity/the-ops-catalog-resolves-its-own-quality-profile.test.ts` | `W1-T16310 criterion 2: lint receives only added and edited records in the requested range` | fixture-pattern | Local `catalog` creates a scoped `gitRepo`, record files and a committed base/range to exercise the special catalog profile. |
| `test/ci/parity/product-case-run-receipts.test.ts` | `W1-T10865: served reconciliation binds real local and hosted receipts` | fixture-pattern | Local `fixture` combines `ownedFixtureDir`, scoped `gitRepo`, controlled tools and fixture test slots for measured qualification receipts. |
| `test/helpers/isolated-checkout.ts` | `isolatedCheckout`, `IsolatedCheckout` | fixture-pattern | Shared clone with no checkout initially, then detached `HEAD` and an `origin/main` ref at that head. Preserves source history/fixture paths; returns `root` and explicit `cleanup()`, and removes its parent on construction failure. |
| `test/helpers/owned-fixture-dir.ts` | `ownedFixtureDir`, `removeWhileWritten`, `FixtureScope` | fixture-pattern | Allocates through `makeTempDir`; scope teardown awaits registered writer closures, verifies directory device/inode/uid and rejects symlink/replacement identity, then retries asynchronous removal. Failed disposal retains the fixture; `retain(reason)` explicitly preserves evidence. |
| `test/helpers/git-repo.ts` | `gitRepo`, `originWithClone`, `GIT_REPO_FIXTURE_IDENTITY`; `GitRepo`, `GitRepoOpts` | fixture-pattern | Supplies fixture-owned author/committer identity and disables automatic maintenance. Supports normal/bare/clone repositories, remotes and worktrees. A supplied `scope` delegates lifetime to `ownedFixtureDir`; otherwise callers can explicitly clean up, with test tmp hygiene as backstop. |
| `test/helpers/repo-root.ts` | `REPO_ROOT`, `repoRoot` | fixture-pattern | Shared repository-root resolution and package-name assertion, independent of the test caller's location. |
| `src/lib/tmp.ts` | `RMD_TMP_PREFIX`, `makeTempDir`, `withTempDir`, `sweepStaleTempDirs`, `sweepStaleTempDirsAsync` | fixture-pattern | Production temp discipline reused by tests: `rmd-` names; caller-owned cleanup for `makeTempDir`, awaited cleanup through `withTempDir` (failed removal warns and leaves the path for sweeping); stale-directory sweeping recognizes current/legacy prefixes and defaults to a 24-hour ceiling. A test process without an explicit sweep root refuses to scan the machine's real temp root. |
| `test/consumer-breaking-change.test.ts` | `consumer-breaking-change: the REAL committed schema.d.ts -> packages/daemon-client-smoke compiles GREEN` | fixture-pattern | Local `buildFixture` copies the real smoke consumer and a controlled API-client schema/package into scratch; `typecheckFixture` invokes the real TypeScript compiler. Other cases mutate a field or enum member, assert compilation failure and verify the unmodified schema compiles again; `finally` removes the scratch. |

## Package matches and boundaries

| Path | Exported symbol or declaration | Class | Classification of the search result |
| --- | --- | --- | --- |
| `packages/api-client/src/client.ts` | `requestUrl` (with `resolveBaseUrl` and `createDaemonClient` in the same runtime client) | incidental | The sole broad-query hit is line 177's comment about an **equality** check of URL origins. It implements HTTP client origin containment, not a consumer quality profile or fixture helper. |
| `packages/api-client/src/schema.d.ts` | Exported `components` interface, including `schemas.AutomationTriggerDefinition`, `DelegationProfileInput`, `BenchmarkQualityProjection`; also exported `paths` | incidental | Generated API declarations mention environment/policy profiles, delegation profiles and benchmark quality. These are API domain types, not `target-profiles-v1` rows, a quality-command reader or a fixture implementation. |
| `packages/daemon-client-smoke/src/index.ts` | `describeDaemonError` | incidental | No broad-query match. A real typed consumer of `components.schemas.Error`, with field access and an exhaustive error-code switch; exercised by the isolated compiler fixture above and included in the repository typecheck. |

Neither package manifest has package-local test scripts. The six-file package inventory contains no consumer quality-profile registry, preflight executor or isolated-fixture helper: **none-found** for those roles under `packages/`. Reuse the harness contract/reader and the `test/helpers/` patterns above.

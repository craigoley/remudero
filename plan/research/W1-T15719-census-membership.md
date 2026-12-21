# Affected-suite selector census membership and suite results

Inspected PR: #22271 (historical head, not current main).

HEAD be993eee3a9d203127b8e6e12fe85b530d6b526e

Base: ffa19f39a34367e446315aeffaf22b50717d2a8b, the inspected head's sole parent.
This is the reproducible branch comparison base, not a claim about the PR's live base ref.
The local squash commit 75349644ef654c928ce789e964df221d658aa808 associates #22271
with the same task and selector fix; no GitHub API or hosted CI was queried.

Changed paths (`git diff --name-only <base>...<head>`):

```text
src/lib/affected-suites.ts
test/the-affected-suite-selector-runs-in-shadow.test.ts
```

## Provenance and method

Inspection date: 2026-12-21 UTC. Worker checkout HEAD and origin/main were both
55b965e73354e2b443fefc3fe5f47ab2400f3fa0 (behind-count 0).
Before editing, `git show origin/main:plan/research/W1-T15719-census-membership.md`
failed because the path does not exist: neither acceptance grep already passes there.
The supplied inline task contract was the available task record; it cites no source file:line.
CLAUDE.md, AGENTS.md and doctrine/investigation-discipline/run-the-census-suites.md
were read. The historical census implementation exists at src/run-task.ts:16460;
its actual CLI supports `--base` and `--files`, with no head override. The selector's
cross-provider edge exists at src/lib/affected-suites.ts:954-956 at the inspected head.

To avoid changing this checkout or using a later tree, `git archive <head>` was extracted
into an owned disposable child directory. Private Git metadata (detached HEAD, a v2
index built from `git ls-tree -rz <head>`, an object alternates pointer, and an origin/main
ref pointing to the comparison base) made Git's read-only diff/grep/ls-files see that
historical tree. Worker-issued Git commands only read; no checkout, commit, push or gh was used.
The CLI's freshness check itself attempted to fetch origin and printed the remote error
below; the private snapshot has no configured remote. It nevertheless completed with
exit 0 and the expected two-path diff. Dependencies resolve through the worker's existing
ancestor node_modules; no dependencies were installed or linked. This is a source-tree
replay with the installed dependencies, not a reconstruction of December 15's runtime.
Runtime: Node v24.24.0. Initial per-file private TMPDIR attempts reached a 45-second
outer deadline with only a TAP header; these were interrupted and superseded by the
complete sequential replay below with a shared private TMPDIR and longer deadlines. The initial archive extraction failed on Python's unsupported
`filter` argument; an accidental invocation before extraction resolved the worker tree
and is excluded from this measurement. Only the verified historical run below is used.

## Census invocation and verbatim combined output

Working directory: exported historical tree. Invocation equivalent to the `rmd`
TypeScript entry (bypasses the shell wrapper's local node_modules binary lookup):

```sh
node --import tsx src/run-task.ts census-membership --base ffa19f39a34367e446315aeffaf22b50717d2a8b
```

Exit: 0. Combined stdout/stderr, verbatim:

```text
fatal: 'origin' does not appear to be a git repository
fatal: Could not read from remote repository.

Please make sure you have the correct access rights
and the repository exists.
rmd census-membership — 2 changed path(s) against ffa19f39a34367e446315aeffaf22b50717d2a8b
  src/lib/affected-suites.ts
    -> bound-kind-census
    -> ledger-literal-census
    -> catch-erasure-census
    -> negative-reachability-census
    -> authority-census
    -> no-shallowing-census
    -> no-draft-pr-census
    -> enforcement-data-carveout-census
    -> config-reader-seams-census
  test/the-affected-suite-selector-runs-in-shadow.test.ts
    -> negative-reachability-census
    -> source-text-census
    -> fixture-copy-census
    -> fixture-copy-builder-census
  SOURCE-TEXT census suite(s) that read a changed path (114):
    -> test/a-busy-primary-reaches-its-image-recycle.test.ts
    -> test/a-capped-proof-repair-amends-the-plan-not-the-pr-body.test.ts
    -> test/a-census-suite-is-unreachable-from-the-symbols-a-diff-changes.test.ts
    -> test/a-check-proof-child-loads-a-narrow-entry.test.ts
    -> test/a-count-assertion-names-its-members.test.ts
    -> test/a-gate-that-fired-wrongly-is-filed-against-the-gate.test.ts
    -> test/a-generic-term-locates-no-owner.test.ts
    -> test/a-near-crossing-check-loads-the-gate-gardener-as-esm.test.ts
    -> test/a-near-fixture-crossing-blocks-only-once-a-shifted-run-proves-it-red.test.ts
    -> test/a-refresh-decision-reads-history-that-survives-ledger-rotation.test.ts
    -> test/a-stale-gate-cannot-publish-a-verdict.test.ts
    -> test/a-suite-is-not-a-second-concern.test.ts
    -> test/a-suite-that-walks-an-import-closure-joins-its-diffs.test.ts
    -> test/a-test-imports-through-the-subpath-alias.test.ts
    -> test/a-test-only-diff-runs-the-suites-that-walk-the-test-tree.test.ts
    -> test/a-union-read-of-an-unretained-step-is-refused.test.ts
    -> test/a-wall-clock-bound-declares-itself.test.ts
    -> test/acr-build-trigger.test.ts
    -> test/an-absent-browser-reads-as-a-repo-full-of-broken-tests.test.ts
    -> test/an-alert-fix-pr-carries-proofs-the-reviewer-can-execute.test.ts
    -> test/an-unmodelled-census-is-named-with-what-it-walks.test.ts
    -> test/architecture-fitness.test.ts
    -> test/authority-ratchet.test.ts
    -> test/baked-supervisor-inputs.test.ts
    -> test/benchmark-worker-caller-census.test.ts
    -> test/bound-kind-declared.test.ts
    -> test/branch-prune.test.ts
    -> test/browser-test-corpus.test.ts
    -> test/census-discovery-is-blind-to-a-second-idiom.test.ts
    -> test/census-population-is-derived-not-counted.test.ts
    -> test/check-proof-executor-parity.test.ts
    -> test/ci/gates/a-new-ledger-step-nothing-reads-fails-ci.test.ts
    -> test/ci/gates/ci-friction-remedy-f8ac7f1fb15abc0b.test.ts
    -> test/ci/gates/test-rules-declares-the-rule-suites.test.ts
    -> test/ci/gates/the-mutation-importer-map-sees-package-import-aliases.test.ts
    -> test/ci/gates/the-nightly-mutates-a-real-checkout-so-git-sees-tracked-files.test.ts
    -> test/ci/parity/a-pull-request-first-ci-risk-is-scored-advisory-only.test.ts
    -> test/ci/suites/the-affected-suite-graph-resolves-package-import-aliases.test.ts
    -> test/ci/the-author-preflight-is-advisory-and-its-static-step-runs-only-checks-ci-does-not.test.ts
    -> test/ci/the-precheck-skips-the-full-pass-only-when-no-read-file-changed.test.ts
    -> test/config-fixture-path-parity.test.ts
    -> test/console-api/serve/a-serve-only-merge-hands-serve-over-without-the-spacing.test.ts
    -> test/console-api/serve/serve-names-every-worker-thread-and-reads-every-os-thread.test.ts
    -> test/containment-and-isolation-comments-match-the-once-per-boot-ruling.test.ts
    -> test/coverage-session-blanking.test.ts
    -> test/cycle-ratchet.test.ts
    -> test/daemon/a-test-that-runs-the-daemon-loop-reads-no-memory-figure-from-its-host.test.ts
    -> test/daemon/every-loop-bounded-child-forks-through-the-spawn-helper.test.ts
    -> test/dependency-declarations-match-use.test.ts
    -> test/env-var-registry.test.ts
    -> test/error-subclass-census.test.ts
    -> test/every-ci-census-is-asked-before-the-push.test.ts
    -> test/every-host-git-spawn-into-a-worktree-uses-the-hardened-leaf.test.ts
    -> test/every-incident-rule-reads-a-step-something-writes.test.ts
    -> test/every-long-lived-worker-sees-a-refreshed-gh-token.test.ts
    -> test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts
    -> test/every-reader-of-the-ops-catalog-sees-the-ops-main.test.ts
    -> test/every-source-reading-suite-declares-what-it-reads.test.ts
    -> test/every-test-basename-is-unique.test.ts
    -> test/expiring-fixture-census.test.ts
    -> test/gardeners/a-machine-shard-the-plan-only-promotion-would-refuse-is-caught-where-it-is-rendered.test.ts
    -> test/gardeners/every-machine-shard-generator-passes-the-changed-task-plan-lint.test.ts
    -> test/gardeners/the-memory-tuner-fixture-shares-a-clock-with-its-shell.test.ts
    -> test/gardeners/the-merge-time-verdict-counts-learnings-reach-and-house-layout.test.ts
    -> test/gardeners/two-pull-requests-that-cross-a-ceiling-together-are-held-at-merge-time.test.ts
    -> test/github/every-arm-lane-reads-the-task-hold-before-it-arms.test.ts
    -> test/github/the-mac-read-broker-says-when-its-installed-copy-is-old.test.ts
    -> test/host-capability-fixtures.test.ts
    -> test/ledger-literal-census.test.ts
    -> test/ledger-rotation.test.ts
    -> test/ledger/no-long-lived-code-reads-the-whole-ledger-union.test.ts
    -> test/negative-reachability-ratchet.test.ts
    -> test/no-daemon-loop-path-arms-a-wall-clock-child-timeout.test.ts
    -> test/no-daemon-loop-path-builds-the-unbatched-gateway.test.ts
    -> test/no-daemon-loop-path-calls-the-synchronous-worktree-git-leaf.test.ts
    -> test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts
    -> test/no-draft-pull-request-ever-sits-on-the-board.test.ts
    -> test/no-serve-route-path-reaches-a-synchronous-spawn.test.ts
    -> test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts
    -> test/no-test-lists-only-the-top-level-of-test.test.ts
    -> test/node-24-runtime-compatibility.test.ts
    -> test/nothing-tells-you-which-census-suites-your-change-joins.test.ts
    -> test/one-effect-surface-has-one-recorded-list.test.ts
    -> test/operator-gated-default-reachability.test.ts
    -> test/orphan-sweep-names-the-third-party.test.ts
    -> test/plan/an-overlay-home-pointer-parses-and-nothing-reads-it.test.ts
    -> test/read-mapped-path-alternatives-are-anchored.test.ts
    -> test/repo-layout.test.ts
    -> test/routing/a-skill-draft-eval-waits-only-on-unpriced-model-calls.test.ts
    -> test/rules/a-generic-or-async-fixture-builder-is-counted-by-the-fixture-copy-census.test.ts
    -> test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts
    -> test/rules/every-plan-reader-names-the-catalog-it-reads.test.ts
    -> test/rules/private-improvement-worker-registration.test.ts
    -> test/rules/scout-config-gardener-failed.test.ts
    -> test/rules/the-over-bound-flag-claims-no-deferral-no-reader-performs.test.ts
    -> test/run-review-evidence-target.test.ts
    -> test/sandbox-subject-generator.test.ts
    -> test/screenshot-artefact-retired.test.ts
    -> test/serve-launch-uniformity.test.ts
    -> test/source-size-baseline-is-enforced.test.ts
    -> test/source-text-assertion-census.test.ts
    -> test/spend-is-counted-once-at-its-producer.test.ts
    -> test/suite-selection-sees-tests-in-subfolders.test.ts
    -> test/the-affected-suite-reach-ratchet.test.ts
    -> test/the-gate-admission-population-is-checked-from-one-scan.test.ts
    -> test/the-knowledge-gardener-pins-its-own-retirement-golden.test.ts
    -> test/the-literal-masker-parses-a-nested-template-substitution.test.ts
    -> test/the-mutant-loader-resolves-every-relative-import.test.ts
    -> test/the-regime-helper-has-one-derivation.test.ts
    -> test/the-suite-is-green-on-a-developer-host.test.ts
    -> test/the-tree-walk-recognizer-admits-by-what-a-suite-executes.test.ts
    -> test/three-lanes-start-within-one-window.test.ts
    -> test/worker/the-daemon-main-starts-from-its-bundle.test.ts
    -> test/worktree-creation-census.test.ts
  also reads a changed path as text (15): test/a-prose-reply-reaches-the-fleet-as-an-input.test.ts test/a-reply-is-understood-before-it-is-acted-on.test.ts test/a-shard-that-produced-no-summary-is-not-a-failure-set.test.ts test/an-import-sweep-sees-every-import-form.test.ts test/an-understood-request-reaches-execution-through-the-existing-tiering.test.ts test/base-blob-read-failure.test.ts test/cli-plumbing-extraction.test.ts test/clock-sweep-effect-completeness.test.ts test/every-machine-shard-filer-lands-only-what-lint-plan-admits.test.ts test/feedback-thread-survives-a-reply.test.ts test/fixture-copy-census.test.ts test/no-test-worktree-outlives-its-fixture.test.ts test/resolver-divergence-detector.test.ts test/review-command-task-id.test.ts test/worker/spawn/a-provider-spends-its-reserve-in-the-final-rung-before-its-reset.test.ts
  CANDIDATE census suite(s), unmodelled but population-walking:
    ? test/a-caller-chosen-git-tree-is-classified-at-the-call.test.ts walks src/
    ? test/a-census-suite-is-unreachable-from-the-symbols-a-diff-changes.test.ts walks test/*.test.ts
    ? test/a-count-assertion-names-its-members.test.ts walks plan/tasks.d/, scripts/, src/, test/
    ? test/a-gate-shaped-instrument-that-nothing-invokes.test.ts walks scripts/
    ? test/a-near-crossing-check-loads-the-gate-gardener-as-esm.test.ts walks scripts/
    ? test/a-plan-only-diff-runs-the-suites-that-read-its-paths.test.ts walks test/
    ? test/a-refresh-decision-reads-history-that-survives-ledger-rotation.test.ts walks src/
    ? test/a-shard-that-produced-no-summary-is-not-a-failure-set.test.ts walks test/
    ? test/a-spent-check-requeue-survives-ledger-rotation.test.ts walks src/
    ? test/a-suite-is-not-a-second-concern.test.ts walks src/*.ts, src/lib/*.ts
    ? test/acceptance-block-diagnostics.test.ts walks plan/tasks.d/, scripts/, src/, test/
    ? test/an-absent-browser-reads-as-a-repo-full-of-broken-tests.test.ts walks test/*.test.ts
    ? test/an-active-learning-is-reachable-by-some-file.test.ts walks plan/tasks.d/, scripts/, src/, test/
    ? test/benchmark-worker-caller-census.test.ts walks src/
    ? test/browser-test-corpus.test.ts walks test/
    ? test/census-discovery-is-blind-to-a-second-idiom.test.ts walks test/*.test.ts
    ? test/ci/every-reader-of-the-required-checks-reads-the-pull-requests-own-repository.test.ts walks src/**/*.ts
    ? test/ci/gates/the-mutation-importer-map-sees-package-import-aliases.test.ts walks src/
    ? test/ci/suites/the-affected-suite-graph-resolves-package-import-aliases.test.ts walks scripts/, src/, test/
    ? test/ci/the-precheck-skips-the-full-pass-only-when-no-read-file-changed.test.ts walks plan/tasks.d/, scripts/, src/, test/
    ? test/cli-plumbing-extraction.test.ts walks src/
    ? test/config-fixture-path-parity.test.ts walks test/
    ? test/console-api/serve/the-serve-watchdog-probes-the-port-the-tunnel-uses.test.ts walks src/
    ? test/daemon/every-loop-bounded-child-forks-through-the-spawn-helper.test.ts walks src/
    ? test/dependency-declarations-match-use.test.ts walks src/**/*.ts, src/*.ts
    ? test/deps-interface-census.test.ts walks src/
    ? test/dispatch/lane-less-background-runs-yield-to-a-container-recycle-pause.test.ts walks src/
    ? test/each-suite-records-the-non-code-files-it-reads.test.ts walks plan/tasks.d/, src/
    ? test/env-var-registry.test.ts walks src/**/*.ts, src/*.ts
    ? test/every-incident-rule-reads-a-step-something-writes.test.ts walks src/
    ? test/every-long-lived-worker-sees-a-refreshed-gh-token.test.ts walks src/
    ? test/every-machine-shard-filer-lands-only-what-lint-plan-admits.test.ts walks src/
    ? test/every-message-names-one-declared-sender.test.ts walks src/
    ? test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts walks src/
    ? test/every-shard-on-main-is-lintable.test.ts walks plan/tasks.d/*.yaml, plan/tasks.d/*.yml
    ? test/every-test-basename-is-unique.test.ts walks test/
    ? test/every-worker-call-carries-its-assignment.test.ts walks src/
    ? test/expiring-fixture-census.test.ts walks test/*.test.ts
    ? test/fix-lane/a-suite-whose-tree-walk-lives-in-the-script-it-imports-is-attributed-by-that-walk.test.ts walks test/**/*.test.ts
    ? test/gardeners/a-comment-compression-pin-never-freezes-its-module.test.ts walks test/
    ? test/gardeners/a-gardener-that-edits-a-task-file-lands-through-the-sealed-landing.test.ts walks plan/tasks.d/w1-t5431-selector-shadow-miss.yaml
    ? test/gardeners/every-machine-shard-generator-passes-the-changed-task-plan-lint.test.ts walks src/
    ? test/host-parity-azure-pole.test.ts walks test/*.test.ts
    ? test/infra/a-suite-that-runs-a-linux-host-script-on-a-mac-gets-the-linux-command-contract.test.ts walks test/
    ? test/infra/an-untracked-compression-pin-compares-against-head.test.ts walks test/compress-src-lib-module-ts.test.ts
    ? test/ledger-read-intent.test.ts walks src/lib/status.ts
    ? test/ledger/no-long-lived-code-reads-the-whole-ledger-union.test.ts walks src/
    ? test/ledger/the-security-producer-lock-never-makes-history-unreadable.test.ts walks src/
    ? test/licence-boundary.test.ts walks plan/tasks.d/, scripts/, src/, test/
    ? test/live-write-guard.test.ts walks src/
    ? test/measurement-cadence-production-wiring.test.ts walks plan/tasks.d/
    ? test/mounts-row-readers.test.ts walks src/
    ? test/no-plan-shard-carries-a-duplicate-key.test.ts walks plan/tasks.d/
    ? test/no-raw-nul.test.ts walks plan/tasks.d/, scripts/, src/, test/
    ? test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts walks test/*.ts
    ? test/no-test-worktree-outlives-its-fixture.test.ts walks test/
    ? test/node-24-runtime-compatibility.test.ts walks scripts/, src/, test/
    ? test/operator-gated-default-reachability.test.ts walks test/
    ? test/plan/an-ops-catalog-read-collects-before-a-heap-refusal.test.ts walks plan/tasks.d/
    ? test/plan/merge-credit-and-status-reconcile-cover-both-catalogs.test.ts walks plan/tasks.d/
    ? test/plan/the-plan-loader-refuses-a-verify-that-is-not-auto-or-human.test.ts walks plan/tasks.d/
    ? test/plan/the-real-public-plan-composes-with-an-empty-and-a-one-task-ops-catalog.test.ts walks plan/tasks.d/
    ? test/routing/a-skill-draft-eval-waits-only-on-unpriced-model-calls.test.ts walks src/
    ? test/rule-citation-gate-engine-portable.test.ts walks scripts/, src/, test/
    ? test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts walks plan/tasks.d/, scripts/, src/, test/
    ? test/rules/every-plan-reader-names-the-catalog-it-reads.test.ts walks src/**/*.ts
    ? test/rules/the-over-bound-flag-claims-no-deferral-no-reader-performs.test.ts walks src/
    ? test/scripts-shared-lib.test.ts walks scripts/
    ? test/serve-launch-uniformity.test.ts walks test/*.test.ts
    ? test/spawn-guard.test.ts walks src/
    ? test/spend-is-counted-once-at-its-producer.test.ts walks src/
    ? test/the-affected-suite-reach-ratchet.test.ts walks scripts/, src/, test/
    ? test/the-batch-approve-lane-files-what-the-single-lane-refuses.test.ts walks src/lib/ledger.ts, src/lib/relint.ts
    ? test/the-content-landings-read-identity-and-acknowledge-off-the-loop.test.ts walks plan/tasks.d/
    ? test/the-daemons-ledger-memos-hold-only-what-their-readers-use.test.ts walks src/
    ? test/the-fast-lane-cannot-see-a-suite-that-joins-its-docs-path.test.ts walks test/
    ? test/the-gate-admission-population-is-checked-from-one-scan.test.ts walks test/
    ? test/the-verb-census-proves-it-can-see-its-own-corpus.test.ts walks src/
    ? test/worker/spawn/a-provider-spends-its-reserve-in-the-final-rung-before-its-reset.test.ts walks src/
  UNMODELLED census suite(s), which this cannot place and will not guess:
    ? test/config-reader-seams.test.ts
    ? test/enforcement-data-carveout.test.ts
    ? test/source-text-assertion-census.test.ts
```

## Named suite runs

Every distinct test file named above is attempted, including unmodelled candidates and
advisory text readers. Mapped job names resolve through this head's
`CENSUS_MEMBERSHIP_SUITES`; the mapping used is:

- `bound-kind-census` → `test/bound-kind-declared.test.ts`
- `ledger-literal-census` → `test/ledger-literal-census.test.ts`
- `catch-erasure-census` → `test/catch-erasure-ratchet.test.ts`
- `negative-reachability-census` → `test/negative-reachability-ratchet.test.ts`
- `authority-census` → `test/authority-ratchet.test.ts`
- `no-shallowing-census` → `test/no-shallowing-of-the-canonical-checkout.test.ts`
- `no-draft-pr-census` → `test/no-draft-pull-request-ever-sits-on-the-board.test.ts`
- `enforcement-data-carveout-census` → `test/enforcement-data-carveout.test.ts`
- `source-text-census` → `test/source-text-assertion-census.test.ts`
- `fixture-copy-census` → `test/fixture-copy-census.test.ts`
- `fixture-copy-builder-census` → `test/rules/a-generic-or-async-fixture-builder-is-counted-by-the-fixture-copy-census.test.ts`
- `config-reader-seams-census` → `test/config-reader-seams.test.ts`

Total distinct files: 175. File existence is checked before each run.
Runs are sequential, on the exported historical tree, without a name filter. Each uses
one shared private TMPDIR, the historical tmp-hygiene setup, a 120-second Node test deadline,
and a 150-second outer safety deadline. These limits are invocation constraints, not claims
that a timed-out suite would fail without them. Each summary below includes every line
from its final `# tests` through the end of the TAP output. Failure excerpts are diagnostic;
complete TAP is not reproduced for successful assertions.

### SUITE RUN: test/a-busy-primary-reaches-its-image-recycle.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-busy-primary-reaches-its-image-recycle.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 3
# suites 0
# pass 3
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 42691.009595
```

### SUITE RUN: test/a-caller-chosen-git-tree-is-classified-at-the-call.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-caller-chosen-git-tree-is-classified-at-the-call.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 11
# suites 3
# pass 11
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 54389.472788
```

### SUITE RUN: test/a-capped-proof-repair-amends-the-plan-not-the-pr-body.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-capped-proof-repair-amends-the-plan-not-the-pr-body.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 22
# suites 0
# pass 22
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 31420.851572
```

### SUITE RUN: test/a-census-suite-is-unreachable-from-the-symbols-a-diff-changes.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-census-suite-is-unreachable-from-the-symbols-a-diff-changes.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 15
# suites 0
# pass 15
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 122977.284198
```

### SUITE RUN: test/a-check-proof-child-loads-a-narrow-entry.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-check-proof-child-loads-a-narrow-entry.test.ts
```

File verified present. Exit: 1.

Complete test summary:

```text
# tests 8
# suites 0
# pass 3
# fail 5
# cancelled 0
# skipped 0
# todo 0
# duration_ms 23892.472233
```

Failure diagnostics:

```text
not ok 2 - W1-T7728: the narrow entry and rmd check-proof agree on verdict and exit code
  failureType: 'testCodeFailure'
  error: |-
  code: 'ERR_ASSERTION'
not ok 3 - W1-T9956: the check-proof CLI arm agrees under an over-long TMPDIR
  failureType: 'testCodeFailure'
  error: |-
  code: 'ERR_ASSERTION'
not ok 4 - the narrow CLI awaits a real missing-export observation before claiming discrimination
  failureType: 'testCodeFailure'
  error: |-
    not ok 1 - test/probe.test.ts
      failureType: 'testCodeFailure'
      error: 'test failed'
      code: 'ERR_TEST_FAILURE'
  code: 'ERR_ASSERTION'
not ok 5 - the narrow CLI retains unknown for an unrelated base load failure
  failureType: 'testCodeFailure'
  error: |-
    not ok 1 - test/probe.test.ts
      failureType: 'testCodeFailure'
      error: 'test failed'
      code: 'ERR_TEST_FAILURE'
  code: 'ERR_ASSERTION'
not ok 8 - the CLI reports an unavailable export observer while retaining unknown
  failureType: 'testCodeFailure'
  error: |-
  code: 'ERR_ASSERTION'
```

### SUITE RUN: test/a-count-assertion-names-its-members.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-count-assertion-names-its-members.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 8
# suites 0
# pass 8
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 7210.884584
```

### SUITE RUN: test/a-gate-shaped-instrument-that-nothing-invokes.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-gate-shaped-instrument-that-nothing-invokes.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 33
# suites 0
# pass 33
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 2076.954359
```

### SUITE RUN: test/a-gate-that-fired-wrongly-is-filed-against-the-gate.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-gate-that-fired-wrongly-is-filed-against-the-gate.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 30
# suites 0
# pass 30
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 3189.776789
```

### SUITE RUN: test/a-generic-term-locates-no-owner.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-generic-term-locates-no-owner.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 6
# suites 0
# pass 6
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 3295.256027
```

### SUITE RUN: test/a-near-crossing-check-loads-the-gate-gardener-as-esm.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-near-crossing-check-loads-the-gate-gardener-as-esm.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 2
# suites 0
# pass 2
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 32679.996034
```

### SUITE RUN: test/a-near-fixture-crossing-blocks-only-once-a-shifted-run-proves-it-red.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-near-fixture-crossing-blocks-only-once-a-shifted-run-proves-it-red.test.ts
```

File verified present. Exit: 1.

Complete test summary:

```text
# tests 13
# suites 0
# pass 9
# fail 4
# cancelled 0
# skipped 0
# todo 0
# duration_ms 6571.011191
```

Failure diagnostics:

```text
not ok 2 - W1-T7812: a near crossing that stays green proposes the exemption marker with its pass counts
  failureType: 'testCodeFailure'
  error: |-
  code: 'ERR_ASSERTION'
not ok 3 - W1-T7812: a re-run with no verdict blocks as run_error
  failureType: 'testCodeFailure'
  error: |-
  code: 'ERR_ASSERTION'
not ok 8 - W1-T7812: each shifted re-run runs under its own private TMPDIR
  failureType: 'testCodeFailure'
  error: |-
  code: 'ERR_TEST_FAILURE'
not ok 9 - W1-T7812: the shared default runner measures a real clock-sensitive suite
  failureType: 'testCodeFailure'
  error: |-
  code: 'ERR_TEST_FAILURE'
```

### SUITE RUN: test/a-plan-only-diff-runs-the-suites-that-read-its-paths.test.ts

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-plan-only-diff-runs-the-suites-that-read-its-paths.test.ts
```

File verified present. Exit: 0.

Complete test summary:

```text
# tests 6
# suites 0
# pass 6
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 44816.602025
```

## Additional diagnostics for nonzero runs

Completed run 5, error details:

```text
  error: |-

    rmd: node 24.24.0 differs from the pinned 24.23.0 in .nvmrc; see rmd doctor
    /home/node/Remudero/worktrees/run-W1-T17148-1797862080531/.census-W1-T17148/bin/rmd: line 123: /home/node/Remudero/worktrees/run-W1-T17148-1797862080531/.census-W1-T17148/node_modules/.bin/tsx: No such file or directory


    127 !== 0

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 0
  actual: 127
  operator: 'strictEqual'
  error: |-

    rmd: node 24.24.0 differs from the pinned 24.23.0 in .nvmrc; see rmd doctor
    /home/node/Remudero/worktrees/run-W1-T17148-1797862080531/.census-W1-T17148/bin/rmd: line 123: /home/node/Remudero/worktrees/run-W1-T17148-1797862080531/.census-W1-T17148/node_modules/.bin/tsx: No such file or directory


    127 !== 0

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 0
  actual: 127
  operator: 'strictEqual'
  error: |-
    proof:      unit test: test/probe.test.ts
    parse:      OK — kind=test
    argv:       node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts test/probe.test.ts
    exit:       1
    hits:       40
    head output:
    TAP version 13
    # node:internal/modules/package_json_reader:331
    #   throw new ERR_MODULE_NOT_FOUND(packageName, fileURLToPath(base), null);
    #         ^
    # Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'tsx' imported from /tmp/W1-T17148-runtime/rmd-native-runtime-7YJvLK/
    #     at Object.getPackageJSONURL (node:internal/modules/package_json_reader:331:9)
    #     at packageResolve (node:internal/modules/esm/resolve:784:25)
    #     at moduleResolve (node:internal/modules/esm/resolve:873:18)
    #     at defaultResolve (node:internal/modules/esm/resolve:1006:11)
      error: 'test failed'
      code: 'ERR_TEST_FAILURE'
      ...
    1..1
    # tests 1
    # suites 0
    # pass 0
    # fail 1
    # cancelled 0
    # skipped 0
    # todo 0
    # duration_ms 311.219973
    {"version":1,"summary":{"tests":1,"failed":1,"passed":0,"cancelled":0,"skipped":0,"todo":0,"topLevel":1,"suites":0},"testFiles":["/tmp/W1-T17148-runtime/rmd-native-runtime-7YJvLK/test/probe.test.ts"],"fileSummaries":[]}
    verdict:    exec_error — pure-path proof's file (test/probe.test.ts) never reached a real subtest — only its own TAP wrapper reported `not ok`, meaning the file failed to load/run as a whole (a broken runtime: an unresolvable --import loader, an uncaught module-load error, …), not that the test it names actually failed


  error: |-
    proof:      unit test: test/probe.test.ts
    parse:      OK — kind=test
    argv:       node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts test/probe.test.ts
    exit:       1
    hits:       40
    head output:
    TAP version 13
    # node:internal/modules/package_json_reader:331
    #   throw new ERR_MODULE_NOT_FOUND(packageName, fileURLToPath(base), null);
    #         ^
    # Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'tsx' imported from /tmp/W1-T17148-runtime/rmd-native-runtime-3JeB1F/
    #     at Object.getPackageJSONURL (node:internal/modules/package_json_reader:331:9)
    #     at packageResolve (node:internal/modules/esm/resolve:784:25)
    #     at moduleResolve (node:internal/modules/esm/resolve:873:18)
    #     at defaultResolve (node:internal/modules/esm/resolve:1006:11)
      error: 'test failed'
      code: 'ERR_TEST_FAILURE'
      ...
    1..1
    # tests 1
    # suites 0
    # pass 0
    # fail 1
    # cancelled 0
    # skipped 0
    # todo 0
    # duration_ms 93.728392
    {"version":1,"summary":{"tests":1,"failed":1,"passed":0,"cancelled":0,"skipped":0,"todo":0,"topLevel":1,"suites":0},"testFiles":["/tmp/W1-T17148-runtime/rmd-native-runtime-3JeB1F/test/probe.test.ts"],"fileSummaries":[]}
    verdict:    exec_error — pure-path proof's file (test/probe.test.ts) never reached a real subtest — only its own TAP wrapper reported `not ok`, meaning the file failed to load/run as a whole (a broken runtime: an unresolvable --import loader, an uncaught module-load error, …), not that the test it names actually failed


  error: |-
    Expected values to be strictly equal:

    4 !== 0

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 0
  actual: 4
  operator: 'strictEqual'
```

Completed run 11, error details:

```text
  error: |-
    Expected values to be strictly equal:

    1 !== 0

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 0
  actual: 1
  operator: 'strictEqual'
  error: |-
    The input did not match the regular expression /run_error.*never reported/. Input:

    'expiring-fixture-census: BLOCKED -- 1 fixture(s) CROSS their threshold within 7 day(s):\n' +
      '  - test/empty.test.ts:1  updated_at="2026-12-08T02:26:32.616Z" vs sweep.staleDays (REST updated_at -> updatedAt -> lastActivityAt)  --  goes red 2026-12-22 (0.5d)\n' +
      '    run_error -- Error: shifted suite test/empty.test.ts: no named tests in TAP verdict'

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
  actual: |-
    expiring-fixture-census: BLOCKED -- 1 fixture(s) CROSS their threshold within 7 day(s):
      - test/empty.test.ts:1  updated_at="2026-12-08T02:26:32.616Z" vs sweep.staleDays (REST updated_at -> updatedAt -> lastActivityAt)  --  goes red 2026-12-22 (0.5d)
        run_error -- Error: shifted suite test/empty.test.ts: no named tests in TAP verdict
  operator: 'match'
  error: |-
    the run reaches no verdict: test-judge: DEFUSE RUN FAILED (status 1): # fail 1; 1 of 1 file(s) never reported (first: /tmp/W1-T17148-runtime/rmd-near-crossing-runner-eqM1Sv/test/private.test.ts). 0/1 file(s) reported, # tests 1, # fail 1. Last test started: none.
    test-judge: UNREPORTED FILE /tmp/W1-T17148-runtime/rmd-near-crossing-runner-eqM1Sv/test/private.test.ts
  code: 'ERR_TEST_FAILURE'
  error: |-
    the run reaches no verdict: test-judge: DEFUSE RUN FAILED (status 1): # fail 1; 1 of 1 file(s) never reported (first: /tmp/W1-T17148-runtime/rmd-near-crossing-runner-mIdM8F/test/bomb.test.ts). 0/1 file(s) reported, # tests 1, # fail 1. Last test started: none.
    test-judge: UNREPORTED FILE /tmp/W1-T17148-runtime/rmd-near-crossing-runner-mIdM8F/test/bomb.test.ts
  code: 'ERR_TEST_FAILURE'
```

## Runner interruption and remaining suites

The sandbox terminated the runner after the 12 completed results above. The tool returned:

```text
write_stdin failed: Unified exec process failed: Network access to "127.0.0.1" was blocked: local/private network addresses are blocked by the sandbox policy.
```

The last durable suite result is `test/a-plan-only-diff-runs-the-suites-that-read-its-paths.test.ts`.
The tool did not identify the process or test that attempted localhost access, so this
report does not attribute that request to any particular suite. No running command session
remained. An escalated retry of the runner was rejected before execution:

```text
exec_command failed: CreateProcess { message: "Rejected(\"approval request failed\")" }
```

The remaining suites below were not started after that rejection. Their commands are
recorded for replay; they have no test result. The blocker is the runner's sandbox failure
and rejected escalation, not a demonstrated failure in those suites. No pass is inferred.

### SUITE RUN: test/a-prose-reply-reaches-the-fleet-as-an-input.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-prose-reply-reaches-the-fleet-as-an-input.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-refresh-decision-reads-history-that-survives-ledger-rotation.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-refresh-decision-reads-history-that-survives-ledger-rotation.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-reply-is-understood-before-it-is-acted-on.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-reply-is-understood-before-it-is-acted-on.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-shard-that-produced-no-summary-is-not-a-failure-set.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-shard-that-produced-no-summary-is-not-a-failure-set.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-spent-check-requeue-survives-ledger-rotation.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-spent-check-requeue-survives-ledger-rotation.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-stale-gate-cannot-publish-a-verdict.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-stale-gate-cannot-publish-a-verdict.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-suite-is-not-a-second-concern.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-suite-is-not-a-second-concern.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-suite-that-walks-an-import-closure-joins-its-diffs.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-suite-that-walks-an-import-closure-joins-its-diffs.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-test-imports-through-the-subpath-alias.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-test-imports-through-the-subpath-alias.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-test-only-diff-runs-the-suites-that-walk-the-test-tree.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-test-only-diff-runs-the-suites-that-walk-the-test-tree.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-union-read-of-an-unretained-step-is-refused.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-union-read-of-an-unretained-step-is-refused.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/a-wall-clock-bound-declares-itself.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/a-wall-clock-bound-declares-itself.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/acceptance-block-diagnostics.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/acceptance-block-diagnostics.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/acr-build-trigger.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/acr-build-trigger.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/an-absent-browser-reads-as-a-repo-full-of-broken-tests.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/an-absent-browser-reads-as-a-repo-full-of-broken-tests.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/an-active-learning-is-reachable-by-some-file.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/an-active-learning-is-reachable-by-some-file.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/an-alert-fix-pr-carries-proofs-the-reviewer-can-execute.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/an-alert-fix-pr-carries-proofs-the-reviewer-can-execute.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/an-import-sweep-sees-every-import-form.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/an-import-sweep-sees-every-import-form.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/an-understood-request-reaches-execution-through-the-existing-tiering.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/an-understood-request-reaches-execution-through-the-existing-tiering.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/an-unmodelled-census-is-named-with-what-it-walks.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/an-unmodelled-census-is-named-with-what-it-walks.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/architecture-fitness.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/architecture-fitness.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/authority-ratchet.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/authority-ratchet.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/baked-supervisor-inputs.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/baked-supervisor-inputs.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/base-blob-read-failure.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/base-blob-read-failure.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/benchmark-worker-caller-census.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/benchmark-worker-caller-census.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/bound-kind-declared.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/bound-kind-declared.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/branch-prune.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/branch-prune.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/browser-test-corpus.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/browser-test-corpus.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/catch-erasure-ratchet.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/catch-erasure-ratchet.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/census-discovery-is-blind-to-a-second-idiom.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/census-discovery-is-blind-to-a-second-idiom.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/census-population-is-derived-not-counted.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/census-population-is-derived-not-counted.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/check-proof-executor-parity.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/check-proof-executor-parity.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/every-reader-of-the-required-checks-reads-the-pull-requests-own-repository.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/every-reader-of-the-required-checks-reads-the-pull-requests-own-repository.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/gates/a-new-ledger-step-nothing-reads-fails-ci.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/gates/a-new-ledger-step-nothing-reads-fails-ci.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/gates/ci-friction-remedy-f8ac7f1fb15abc0b.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/gates/ci-friction-remedy-f8ac7f1fb15abc0b.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/gates/test-rules-declares-the-rule-suites.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/gates/test-rules-declares-the-rule-suites.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/gates/the-mutation-importer-map-sees-package-import-aliases.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/gates/the-mutation-importer-map-sees-package-import-aliases.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/gates/the-nightly-mutates-a-real-checkout-so-git-sees-tracked-files.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/gates/the-nightly-mutates-a-real-checkout-so-git-sees-tracked-files.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/parity/a-pull-request-first-ci-risk-is-scored-advisory-only.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/parity/a-pull-request-first-ci-risk-is-scored-advisory-only.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/suites/the-affected-suite-graph-resolves-package-import-aliases.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/suites/the-affected-suite-graph-resolves-package-import-aliases.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/the-author-preflight-is-advisory-and-its-static-step-runs-only-checks-ci-does-not.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/the-author-preflight-is-advisory-and-its-static-step-runs-only-checks-ci-does-not.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ci/the-precheck-skips-the-full-pass-only-when-no-read-file-changed.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ci/the-precheck-skips-the-full-pass-only-when-no-read-file-changed.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/cli-plumbing-extraction.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/cli-plumbing-extraction.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/clock-sweep-effect-completeness.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/clock-sweep-effect-completeness.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/compress-src-lib-module-ts.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/compress-src-lib-module-ts.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/config-fixture-path-parity.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/config-fixture-path-parity.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/config-reader-seams.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/config-reader-seams.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/console-api/serve/a-serve-only-merge-hands-serve-over-without-the-spacing.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/console-api/serve/a-serve-only-merge-hands-serve-over-without-the-spacing.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/console-api/serve/serve-names-every-worker-thread-and-reads-every-os-thread.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/console-api/serve/serve-names-every-worker-thread-and-reads-every-os-thread.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/console-api/serve/the-serve-watchdog-probes-the-port-the-tunnel-uses.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/console-api/serve/the-serve-watchdog-probes-the-port-the-tunnel-uses.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/containment-and-isolation-comments-match-the-once-per-boot-ruling.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/containment-and-isolation-comments-match-the-once-per-boot-ruling.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/coverage-session-blanking.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/coverage-session-blanking.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/cycle-ratchet.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/cycle-ratchet.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/daemon/a-test-that-runs-the-daemon-loop-reads-no-memory-figure-from-its-host.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/daemon/a-test-that-runs-the-daemon-loop-reads-no-memory-figure-from-its-host.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/daemon/every-loop-bounded-child-forks-through-the-spawn-helper.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/daemon/every-loop-bounded-child-forks-through-the-spawn-helper.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/dependency-declarations-match-use.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/dependency-declarations-match-use.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/deps-interface-census.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/deps-interface-census.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/dispatch/lane-less-background-runs-yield-to-a-container-recycle-pause.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/dispatch/lane-less-background-runs-yield-to-a-container-recycle-pause.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/each-suite-records-the-non-code-files-it-reads.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/each-suite-records-the-non-code-files-it-reads.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/enforcement-data-carveout.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/enforcement-data-carveout.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/env-var-registry.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/env-var-registry.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/error-subclass-census.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/error-subclass-census.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-ci-census-is-asked-before-the-push.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-ci-census-is-asked-before-the-push.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-host-git-spawn-into-a-worktree-uses-the-hardened-leaf.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-host-git-spawn-into-a-worktree-uses-the-hardened-leaf.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-incident-rule-reads-a-step-something-writes.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-incident-rule-reads-a-step-something-writes.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-long-lived-worker-sees-a-refreshed-gh-token.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-long-lived-worker-sees-a-refreshed-gh-token.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-machine-shard-filer-lands-only-what-lint-plan-admits.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-machine-shard-filer-lands-only-what-lint-plan-admits.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-message-names-one-declared-sender.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-message-names-one-declared-sender.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-reader-of-the-ops-catalog-sees-the-ops-main.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-reader-of-the-ops-catalog-sees-the-ops-main.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-shard-on-main-is-lintable.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-shard-on-main-is-lintable.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-source-reading-suite-declares-what-it-reads.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-source-reading-suite-declares-what-it-reads.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-test-basename-is-unique.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-test-basename-is-unique.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/every-worker-call-carries-its-assignment.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/every-worker-call-carries-its-assignment.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/expiring-fixture-census.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/expiring-fixture-census.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/feedback-thread-survives-a-reply.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/feedback-thread-survives-a-reply.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/fix-lane/a-suite-whose-tree-walk-lives-in-the-script-it-imports-is-attributed-by-that-walk.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/fix-lane/a-suite-whose-tree-walk-lives-in-the-script-it-imports-is-attributed-by-that-walk.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/fixture-copy-census.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/fixture-copy-census.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/gardeners/a-comment-compression-pin-never-freezes-its-module.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/gardeners/a-comment-compression-pin-never-freezes-its-module.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/gardeners/a-gardener-that-edits-a-task-file-lands-through-the-sealed-landing.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/gardeners/a-gardener-that-edits-a-task-file-lands-through-the-sealed-landing.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/gardeners/a-machine-shard-the-plan-only-promotion-would-refuse-is-caught-where-it-is-rendered.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/gardeners/a-machine-shard-the-plan-only-promotion-would-refuse-is-caught-where-it-is-rendered.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/gardeners/every-machine-shard-generator-passes-the-changed-task-plan-lint.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/gardeners/every-machine-shard-generator-passes-the-changed-task-plan-lint.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/gardeners/the-memory-tuner-fixture-shares-a-clock-with-its-shell.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/gardeners/the-memory-tuner-fixture-shares-a-clock-with-its-shell.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/gardeners/the-merge-time-verdict-counts-learnings-reach-and-house-layout.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/gardeners/the-merge-time-verdict-counts-learnings-reach-and-house-layout.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/gardeners/two-pull-requests-that-cross-a-ceiling-together-are-held-at-merge-time.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/gardeners/two-pull-requests-that-cross-a-ceiling-together-are-held-at-merge-time.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/github/every-arm-lane-reads-the-task-hold-before-it-arms.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/github/every-arm-lane-reads-the-task-hold-before-it-arms.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/github/the-mac-read-broker-says-when-its-installed-copy-is-old.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/github/the-mac-read-broker-says-when-its-installed-copy-is-old.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/host-capability-fixtures.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/host-capability-fixtures.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/host-parity-azure-pole.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/host-parity-azure-pole.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/infra/a-suite-that-runs-a-linux-host-script-on-a-mac-gets-the-linux-command-contract.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/infra/a-suite-that-runs-a-linux-host-script-on-a-mac-gets-the-linux-command-contract.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/infra/an-untracked-compression-pin-compares-against-head.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/infra/an-untracked-compression-pin-compares-against-head.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ledger-literal-census.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ledger-literal-census.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ledger-read-intent.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ledger-read-intent.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ledger-rotation.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ledger-rotation.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ledger/no-long-lived-code-reads-the-whole-ledger-union.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ledger/no-long-lived-code-reads-the-whole-ledger-union.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/ledger/the-security-producer-lock-never-makes-history-unreadable.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/ledger/the-security-producer-lock-never-makes-history-unreadable.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/licence-boundary.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/licence-boundary.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/live-write-guard.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/live-write-guard.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/measurement-cadence-production-wiring.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/measurement-cadence-production-wiring.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/mounts-row-readers.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/mounts-row-readers.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/negative-reachability-ratchet.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/negative-reachability-ratchet.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-daemon-loop-path-arms-a-wall-clock-child-timeout.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-daemon-loop-path-arms-a-wall-clock-child-timeout.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-daemon-loop-path-builds-the-unbatched-gateway.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-daemon-loop-path-builds-the-unbatched-gateway.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-daemon-loop-path-calls-the-synchronous-worktree-git-leaf.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-daemon-loop-path-calls-the-synchronous-worktree-git-leaf.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-draft-pull-request-ever-sits-on-the-board.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-draft-pull-request-ever-sits-on-the-board.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-plan-shard-carries-a-duplicate-key.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-plan-shard-carries-a-duplicate-key.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-raw-nul.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-raw-nul.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-serve-route-path-reaches-a-synchronous-spawn.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-serve-route-path-reaches-a-synchronous-spawn.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-shallowing-of-the-canonical-checkout.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-shallowing-of-the-canonical-checkout.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-test-lists-only-the-top-level-of-test.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-test-lists-only-the-top-level-of-test.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/no-test-worktree-outlives-its-fixture.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/no-test-worktree-outlives-its-fixture.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/node-24-runtime-compatibility.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/node-24-runtime-compatibility.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/nothing-tells-you-which-census-suites-your-change-joins.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/nothing-tells-you-which-census-suites-your-change-joins.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/one-effect-surface-has-one-recorded-list.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/one-effect-surface-has-one-recorded-list.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/operator-gated-default-reachability.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/operator-gated-default-reachability.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/orphan-sweep-names-the-third-party.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/orphan-sweep-names-the-third-party.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/plan/an-ops-catalog-read-collects-before-a-heap-refusal.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/plan/an-ops-catalog-read-collects-before-a-heap-refusal.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/plan/an-overlay-home-pointer-parses-and-nothing-reads-it.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/plan/an-overlay-home-pointer-parses-and-nothing-reads-it.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/plan/merge-credit-and-status-reconcile-cover-both-catalogs.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/plan/merge-credit-and-status-reconcile-cover-both-catalogs.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/plan/the-plan-loader-refuses-a-verify-that-is-not-auto-or-human.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/plan/the-plan-loader-refuses-a-verify-that-is-not-auto-or-human.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/plan/the-real-public-plan-composes-with-an-empty-and-a-one-task-ops-catalog.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/plan/the-real-public-plan-composes-with-an-empty-and-a-one-task-ops-catalog.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/read-mapped-path-alternatives-are-anchored.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/read-mapped-path-alternatives-are-anchored.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/repo-layout.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/repo-layout.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/resolver-divergence-detector.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/resolver-divergence-detector.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/review-command-task-id.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/review-command-task-id.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/routing/a-skill-draft-eval-waits-only-on-unpriced-model-calls.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/routing/a-skill-draft-eval-waits-only-on-unpriced-model-calls.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/rule-citation-gate-engine-portable.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/rule-citation-gate-engine-portable.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/rules/a-generic-or-async-fixture-builder-is-counted-by-the-fixture-copy-census.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/rules/a-generic-or-async-fixture-builder-is-counted-by-the-fixture-copy-census.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/rules/every-plan-reader-names-the-catalog-it-reads.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/rules/every-plan-reader-names-the-catalog-it-reads.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/rules/private-improvement-worker-registration.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/rules/private-improvement-worker-registration.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/rules/scout-config-gardener-failed.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/rules/scout-config-gardener-failed.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/rules/the-over-bound-flag-claims-no-deferral-no-reader-performs.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/rules/the-over-bound-flag-claims-no-deferral-no-reader-performs.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/run-review-evidence-target.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/run-review-evidence-target.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/sandbox-subject-generator.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/sandbox-subject-generator.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/screenshot-artefact-retired.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/screenshot-artefact-retired.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/scripts-shared-lib.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/scripts-shared-lib.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/serve-launch-uniformity.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/serve-launch-uniformity.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/source-size-baseline-is-enforced.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/source-size-baseline-is-enforced.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/source-text-assertion-census.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/source-text-assertion-census.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/spawn-guard.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/spawn-guard.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/spend-is-counted-once-at-its-producer.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/spend-is-counted-once-at-its-producer.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/suite-selection-sees-tests-in-subfolders.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/suite-selection-sees-tests-in-subfolders.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-affected-suite-reach-ratchet.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-affected-suite-reach-ratchet.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-affected-suite-selector-runs-in-shadow.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-affected-suite-selector-runs-in-shadow.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-batch-approve-lane-files-what-the-single-lane-refuses.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-batch-approve-lane-files-what-the-single-lane-refuses.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-content-landings-read-identity-and-acknowledge-off-the-loop.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-content-landings-read-identity-and-acknowledge-off-the-loop.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-daemons-ledger-memos-hold-only-what-their-readers-use.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-daemons-ledger-memos-hold-only-what-their-readers-use.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-fast-lane-cannot-see-a-suite-that-joins-its-docs-path.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-fast-lane-cannot-see-a-suite-that-joins-its-docs-path.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-gate-admission-population-is-checked-from-one-scan.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-gate-admission-population-is-checked-from-one-scan.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-knowledge-gardener-pins-its-own-retirement-golden.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-knowledge-gardener-pins-its-own-retirement-golden.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-literal-masker-parses-a-nested-template-substitution.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-literal-masker-parses-a-nested-template-substitution.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-mutant-loader-resolves-every-relative-import.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-mutant-loader-resolves-every-relative-import.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-regime-helper-has-one-derivation.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-regime-helper-has-one-derivation.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-suite-is-green-on-a-developer-host.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-suite-is-green-on-a-developer-host.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-tree-walk-recognizer-admits-by-what-a-suite-executes.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-tree-walk-recognizer-admits-by-what-a-suite-executes.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/the-verb-census-proves-it-can-see-its-own-corpus.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/the-verb-census-proves-it-can-see-its-own-corpus.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/three-lanes-start-within-one-window.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/three-lanes-start-within-one-window.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/worker/spawn/a-provider-spends-its-reserve-in-the-final-rung-before-its-reset.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/worker/spawn/a-provider-spends-its-reserve-in-the-final-rung-before-its-reset.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/worker/the-daemon-main-starts-from-its-bundle.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/worker/the-daemon-main-starts-from-its-bundle.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

### SUITE RUN: test/worktree-creation-census.test.ts

Planned invocation in the same historical tree:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts test/worktree-creation-census.test.ts
```

Not started; no `# tests` summary. Failure preventing execution: the runner was terminated
by the localhost sandbox denial above, and its escalated retry was rejected before execution.

## Result and limits

The census command completed with exit 0 for the specified head and its parent diff.
All 175 distinct named test files are accounted for: 12 completed runs (10 exit 0,
2 nonzero), and 163 not started after the runner failure and rejected escalation.
The completed runs' summaries above are measurements of this historical source tree
with the installed dependencies and stated deadlines. They are not hosted CI results.
Unmodelled candidates and the three unmodelled census paths are preserved verbatim;
they do not establish membership or passing coverage. Population glob pathspecs such as
`test/*.test.ts` and `test/**/*.test.ts` are corpus descriptions, not extra suite files.

## Validation of this report change

The report is the only intended saved change. With commits reserved to the harness, the
new file is untracked during these checks. Checks that derive only a committed diff do
not measure the new file yet. The comment signal reported no blocking growth; the source
signal reported zero changed source files (the added file is Markdown). Invocations:

```sh
npm run --silent comment-load-signal
npm run --silent source-size-ratchet -- --base 55b965e73354e2b443fefc3fe5f47ab2400f3fa0
```

The explicit source-size base avoids the default command's automatic fetch, preserving
the worker's read-only Git boundary. `npm run --silent rule15-precheck` could not open
its tsx IPC socket (`listen EPERM`); an escalated retry was rejected with
`approval request failed`. The same script passed via
`node --import tsx scripts/rule15-precheck.mjs`.

For membership of the new, still-untracked report, the current checkout's existing
command function was called with the explicit actual path (not a replacement historical
measurement):

```sh
node --import tsx --input-type=module -e 'import { censusMembershipCommand } from "./src/run-task.ts"; process.exitCode = censusMembershipCommand([], {changedPaths:["plan/research/W1-T15719-census-membership.md"]});'
```

This named five source-text census suites. Each file was verified present and run
sequentially on the worker checkout with the command below, substituting the named file:

```sh
node --test --test-reporter=tap --test-timeout=120000 --import tsx --import ./test/setup/tmp-hygiene.ts <file>
```

These runs use the worker tree, unlike the historical runs above:

`test/architect-lane-master-plan-commit.test.ts`:

```text
# tests 2
# suites 0
# pass 2
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 3867.540473
```

`test/ci/suites/node-internals-run-only-on-the-pinned-node.test.ts`:

```text
# tests 7
# suites 0
# pass 7
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 5287.239134
```

`test/citation-anchor-census.test.ts`:

```text
# tests 23
# suites 0
# pass 23
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 11800.086809
```

`test/rules/trust-root-hidden-text-census.test.ts`:

```text
# tests 1
# suites 0
# pass 1
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 6205.769831
```

`test/task-linter-wiring.test.ts`:

```text
# tests 24
# suites 0
# pass 23
# fail 1
# cancelled 0
# skipped 0
# todo 0
# duration_ms 46786.80029
```

Four report-membership suites passed. The task-linter suite exited 1 (23 passed,
1 failed), specifically because its final cleanliness assertion saw the new untracked
`?? plan/research/` path. This is an uncommitted-worker condition; no committed-tree
pass is claimed. No baseline or test was changed to conceal that result.
The historical export had no tracked modifications after its suite runs.
The acceptance proofs were checked using their real BASIC-regex executor invocation:

```sh
grep -arn -- 'HEAD be993eee3a9d203127b8e6e12fe85b530d6b526e' plan/research/W1-T15719-census-membership.md
grep -arn -- 'SUITE RUN:' plan/research/W1-T15719-census-membership.md
```

Both matched the report's evidence sections. Owned exported source, private Git metadata,
temporary fixtures and raw logs were removed after their results were saved here.

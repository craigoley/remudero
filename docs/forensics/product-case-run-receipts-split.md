# Product case run receipt test boundaries

Inspected at `d3bdfa2a3769f8de8a4e82d79c79562eb2e3d37b`; HEAD and the locally cached
`origin/main` agree (behind count 0). This is a static boundary map, not a runtime
or performance measurement. The report did not exist on that base. No tests or
package scripts are changed here.

## Scenario groups and dependencies

The requested region is `test/ci/parity/product-case-run-receipts.test.ts:430–530`.
Its last test continues through line 539, so that complete test is included below.
There are 26 generated or explicit top-level cases in lines 461–539.

| Scenario group | Definitions and cases | Fixture/state dependencies and assertions to retain |
| --- | --- | --- |
| Status snapshot consistency (9 cases) | `nativeStatus`, `green`, `statusSnapshots` at 430–443; loop at 461–486 | Fresh `fixture(t)` per row. Override the current-head combined-status route; record its prior call count. The injected request transport returns the first response before installing the later response. Keep HTTP 200, exactly one current hosted item, the row-specific outcome and review, exactly one transport read and one shim-call delta, and persisted outcome/receipt equality in `ProductIntentStore`. |
| Native identity fallback (5 cases) | `nativeIdentityObservations` at 445; loop at 488–510 | Fresh fixture and combined-status response without creator identity; GraphQL route varies repository, head, state or actor. Keep HTTP 200, one current item, success only for matching identity (unknown for the other four), exactly one combined-status read relative to baseline and exactly one GraphQL call. |
| Required-policy and incomplete/hostile observations (10 cases) | `scenarios` at 447–459; loop at 512–519 | Fresh fixture; override one protection, check-run, status or review route. Substitute `CURRENT_HEAD` with that fixture's head. Keep HTTP 200 and each row's expected current hosted outcome: unknown for empty policy, truncated pages/reviews, unknown conclusion and forged review; running for absent checks, missing second context and absent native review; failed for the standing old-head human hold. |
| Unavailable required-policy read (1 case) | 521–525 | Fresh fixture; protection route fails with exit 1 and permission stderr. Keep hosted outcome unknown. Do not replace this transport failure with an empty successful response. |
| First PR observation head binding (1 case) | 527–539 | Fresh fixture; `configure` first supplies a foreign PR head. The injected `ProductCaseService` transport restores the matching route only after returning the first PR response. Keep successful service result and current hosted outcome unknown. The read counter drives the mutation; it is not itself an asserted read-count bound. |

All groups use the fixture at lines 41–122. It creates an owned temporary state
directory, a separate scoped git repository, a product store and seeded product,
reviewed plan evidence, admitted build operation, and a correlated ledger with
kick, run, PR-head and verdict rows. Its closure retains mutable `head`, shim
routes/call history, store, command, operation/product IDs and options. `request`
invokes the maintained route with the verified actor; `configure` supplies the
PR identity, required contexts, checks and native review. Each case owns its own
fixture; table rows do not intentionally share durable state across tests.

The common constants at lines 30–36 (`actor`, task/run IDs, trusted reviewer,
repository) are reused values, not a shared store. The status tables are reused
data and must remain unmodified. `fixture` prepends the shim directory to the
process-wide `PATH` and registers restoration and shim removal with `t.after`.
`ownedFixtureDir` in `test/helpers/owned-fixture-dir.ts` registers identity-checked
disposal and waits for registered writers; `gitRepo({ scope: t })` owns the git
fixture cleanup. Preserve these lifetimes and avoid concurrent cases in a shared
process. No group here needs `consumerSource`, local qualification production,
native author execution or the prototype mocks used by the earlier replay tests.
The original module nevertheless dynamically imports author preflight at lines
27–28; extracting hosted cases should not copy that unrelated initialization.

## Timeout configuration

The applicable runner is Node's `node:test` (import at test line 6), not Vitest.
There is no Vitest config loaded by the repository test scripts. The `vitest run`
strings in `consumerSource` (lines 127–144) are written into a temporary consumer
package; its controlled executable actually spawns `node --test` on a tiny fixture.
Those strings do not configure this receipt suite.

The real configuration paths and execution bounds are:

- `package.json:36–43`: `test` loads `scripts/test-run.mjs`, which delegates to
  `src/lib/test-run.ts` and `src/lib/test-slot.ts` for host-slot admission and
  concurrency. `test:ci` loads `scripts/test-with-retry.mjs`; `test:fast` and
  `test:slow` load `scripts/test-tier-manifest.mjs`. These commands import
  `test/setup/tmp-hygiene.ts`. The plain `npm test` path adds concurrency but
  does not itself add `--test-timeout`; without a caller-supplied bound these
  cases inherit Node's default unlimited timeout. Do not attribute the CI retry
  wrapper's derived timeout to that separate path.
- `scripts/test-tier-manifest.mjs` is the timeout policy file. Its
  `boundedNodeTestArgs` preserves explicit positive caller timeouts; otherwise
  `derivedNodeTestTimeoutMs` uses 24 times the maximum selected recorded file
  duration, with a 5,000 ms floor. The CI retry wrapper invokes this policy.
  `scripts/test-tier-manifest.json` records this file at 44,000 ms, making its
  single-file derived bound 1,056,000 ms; a larger selected set can raise that
  bound. That recorded duration is not a measurement made by this report.
- The tier runner's `fastTierHangBoundArgs` uses threshold × 24 (120,000 ms with
  the committed 5,000 ms threshold). This file is currently slow because its
  recorded 44,000 ms exceeds that threshold. `slowTierHangBoundArgs` uses
  `SLOW_TIER_TEST_TIMEOUT_MS = 180_000`, plus force-exit and blocking stdout setup.
- Coverage uses `withCoverageHangBound` / `coverageShardHangBoundArgs`, with the
  selected duration maximum × 24 capped at 600,000 ms, plus force-exit and exit
  deadlock workaround flags. `.github/workflows/ci.yml` supplies
  `RMD_COVERAGE_HANG_MANIFEST=scripts/test-tier-coverage-manifest.json` to the retry
  wrapper. The coverage policy falls back to ordinary recorded durations for
  files absent from that instrumented manifest. Workflow job ceilings remain
  separate: 35 minutes for slow shards, 49 minutes for coverage shards.

The cited cases set neither individual `timeout` nor `concurrency` options.
Preserve the actual entrypoint's bounds rather than assuming a Vitest default
or treating the wrapper's admission/concurrency policy as a test timeout.

## Proposed split

This is a proposal only; execution and assertions remain unchanged in this edit.

1. Extract the common hosted fixture and its required constants into a helper
   with no test registration or environment mutation at import time. Keep
   `fixture(t)` allocation and all teardown registrations inside each case.
   Pass transport overrides through the existing request/service seams; do not
   introduce a suite-global store, shim, ledger, or cached head. Use repository
   import aliases and compute helper/test placement with `rmd test-place` when
   implementing the split.
2. Move the entire hosted block (430–539) into a dedicated hosted-control suite,
   keeping the five groups above together initially. Move tables with their
   consuming loops and retain all 26 titles, table values, assertions and route
   mutation order verbatim. Keep the final PR-head test through its closing
   delimiter. Leave local receipt production, replay/prototype mocking, rotated
   ledgers and native author tests in their existing suite initially.
3. Preserve file isolation and serial top-level case execution wherever `PATH`
   changes. Verify the actual tier/pool classification before running an extracted
   file: a smaller file can enter the fast pool, which can share process state.
   Never enable concurrent hosted cases or share their fixture to save setup time.
4. Carry forward the existing entrypoints, setup imports, admission, retry,
   coverage and force-exit policy. Before allowing automatic tier reclassification,
   measure both resulting files sequentially and update the ordinary/instrumented
   duration manifests through their supported tooling. Check the resulting CLI
   bounds explicitly: an unrecorded extracted file would otherwise fall to the
   120-second floor. Keep the hosted file under the existing slow-tier 180-second
   per-test backstop during migration, and preserve the existing single-file
   derived bound when comparing local/CI retry runs; do not increase global
   ceilings to accommodate the split. Retain the coverage cap and workflow job
   ceilings. A lower bound requires measurement before acceptance.
5. Validate title/count parity (26 hosted cases), then run each resulting file
   sequentially with the real setup and runner. Confirm persisted receipt
   equality, one-snapshot call counts and hostile-observation outcomes still
   pass, and run the owning census/tier checks. Compare execution duration and
   fixture teardown behavior before claiming the split preserves execution bounds.

The migration must preserve the complete assertion inventory above; dividing
table rows into separately allocated tests or replacing real handler/transport
paths with injected result objects would change what the suite proves.

# Measure the managed-worktree census precheck after reader calibration

Three managed fixture pushes succeeded; the installed hook ran no census reader and delegated census suites to CI.

The separate calibration test file passed 29 tests; that result does not qualify
the repository's census population.

## Run provenance

Measured on 2026-12-16, approximately 10:58–11:00 UTC, on host `c59351b8549f`:
Linux `7.0.0-1017-azure`, x86_64, user `node`, UID/GID 1000, eight available CPUs.
Tools: Git 2.39.5, Node v24.23.0, npm present, tsx 4.23.15, bubblewrap 0.8.0.
`bwrap --ro-bind / / --unshare-user -- true` exited 0. This minimal namespace
probe does not establish the production proof sandbox's complete capability.
The experiment's sandbox states below are explicit fixtures, not host probes.
Node's `--import tsx` loader and real native calibration children ran successfully;
the older tsx CLI IPC startup failure was not the runner used here.

The checkout was `run-W1-T15915-1797418443737`. Before edits, HEAD and local
`origin/main` were both `a22d02476360aacd204a0a6e642c1e3bd8744de9`;
the source tree was `a1b7fa177de2ec3c6ec3992e894486ca73b0628e`.
A live `git ls-remote origin refs/heads/main` returned that same commit;
`git rev-list --left-right --count HEAD...origin/main` returned `0 0`.
This is freshness at the observation, not a claim about later main commits.
The requested report was absent from `origin/main`, so its three heading proofs
did not already pass. `docs/forensics/census-precheck-git-free-gap.md` was a
readable positive control. The supplied task contract was used because the
checkout has no matching task record; it supplies no file:line citations to
revalidate. A GitHub merged-PR search for the exact task trailer returned no hits.

Gate identities are Git blob IDs from that commit:

| Artifact | Blob |
| --- | --- |
| `hooks/pre-push` | `476a1b259e700ab74197bae03222aa95e1a81620` |
| `scripts/census-precheck.mjs` | `2c196cd112e08c8766d1337ef9deb244be7246e3` |
| `src/lib/ci-parity.ts` | `666234c36de35c34021f082b0834df23481ab356` |

The installed behavior was read before running: `hooks/pre-push:243–246`
explicitly removes census-precheck and plan-lint execution from the hook.
`scripts/census-precheck.mjs:563–612` still constructs reader runtime policies
from the admission table. Its installed `main` options at lines 2727–2734
contain no calibration-enable switch. Calibration is selected by supplying a
reader's policy to `runCensusSuitesViaChild`, rather than a hook environment flag.

### Managed-worktree invocation

Used the existing
`test/github/a-managed-worktree-push-measures-its-reader-suites.test.ts` harness.
It creates fresh local bare remotes, seed repositories and linked worktrees,
copies the installed hook byte for byte into a separate harness root, and calls
the real `gitPushRunBranch` with `RMD_PREPUSH_GATES=1` and
`RMD_HARNESS_HOOKS_DIR=<fixture>/harness/hooks`. The production push leaf
(`src/lib/git-push.ts:527–563, 828–846`) supplies the destination and real
ref-update stdin, executes the harness hook with the worktree as cwd, and then
pushes to the local remote. No production remote was written.

The harness advertises one structural reader, `test/fixture-reader.test.ts`,
with `{ floorMs: 1000, multiple: 4, remeasureMargin: 1.1 }`. The first case has
healthy input, the second changes the input to unhealthy, and the third declares
the proof sandbox unavailable. Available-sandbox cases use the test's recording
stand-in for bwrap. Other gate dependencies are deliberately minimal fixtures;
this does not measure the complete production gate set.

A temporary observer wrapped `child_process.spawnSync`, called the original
unchanged, and saved the hook's argv, cwd, stdin, blob hash, fixture HEAD/tree,
status and output. All three copied hook hashes equalled the installed blob
above. Each invocation used `origin` plus the local bare-remote path, distinct
gate/tree roots, and this stdin shape:

```text
refs/heads/run-W1-T11285-1 <fixture HEAD> refs/heads/run-W1-T11285-1 0000000000000000000000000000000000000000
```

| Case | Fixture HEAD | Fixture tree | Hook exit |
| --- | --- | --- | --- |
| Healthy, available sandbox | `f17d61fde9bf93a50c60c391308a7f322cee7061` | `93cd4db2785e7341e61250d22bad8d89a0c73761` | 0 |
| Unhealthy, available sandbox | `6a25ff0cd45e1a48c88167d20481a130ad104175` | `a4bd6b1d1b9653144e6ddc9b47665116e713f8dc` | 0 |
| Healthy, unavailable sandbox | `a83260da9ceedaf2c94974fe0e270881ab75dcd5` | `93cd4db2785e7341e61250d22bad8d89a0c73761` | 0 |

Scratch root for these three cases was
`/tmp/rmd-codex-worker-oh02Vw/rmd-W1-T15915-measure-daIA7b`.
The respective fixture directories were `rmd-t11285-2Cn9Ir`,
`rmd-t11285-4TDi0t`, and `rmd-t11285-YU1VyS`; each held `harness/` and
`worktree/`. Their bare remotes were `rmd-t11285-remote-0k08xT`,
`rmd-t11285-remote-aVBp5R`, and `rmd-t11285-remote-jDungR` under that root.
The test asserted that each remote's branch equalled its pushed HEAD, providing
a positive control that the push path actually ran. These are disposable fixture
identities, not repository commits to publish.

## Results and diagnostics

Ran each test file separately, waiting for process exit and the TAP summary
before starting the next. The common command was:

```sh
TMPDIR=<private scratch> GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  node --test --test-reporter=tap --import tsx \
  --import ./test/setup/tmp-hygiene.ts <test file>
```

The managed test additionally loaded the temporary observer with `--import`.
The calibration run used `/tmp/rmd-W1-T15915-measure-2lV9Eh`; subsequent runs
used the worker-owned scratch root above. All file paths were verified before
execution. Existing test setup isolated HOME and blocked live remote writes.

| Test file | Tests | Pass | Fail | Skipped / cancelled / todo | Process exit | Duration ms |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| `test/census-reader-runtime-calibration.test.ts` | 29 | 29 | 0 | 0 / 0 / 0 | 0 | 44663.626194 |
| `test/github/a-managed-worktree-push-measures-its-reader-suites.test.ts` | 3 | 3 | 0 | 0 / 0 / 0 | 0 | 17129.076683 |
| `test/ci/the-pre-push-hook-runs-no-check-the-required-ci-checks-already-run.test.ts` | 4 | 4 | 0 | 0 / 0 / 0 | 0 | 5210.375031 |

Thus three verification files were measured and passed, with 36 passing tests,
zero failed tests and zero unmeasured verification files. These assertions cover
calibration behavior and hook routing, not a census pass over the source tree.
The policy test also supplies positive controls for retained gates and verifies
that their refusals still refuse a push.

For the **managed hook's advertised reader**, the counts per push were:

| Case | Measured pass | Measured fail | Unmeasured reader suites |
| --- | ---: | ---: | ---: |
| Healthy, available sandbox | 0 | 0 | 1 |
| Unhealthy, available sandbox | 0 | 0 | 1 |
| Healthy, unavailable sandbox | 0 | 0 | 1 |

That is three unmeasured suite-invocation opportunities for one distinct fixture
reader. Each had zero calibration runs and zero qualification runs. A successful
push, including the unhealthy case, is not a passing reader measurement.

Separately, `listAdmittedCensusMembers(process.cwd())` read the real checkout
successfully: **296 entries, including 289 structural readers and seven other
admitted entries**. Every listed test file existed. All readers carried policy
`{ floorMs: 1000, multiple: 4, remeasureMargin: 1.1 }`. This inventory provides a
positive control for policy availability; it does not claim all 296 join a
particular diff. None of those repository suites was executed by the managed
hook experiment, so their qualification remains unmeasured here.

The calibration test's real native-child case emitted the following timing
evidence for its one-test fixture (other cases inject clocks and output):

```text
file: test/reader.test.ts; tests: 1; cases: ["0:reader works"]
context: b4a9d3c86bc18af21b3b193a457c43779ed790315ddc93e08b5c8c67bbc30aa6
census-reader-calibration: measuredMs=823; assurance=observation-not-qualification
census-reader-runtime: calibrationMs=823; budgetMs=4000; measuredMs=511
assurance: fresh-timing-only-no-cached-verdict
```

This establishes that calibration can run on this git-capable worker. It does
not reconnect that runner to the managed hook.

All three hook captures emitted these exact stderr lines:

```text
pre-push: scripts/rule15-precheck.mjs absent — skipped, NOT passed
pre-push: scripts/rule25-precheck.mjs absent — skipped, NOT passed
pre-push: scripts/test-tier-manifest.mjs absent — skipped, NOT passed
pre-push: census suites and plan lint run in CI (ci.yml ci-shard and lint-plan, aggregated by ci-gate)
pre-push: scripts/head-identity-gate.mjs absent — skipped, NOT passed
pre-push: cycle-ratchet — no gate depcruise, config or scripts/cycle-ratchet.mjs, skipped (a named skip, NOT a pass)
pre-push: scripts/worker-branch-shape.mjs absent — skipped, NOT passed
pre-push: scripts/proof-resolve-precheck.mjs absent — skipped, NOT passed
```

In the first two cases stdout also contained
`ci-control-plane-precheck: OK -- checked capability snapshot freshness`.
The unavailable-sandbox case had empty stdout and this additional stderr line:

```text
pre-push: ci-control-plane-precheck — proof sandbox could not start: fixture: user namespaces unavailable: skipped, NOT passed (CI runs it)
```

No hook capture contained `census-reader-calibration:`, `census-reader-runtime:`
or `census suites NOT MEASURED`. The named CI delegation above is the observed
diagnostic; this report explicitly classifies the unstarted suites as unmeasured.
Fixture setup also warned on all three runs:

```text
node_modules lockfile mismatch: worktree <fixture>/worktree was cut from origin/main HEAD but its node_modules is symlinked from /home/node/Remudero/repos/remudero whose package.json/package-lock.json hash differs — a worker may see 'Cannot find module' or a resolved version its own diff never asked for (best-effort — see linkWorktreeNodeModules and recordCanonicalCheckoutDrift)
```

`<fixture>` denotes the three directories listed above. This warning comes from
the deliberately small fixture manifests sharing the installed dependencies;
it is retained rather than recast as a census failure or a production diagnosis.

For the pending report and generated index paths, the installed
`censusMembershipCommand(["--files"], { changedPaths: [...] })` named
`test/the-knowledge-gardener-pins-its-own-retirement-golden.test.ts`; its separate
run exited 0 with nine tests passed, zero failed and zero skipped. The explicit
path argument matters because the normal verb reads a committed diff and this
worker leaves publication to the harness. Membership also emitted `unmodelled:`
diagnostics, so its named suite is not a claim of complete census discovery.
The docs-index generator and freshness check passed. Both cheap source ratchets
exited 0; source-size reported no changed source files and warned that refreshing
`FETCH_HEAD` was denied by the worktree's read-only Git metadata. Its comparison
used the local main SHA recorded above. No baseline was raised.

Fixture teardown completed before finishing. The observer, TAP captures and
owned scratch directories were removed after their relevant identities, counts
and diagnostics were saved in this report. The dispatched checkout and shared
dependencies were preserved.

## Next action

Use CI for census qualification under the installed routing. There is no
remaining reader-calibration switch to turn on in this hook: W1-T12510 removed
the invocation itself. A request for a local census measurement must target the
standalone census runner or the author-preflight census path with an explicit
nonempty candidate diff, and record its actual selected suites and results.
Do not repeat this hook measurement expecting calibrated census coverage, or
count these successful local pushes as that coverage. This report changes no
source, gate, admission policy or runtime threshold.

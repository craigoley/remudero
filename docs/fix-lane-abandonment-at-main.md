# Fix-lane abandonment failures at origin/main

OBSERVED — Both files that failed with an abandonment message in PR #21229 passed on the December 15, 2026 `origin/main` snapshot.

## PR run on November 28, 2026

OBSERVED — GitHub Actions run `46173768848` was for PR head
`6136d19bf1f13a8c98a7bd6bdafb1a6e7cc4fe97`. Both failed test shards checked out GitHub's
PR merge commit `279fd2a8ed013d24c612aa72cc84da0b74640258`, which combined that head
with then-main `aaf57091469bbcb297ee43d0df49950b2a3253ab`.
[CI run](https://github.com/craigoley/remudero/actions/runs/46173768848)

OBSERVED — The run listed 56 jobs and four failures. The `coverage-ratchet` and `ci-gate`
logs reported the shard failures. The two failed shard logs had complete test summaries
and identified one failing `test/fix-lane/` file each.

| Failed shard | Failing file | Uninstrumented retry |
| --- | --- | --- |
| [Coverage 4/16](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098330694) | `test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts` | 7 tests, 3 failures |
| [Coverage 14/16](https://github.com/craigoley/remudero/actions/runs/46173768848/job/141098331666) | `test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts` | 10 tests, 5 failures |

OBSERVED — Both files matched `abandon` in assertion failure output on the instrumented
run and the retry. The search also checked `admission_abandoned` and `admission-abandoned`
in those failure blocks and found neither.

```text
ABANDON-MATCH: test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts abandoned — no activity in 14d (>= 14d threshold)
ABANDON-MATCH: test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts abandoned — no activity in 14d (>= 14d threshold)
```

## Main comparison on December 15, 2026

OBSERVED — The detached checkout matched the fetched `origin/main` ref. The implementation
checkout was one commit behind the tested snapshot.

```text
MAIN-SHA: b5d3f8f6123998486d88273ac353d9e60e03c62e
```

OBSERVED — Both paths existed in the detached checkout. Each ran serially with the Node
test runner, loaders and TAP reporter from CI's uninstrumented retry, using the checkout's
pinned Node `24.23.0`. The November CI run used its own pin, `24.22.3`.

```sh
NODE_V8_COVERAGE= node scripts/test-with-retry.mjs node --enable-source-maps --test-reporter=tap --test --import tsx --import ./test/setup/tmp-hygiene.ts "$file"
```

OBSERVED — The progress-judgment file reported 7 tests and 0 failures. The run-branch
file reported 10 tests and 0 failures. Each runner exited 0 and reported 1/1 files complete.

```text
MAIN-VERDICT: test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts main=PASS head=FAIL
MAIN-VERDICT: test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts main=PASS head=FAIL
```

OBSERVED — The original base and PR head have byte-identical blobs for both test files.
Both fixtures supplied fixed November 14 activity timestamps. The tested main contains
commit `40f1f4755f9a4dde63ce61b02cde97d048bcf772`, which changed both fixtures to derive
their activity timestamps from the clock. [PR #21225](https://github.com/craigoley/remudero/pull/21225)

INFERRED — By the November 28 CI run, the fixed fixture timestamps had aged past the
14-day abandonment threshold. Their replacement explains why the same files pass in
the newer snapshot.

COULDN'T-VERIFY — A separate runtime result for the November 28 base is unmeasured.
The comparison uses the historical PR run and the December 15 main reruns.

VERDICT: introduced-by-head (INFERRED). The comparison rule selects this label when
at least one abandonment-matched file fails in the PR run and passes on the measured
main snapshot. Both files meet that rule. The label describes the two measured snapshots.

RECOMMENDATION: none (INFERRED). Both affected fixtures use relative timestamps on main and both files passed the rerun.

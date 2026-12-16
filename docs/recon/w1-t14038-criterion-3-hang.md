# W1-T14038 criterion 3 hang comparison

The bounded local run and three inspected main-branch CI executions finished successfully; the reported hang did not reproduce in this checkout.

## Local reproduction

Observed on 2026-12-16 in checkout `run-W1-T16395-1797437123603`, at source
revision `22128687a34d0a33da4eb40d878bfd50e75f8980`. The branch and local
`origin/main` ref files both named that revision before editing. GitHub's main push
run `49841179629` also named it when inspected, but was still pending, so it is
not execution evidence. The requested output document was absent before editing;
its four section proofs therefore did not already pass at this base.

The test file and setup import were checked to exist before running. The selected
test's full title is:

```text
W1-T14038 criterion 3: a stopped reviewer leaves a deterministic failure terminal and completed reviews retain their verdicts
```

Exact reproduction command, from the checkout root, with a 300-second outer
wall-clock limit and the requested 120-second Node test timeout:

```sh
timeout 300s node --import tsx --import ./test/setup/tmp-hygiene.ts --test --test-timeout=120000 --test-name-pattern='criterion 3' test/review/a-reviewer-run-past-its-models-observed-duration-tail-becomes-a-withheld-verdict.test.ts
```

Python `subprocess.run` executed that argument vector in the foreground; elapsed
time was measured with `time.monotonic()` immediately around it. Node was
`v24.24.0`; `timeout` resolved to `/usr/bin/timeout`. The process started at
`2026-12-16T16:09:46Z` and returned:

```text
outer_exit_status=0
elapsed_seconds=22.243
```

It **finished on its own**, without a timeout kill or a hang. Node's default spec
reporter printed the full selected title with a pass and duration
`2804.084718ms`, followed by genuine totals:

```text
ℹ tests 1
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 22003.135555
```

The worker is sandboxed: the visible command namespace has PID 1
`codex-linux-san`, and `bwrap` is installed at `/usr/bin/bwrap`. `HOME` is redirected
to `/home/node/rmd-scratch/worker-homes/worker-home-W1-T16395-1797437123603.7fbb04cd-270d-4a8b-8e31-dc34ef67f829`,
and `TMPDIR` is `/tmp/rmd-codex-worker-lXnw7r`. The restricted shell environment is
in effect: `USER`, `LOGNAME`, `SHELL`, `CODEX_HOME`, `GH_TOKEN`, `GITHUB_TOKEN`,
`OPENAI_API_KEY`, and `ANTHROPIC_API_KEY` were absent. The production Codex launcher
in `src/lib/worker-provider.ts`, `codexExecArgs`, specifies
`shell_environment_policy.inherit="core"` and the credential exclusions. These
observations establish the worker sandbox and redirected environment; the
namespace does not expose an outer `bwrap` ancestor, so executable presence alone
is not independent proof of the outer launch mechanism.

The run also printed a GitHub read-cadence advisory and three fixture-checkout
dependency-lockfile mismatch warnings. They did not prevent completion. This is
one isolated criterion run, without instrumentation or the CI retry wrapper;
it does not establish that every concurrency or coverage configuration finishes.

## Outside the sandbox

GitHub-hosted main-branch push jobs are the comparison outside this worker's
sandbox. The readable job logs identify a Hosted Compute Agent and the
`ubuntu-26.04` runner image. Evidence was retrieved on 2026-12-16 through the
GitHub connector's run-list, job-list and decoded-job-log reads. The worker output
contract reserves shell `git`/`gh` operations for the harness, so `gh` was not
invoked. These were finite historical reads, not polling for CI completion.

The completed-run query was
`GET /repos/craigoley/remudero/actions/runs?branch=main&event=push&status=completed&per_page=100`.
Its first page covered run creation times from `13:28:28Z` through `16:04:23Z`,
including 24 CI runs. The three successful CI runs on that page were inspected
at the owning `test-slow-shard (1/8)` job. These are the runs whose inspected logs
contain the full criterion-3 title and its actual result:

| Main push run | Head SHA | Owning job | Criterion-3 result in log (UTC) | Test duration | Job/run disposition |
| --- | --- | --- | --- | --- | --- |
| [49812673786](https://github.com/craigoley/remudero/actions/runs/49812673786) | `94b2c2346bc5b45922469d6c080c2c3fe85ab28c` | [153475145312](https://github.com/craigoley/remudero/actions/runs/49812673786/job/153475145312) | `14:09:47.5305018Z`, `ok 1161` | `1531.109858ms` | Finished successfully; not timed out or cancelled |
| [49818516946](https://github.com/craigoley/remudero/actions/runs/49818516946) | `915816c20c7b60b94a3f81b8066a634476ceaa8d` | [153495041746](https://github.com/craigoley/remudero/actions/runs/49818516946/job/153495041746) | `14:31:59.9751816Z`, `ok 1161` | `863.477505ms` | Finished successfully; not timed out or cancelled |
| [49824916699](https://github.com/craigoley/remudero/actions/runs/49824916699) | `e3471d9a35c03938bfbba3eb2e22e61d7ffb8917` | [153520980430](https://github.com/craigoley/remudero/actions/runs/49824916699/job/153520980430) | `15:12:09.7623122Z`, `ok 1161` | `1340.831885ms` | Finished successfully; not timed out or cancelled |

Each owning job reports `# tests 1901`, `# pass 1901`, `# fail 0`,
`# cancelled 0`, and `test-judge: node --test run complete — 149/149 file(s)
reported`. Its file diagnostics also name the target file as completed. Thus the
positive control is an executed named test and a finished owning shard, rather
than a workflow's aggregate green status. Each log has one criterion-3 `ok` result
and no top-level `FLAKE-RETRY` marker.

Two additional sampled main push runs,
[49836503318](https://github.com/craigoley/remudero/actions/runs/49836503318) and
[49841043863](https://github.com/craigoley/remudero/actions/runs/49841043863), were
**cancelled** and returned empty job lists. There is no criterion execution log
for either in those responses; neither is counted as a test timeout or pass.
The remaining cancelled runs and older history were not exhaustively inspected.
The three target-job logs above were readable; this record makes no claim that
every main run ever executed or finished the criterion.

## Retry and owner

`package.json`'s `test:ci` invokes `scripts/test-with-retry.mjs`. Reading its
installed implementation gives two different cases:

- A first attempt that **returns nonzero**, including a Node test timeout that
  lets the child exit, can be retried once. `main` awaits `runOnce`, records
  `FLAKE-RETRY: first attempt failed`, and retries the attributed failed files
  (or the whole command if no file can be attributed). It returns the second
  attempt's code. A successful retry can therefore hide the first timeout in
  the final green status, but not erase its log/step-summary evidence.
  `TEST_RETRY=0` disables this, and `TEST_RETRY_BUDGET_SECONDS`, when supplied,
  declines a retry if the remaining budget is smaller than the first pass's
  elapsed time. With no budget supplied, the retry is allowed.
- A child that **never exits** keeps `runOnce` pending. The wrapper supplies no
  independent wall-clock watchdog around `runChild`; it cannot reach the retry
  branch while that child remains hung. A job-level cancellation does not become
  a passing retry. Node timeouts also require a responsive event loop.

The actual CI producer was traced beyond `test:ci`: `.github/workflows/ci.yml`'s
main push slow lane runs
`node scripts/test-tier-manifest.mjs --run slow --shard 1/8 --base HEAD --retry`.
The manifest's `spawnTestFiles` routes `--retry` through the same retry wrapper.
It supplies the slow-tier 180000ms test bound, `--test-force-exit`, and the stdout
drain setup. CI therefore differs from the isolated local command in both bound
and forced-exit behavior. All three inspected owning logs have complete results
and no top-level retry marker: their criterion passes show no evidence of a
first-attempt timeout recovered by this wrapper. This finding is limited to
those logs, not a claim that retries can never mask a timeout elsewhere.

Owner of any eventual hang fix: **the operator**, who must choose and assign the
fix owner once a failing execution is identified. No fix task was filed and no
source, test, workflow, hook, gate or configuration was changed for this record.

## Verdict

**INDETERMINATE** — the requested local command exited 0 in 22.243 seconds, and
criterion 3 finished in all three inspected main CI executions without wrapper
retry evidence. The reported local hang is not reproduced at the named revision,
and an exhaustive account of cancelled/older runs is missing. There is no
observed hanging execution here to attribute to the sandbox or reproduce on main;
the evidence establishes successful sampled executions in both environments,
not the location or cause of the original reported hang.

# Compare the three CI failures for W1-T16473 against its task specification

The migration-preview test timed out on three first coverage passes and recovered on all three retries.
The merged regression verifies coverage isolation. The cause of the historical timeouts remains unresolved.

## Task specification and commit identity

**W1-T16473-record-search:** The authoritative record is
`plan/tasks.d/w1-t16473-flake-incident.yaml` in the local `remudero-ops`
`origin/main` snapshot at `96e946d6e38bcd9a4ac6e6e0c8c0c69e10042ac6`.
Its acceptance requires fixing the intermittent failure with a test that
forces the failing order, and placing that regression beside the original test
in `test/plan/plan-task-migration-preview-has-no-effects.test.ts`. The named
unit-test proof is `W1-T16473 pins the cause of the intermittent failure`.
The public PR body carries both criteria. [Merged PR #22433](https://github.com/craigoley/remudero/pull/22433)

The three incident logs came from December 3, 2026 pull-request runs. The
December 16 commit `a0f6f6f5580700debe2ac898f7dc9493f0e3dccf` is the parent
of the first fix commit on `run-W1-T16473-1797386476926`. GitHub Actions lists
no pull-request runs for that starting SHA. Its main-branch CI run was
cancelled. The job logs record three different PR merge checkouts, shown below,
so the incident evidence applies to those checkouts. At the starting SHA, the
fixture still forwarded the parent's `NODE_V8_COVERAGE` when set. [Starting fixture](https://github.com/craigoley/remudero/blob/a0f6f6f5580700debe2ac898f7dc9493f0e3dccf/test/plan/plan-task-migration-preview-has-no-effects.test.ts#L38-L56),
[first fix commit](https://github.com/craigoley/remudero/commit/65ce246fa2b24519833cd04dce2037dc66e0e423),
[main CI run](https://github.com/craigoley/remudero/actions/runs/49696526196)

## Three incident logs

Each GitHub Actions `coverage-shard (1/16)` log shows Node 24.22.3 returning
`spawnSync … ETIMEDOUT` at the fixture's child launch (41:17), on the test's
first preview invocation (55:18). The fixture set a 30,000 ms child timeout
and checked `child.error` before parsing the preview or asserting its effects.
Durations below are for the named test on the first pass and on the targeted
retry. Each retry reported one test, one pass, and zero failures.

| Evidence | PR / Actions run / job | Checked-out PR merge SHA | First pass → targeted retry | Workflow outcome |
| --- | --- | --- | --- | --- |
| **CI-log-1:** | #21617 / `47078072511` / `144154660345` | `253f2ef6a7349a376c792332856443cd689a9e2d` | `ETIMEDOUT` at 30.739 s → pass at 5.233 s | Success. [Job log](https://github.com/craigoley/remudero/actions/runs/47078072511/job/144154660345) |
| **CI-log-2:** | #21557 / `47078616046` / `144156476351` | `f9e741e7e32bb9fa4e73dcab7486d929e18d45c3` | `ETIMEDOUT` at 30.797 s → pass at 5.154 s | Success. [Job log](https://github.com/craigoley/remudero/actions/runs/47078616046/job/144156476351) |
| **CI-log-3:** | #21612 / `47078672493` / `144156708411` | `2c46941523057acc3db32633ced7ed0ca04a714b` | `ETIMEDOUT` at 30.882 s → pass at 5.650 s | Shard 1 succeeded. The workflow failed, with failures in shards 8 and 14. [Job log](https://github.com/craigoley/remudero/actions/runs/47078672493/job/144156708411), [workflow](https://github.com/craigoley/remudero/actions/runs/47078672493) |

## Comparison against the specification

**cross-run-diagnosis:** The repeated symptom is a 30-second timeout of the
migration-preview child on the first coverage pass, followed by recovery on
all three targeted retries. The retry changes both coverage instrumentation
and the set of tests running. The logs identify the timeout boundary and
call site, but leave where the child spent its time and the cause of the
timeout unresolved. The third workflow's red result came with failures in
other jobs even though this test recovered. [Coverage retry configuration](https://github.com/craigoley/remudero/blob/a0f6f6f5580700debe2ac898f7dc9493f0e3dccf/.github/workflows/ci.yml#L2439-L2456)

The merged diff changes only the affected test file. The regression sits
beside the original test, sets the parent's `NODE_V8_COVERAGE` to a fixture
directory before launching the preview, and requires both a successful
preview and an empty directory afterward. That exercises the suspected
coverage inheritance and verifies the requested placement. The test never
forces the historical timeout or a particular scheduling order, so coverage
isolation is demonstrated while the historical cause and prevention of
recurrence remain unverified. [Merged diff](https://github.com/craigoley/remudero/commit/22a01cc1683ee7dc46d6da472ee7d4fdf4782e5c)

The first fix commit on the December 16 branch also failed the standalone
coverage-session-blanking check and a CI shard that ran the same scanner.
Both flagged the regression test's cleanup for deleting
`process.env.NODE_V8_COVERAGE`. The next commit blanked it during cleanup
and branch CI passed. These checks describe a defect introduced during the
fix, after the three December 3 incidents. [Standalone check](https://github.com/craigoley/remudero/actions/runs/49701147904/job/153098540397),
[CI shard](https://github.com/craigoley/remudero/actions/runs/49701147987/job/153104392518),
[passing branch CI](https://github.com/craigoley/remudero/actions/runs/49710644060)

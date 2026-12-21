# Reconcile the follow-up record of the analytics heap flake with its merged incident and mitigation

**Authoritative record** for W1-T14560 is the merged incident record in [PR #22174](https://github.com/craigoley/remudero/pull/22174). Its squash commit `7c3d1779ec0ec844b2eaa67de5bf8f04851d56fb` is reachable from this checkout and carries the `Remudero-Task: W1-T14560` trailer. [MASTER-PLAN.md](../../MASTER-PLAN.md) indexes it under R127. The task has no entry in `plan/tasks.yaml` or its shards at this checkout.

Verdict: same-incident — W1-T14560 adds a direct reproduction of the coverage-induced heap exhaustion addressed by W1-T13057.

Both regressions live in [test/analytics-route.test.ts](../../test/analytics-route.test.ts).

- `W1-T13057 pins the cause of the intermittent failure` verifies that the child succeeds while its parent has `NODE_V8_COVERAGE` set. [PR #20451](https://github.com/craigoley/remudero/pull/20451) introduced the explicit coverage isolation, and [PR #20459](https://github.com/craigoley/remudero/pull/20459) added this regression. Today `runAnalyticsHeapChild(false)` uses the default `inheritCoverage = false`, setting the child's `NODE_V8_COVERAGE` entry to `undefined` so Node skips reinjecting the parent's value.
- `W1-T14560 pins the cause of the intermittent failure` runs the same streaming fold twice with `--max-old-space-size=192`. The inherited-coverage run must exit unsuccessfully with `JavaScript heap out of memory` even though the test does not retain the corpus. With coverage isolated, the same fold must succeed at the same cap, while the parent keeps its coverage setting.

The OOM assertion depends on the Node/V8 version and build. V8's coverage bookkeeping and heap layout affect whether the instrumented workload crosses the 192 MiB old-space limit, and the test also requires specific V8 diagnostic text on stderr. More physical RAM in the host does not raise the explicit limit. Architecture or runtime build differences can still affect heap use, and a host-level kill or timeout does not satisfy the assertion.

On Node 24.24.0 with V8 13.6.233.17-node.66 (x64), the first local run passed the mitigation test and hit the 30-second timeout in the inherited-coverage child. An immediate rerun passed both tests. The timeout is a separate condition the test checks before matching the OOM message.

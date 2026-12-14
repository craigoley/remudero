# Intermittent assembled-serve HTTP events delivery failure

The historical CI failure was an ETag assertion after SSE delivery. Whether the
assembled HTTP test still flakes at the current checkout is undetermined.

## Reproduction attempt

The test is `a ledger row reaches an events subscriber of the assembled serve
over real HTTP`. It starts the assembled server on `127.0.0.1` with a real
read-model worker on a 20 ms tick, subscribes to `read-model`, appends to the
fixture ledger, waits for a changed `body` event and refetches the view.
[Test and wait conditions](../../test/serve-view-events.test.ts#L103-L139)

On 2026-12-13, the worker checkout at
`6fa3dbed8fe3ec292e4d3d1f86893775a1052208` ran Node v24.23.0 on Debian 12
Linux x86-64. A scoped TAP launch was blocked by the sandbox's loopback policy
and the request to run the test with loopback access was rejected. There were
zero completed local HTTP runs and thus no measured local HTTP failure rate.

Use this command on a runner with loopback access to repeat the isolated run.

```sh
node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts \
  --test-name-pattern='^a ledger row reaches an events subscriber of the assembled serve over real HTTP$' \
  test/serve-view-events.test.ts
```

| Evidence | Outcome |
| --- | --- |
| [GitHub Actions coverage shard on 2026-11-03](https://github.com/craigoley/remudero/actions/runs/41704552155/job/126156513866) | 1 failure in 2 attempts. The original run reached the ETag assertion and showed two different tags. The isolated retry passed. |
| [W1-T12032 incident evidence](../../plan/tasks.d/w1-t12032-flake-incident.yaml) | 4 first-attempt failures across 3 PRs, with 4 successful retries. The log above is one of those observations. |
| [Repair PR #16736](https://github.com/craigoley/remudero/pull/16736) | The repair author recorded 1 failure in 4 Mac runs before the change and 0 failures in 6 runs with it. |

## Suspected cause and evidence

After sending the worker's body event, the server can see a source become stale
before the client's GET. GET re-judges freshness at request time. The ETag hashes
the stale bit along with the version and data, so the same body data can have a
different tag at refetch. SSE re-judges on a separate one-second sweep. When the
stale state persists to the sweep, it announces the new tag in a `judge` frame.
[GET freshness](../../src/lib/views.ts#L352-L368) ·
[ETag inputs](../../src/lib/views.ts#L125-L129) ·
[SSE sweep](../../src/lib/view-events.ts#L242-L276)

The old assertion required the refetched tag to equal the tag of the first
matching body frame. The original CI log shows that exact assertion failing, so
delivery had already reached the subscriber. #16736 changed the test to wait
for a frame carrying the refetched tag. #20281 added a regression check that
forces the body frame, GET tag and later judge frame into that order.
[Assertion change](https://github.com/craigoley/remudero/pull/16736/files) ·
[Regression check](https://github.com/craigoley/remudero/pull/20281/files)

## Falsifying check

If the historical ordering alone still breaks the current assertion, giving
the test helper a fresh body frame followed by the stale tag from GET and then
a matching judge frame should fail. In a local replay with those frames, the
pre-#16736 equality assertion threw `ERR_ASSERTION`, while the current helper
resolved to the later judge frame. The existing W1-T12032 regression test also
completed with `# tests 1`, `# pass 1` and `# fail 0`. These checks exercise the
assertion. The real worker, HTTP stream and sweep still need a completed run
together to measure current delivery.
[Regression test](../../test/serve-view-events.test.ts#L141-L149)

**Verdict:** Undetermined for a failure on the current checkout. The historical
ETag ordering failure is confirmed by the CI log and addressed by #16736. The
current assertion handles the same ordering when the matching frame arrives
within its wait. A current failure could instead occur while waiting for the
first worker body, the changed body frame or the refetch tag. The blocked
local run supplies no evidence about which stage, if any, still fails.

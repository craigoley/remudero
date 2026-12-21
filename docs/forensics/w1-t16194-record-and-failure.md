# W1-T16194 task criteria and original failure evidence

The filed criteria and the source worker's timeout report were recovered. The
raw December 5 failure output is still missing, so its cause remains unresolved.

## W1-T16194 intended criteria

The authoritative record is the `craigoley/remudero-ops` task shard
`plan/tasks.d/W1-T16194-investigate-and-attribute-the-reproducible-timeout-in-test-check-proof-e.yaml`.
Ops identifies its `plan/` as the fleet task-contract catalog. The filing commit
is `b81108fa0b9e138096b29f8ec822595478d82dc3` and its shard blob is
`84e557a4a44fc648de88e3abdc6e549676c5005c`. The only subsequent change in
the shard's history, `cb20f4415b03550db3799b93e5f1fe6137dbd72f`, updated its
status. The acceptance block below is verbatim from the filed blob. All five
claim and proof pairs also appear in the implementation PR, merged on
December 16, 2026 at 12:44:01 UTC.
[Filed task shard](https://github.com/craigoley/remudero-ops/blob/b81108fa0b9e138096b29f8ec822595478d82dc3/plan/tasks.d/W1-T16194-investigate-and-attribute-the-reproducible-timeout-in-test-check-proof-e.yaml),
[implementation PR #22501](https://github.com/craigoley/remudero/pull/22501).

```yaml
  acceptance:
    - claim: "The findings file records a reproduction log with the exact command, the head sha, and the elapsed milliseconds of each standalone and loaded run"
      proof: "grep: REPRODUCTION-LOG in docs/forensics/check-proof-executor-parity-timeout.md"
    - claim: "The findings state the count of timed-out runs out of total runs, so the reproducibility of the timeout is measured rather than asserted"
      proof: "grep: TIMED-OUT-RATE in docs/forensics/check-proof-executor-parity-timeout.md"
    - claim: "The findings compare the literal 60_000 bound in the baseline test against the live proofTimeoutMs policy value and say which one each timed-out spawn hit"
      proof: "grep: proofTimeoutMs-COMPARISON in docs/forensics/check-proof-executor-parity-timeout.md"
    - claim: "The findings give a measured verdict on NODE_TEST_CONTEXT inheritance, confirmed or refuted by a run with the variable unset"
      proof: "grep: NODE_TEST_CONTEXT-VERDICT in docs/forensics/check-proof-executor-parity-timeout.md"
    - claim: "The findings name exactly one root cause from the closed set and cite its evidence line"
      proof: "grep: ROOT-CAUSE-CLASS in docs/forensics/check-proof-executor-parity-timeout.md"
```

## W1-T16194 original failure evidence

The December 18 host backup (`state-backup.2026-12-18T04-18-14-063Z`)
retains the source worker's implementation transcript at
`transcripts/W1-T16099/W1-T16099-1796489914993.implement.md` (SHA-256
`083b0641e21434f257ca2a9d5d0c16344c5b8d7ce2f7b4a2de8b841109f053ca`).
The transcript identifies run `W1-T16099-1796489914993` and records
`c9ab28d8c0215fd2ee812a5ebae735ec3b993e68` in its header. That revision is
the direct parent of the pushed task commit
`4d089785a0c4ff3d5e0d4f2369f9be3a8ec7b28e`. The backup's
`ledger.2026-12-05T22-23-45-264Z.ndjson.gz` links the worker report to that
pushed head and PR #21774 in its `report.followups` row at
`2026-12-05T18:59:25.588Z`. These Git revisions establish run and PR
provenance. The retained report does not pin the exact checkout used for each
local test invocation. [Pushed commit](https://github.com/craigoley/remudero/commit/4d089785a0c4ff3d5e0d4f2369f9be3a8ec7b28e),
[source PR #21774](https://github.com/craigoley/remudero/pull/21774),
[ratification PR #3265](https://github.com/craigoley/remudero-ops/pull/3265).

The worker's original account says the following (transcript line 24).

> Census selection: 725 passed, 4 failed—three disk/index mismatches pending harness staging, plus an existing 60-second executor timeout reproduced in isolation. Fixture signatures showed no growth. Temporary artifacts were cleaned.

The transcript also names `test/check-proof-executor-parity.test.ts` in
its research follow-up and reports that the executor check timed out again
in isolation. These are the worker's observations. The retained transcript
has a tool-output truncation marker, and the raw failure output and exact
local command could not be recovered from the sources checked.

- The December 18 backup inventory contained 597 files directly under
  `runs/`, including the later W1-T16194 tail. It contained no tail named
  for the source W1-T16099 run. The seven compressed ledger slices dated
  December 5 were searched by source run ID. The archived follow-up row at
  the filing's timestamp and the matching approval log preserve the handoff
  to the plan filing. The live host state was outside this worker's access.
- The bodies and returned discussion entries for PRs #21774, #3265 and #22501
  supplied filing and implementation provenance. They did not provide the raw
  local failure output. The hosted CI run for the exact pushed head recorded
  `phase: completed` for the parity test file in slow shard 6/6. The shard's
  final TAP counters were `# tests 2249` and `# fail 0`. The run's returned
  artifact listing contained only `ci-dependency-evidence-47556917218-1`.
  [CI run 47556917218](https://github.com/craigoley/remudero/actions/runs/47556917218),
  [attempt 1, slow shard 6/6](https://github.com/craigoley/remudero/actions/runs/47556917218/job/145789250696).

### December 16 reproduction

The later W1-T16194 investigation (`W1-T16194-1797421928149`) measured
revision `0c6054132a0879b6696b38eec78e78da08c49933`. It recorded two
timeouts in six runs, both under synthetic load. Its E1 line reads verbatim.

```text
E1: L2 baseline proof spawn: timeout=60000, elapsed_ms=60293, code=ETIMEDOUT, status=null, signal=SIGKILL, final_summary=absent, parent_NODE_TEST_CONTEXT=absent, child_NODE_TEST_CONTEXT=absent.
```

E2 records the same fixture completing in 94,470 ms under the 180,000 ms
policy bound. Those observations support `literal-bound-below-policy`
for the December 16 experiment. The original December 5 failure's process
exit, signal, and raw signature remain unverified, so its attribution remains
unresolved. [Reproduction log at its published revision](https://github.com/craigoley/remudero/blob/57b91a16fe87dff87cff89f9b0afaca4204593eb/docs/forensics/check-proof-executor-parity-timeout.md#reproduction-log).

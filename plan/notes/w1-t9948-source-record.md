# W1-T9948 recovered source record

^source-record: craigoley/remudero-ops
path: plan/tasks.d/W1-T9948-the-code-time-to-merge-flow-stage-recovers.yaml
revision: 1f6ede446716124f7f00c2d27bddd9235c9ea5de

title: THE CODE PR time_to_merge STAGE SLOWED — p50 300.4 min against a 42.6 min baseline over the last 24 h

moved_from: remudero@1697ab4947d3d59de8b7bbf92a401ae14f373cc8

## Acceptance criteria

The source record's claim and proof, reproduced verbatim:

```text
claim: the code time_to_merge stage returns under 2x its baseline p50
proof: grep: test("the code time_to_merge stage recovers" in test/the-code-time-to-merge-flow-stage-recovers.test.ts
```

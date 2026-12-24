## 2026-12-21T00:00:00.000Z — RULING: W1-T13635 superseded by W1-T13607 (W1-T13635)
- Agent-ruled, plan-only: this record changes no code, test, lint rule or task shard.
- Ruling: W1-T13635 is superseded by W1-T13607 (merged). Its two acceptance proofs read a recorded disposition: both pass at origin/main because W1-T13607 already fixed the general case. The open PR for W1-T13635 is to be closed as superseded, not repaired. Closing that PR is a PR action outside plan/ and is not performed by this file.
- Evidence (harvest report, not re-run in this checkout):
  - The harvest reports both acceptance proofs of W1-T13635 pass at origin/main.
  - W1-T13607 merged as commit 231d730b3b (PR #21815, "feat: the flow gardener's costliest unowned blocker").
  - The merged general-case test test/sweep/flow-awaiting-ci-checks-pending-12m-60m-ceiling.test.ts is present on this checkout.
  - No W1-T13635 shard exists in this checkout, so this ruling records the supersession instead of retiring a shard.
- Judge: record — the supersession is checkable by the named test file and the merged commit; the ruling changes no executable surface.
- Rollback: delete this file. No other state changes with it.

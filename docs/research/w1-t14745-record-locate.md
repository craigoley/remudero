# Review-reuse follow-up (W1-T14745)

The pinned catalog commit is `7fd4c0510a990f2781caf51ea05feae69a1e7327`. [Catalog record](https://github.com/craigoley/remudero-ops/blob/7fd4c0510a990f2781caf51ea05feae69a1e7327/plan/tasks.d/W1-T14745-a-review-reuses-ci-proof-passes-under-an-audit.yaml)

| Field | Value |
| --- | --- |
| ID | `W1-T14745` |
| Slug | `a-review-reuses-ci-proof-passes-under-an-audit` |
| Catalog status | `merged` |

## Title

A review counts a proof's hosted PASS from CI's authenticated proof-discrimination record at the exact head instead of executing it on the host, while a self-healing audit still executes a share of reused proofs that is derived from the recorded agreement and returns to every proof after any disagreement; hosted FAIL, stale or missing outcomes and executor-touching diffs are still executed on the host

## Acceptance criteria

```yaml
  acceptance:
    - claim: "Given an eligible proof-discrimination record whose outcome for a proof is pass, with an audit state that does not select it, the review's criterion verdict for that proof is a pass with a reuse marker naming the hosted run and job, and the host executor is not called for it; on origin/main the host executor runs it"
      proof: "grep: W1-T14745 criterion 1 in test/review/a-review-reuses-ci-proof-passes-under-an-audit.test.ts"
    - claim: "A proof whose hosted outcome is fail, executed_stale or absent, a record that is ineligible (no run at this head, executor or workflow digest mismatch, diff touching the executor), and every proof of an executor-touching diff are executed on the host exactly as on origin/main"
      proof: "grep: W1-T14745 criterion 2 in test/review/a-review-reuses-ci-proof-passes-under-an-audit.test.ts"
    - claim: "The audit share is derived from the recorded agreement (it starts at every proof with no history and falls as agreements accumulate); an audited proof whose host outcome disagrees with the hosted outcome uses the host outcome for the verdict, writes a proof_reuse.disagreement ledger row, and resets the share to every proof"
      proof: "grep: W1-T14745 criterion 3 in test/review/a-review-reuses-ci-proof-passes-under-an-audit.test.ts"
    - claim: "invariant:reuse-never-passes-what-the-host-would-fail — no reused outcome is ever a FAIL turned PASS: a hosted pass is the only outcome reused, and the review.proof_reuse_shadow row keeps being written with the reused and audited proofs named"
      proof: "grep: W1-T14745 criterion 4 in test/review/a-review-reuses-ci-proof-passes-under-an-audit.test.ts"
```

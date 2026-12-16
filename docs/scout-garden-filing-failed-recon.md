# Scout filing failures in the symptom census

The scheduled scout’s own `scout.garden_filing_failed` rows are excluded from its symptom census.

## plan/tasks.d citation search

At `52c318c7a3`, `rg -n --hidden --no-ignore -F 'scout.garden_filing_failed' plan/tasks.d`
found one literal mention. W1-T12550’s rationale describes a historical worktree-cleanup
failure that also produced one scout row. No shard uses the literal as its scout symptom
`origin`. An `origin` search in the same directory found the four sibling records:
`gate.garden_filing_failed` (W1-T9271), `test.garden_filing_failed` (W1-T9269),
`redesign.garden_filing_failed` (W1-T12439), and `knowledge.garden_filing_failed`
(W1-T12445). [Historical mention](../plan/tasks.d/W1-T12550-garden-worktree-cleanup-treats-is-not-a-working-tree-as-already-removed.yaml#L36)

## scoutWrote exclusion verdict

1. The scheduler generates a UUID for each pass. For `scout`, the child launcher sets
   `REMUDERO_GARDENER_ORIGIN` with `gardenerOriginEnv("scout", passId)`.
   [Pass ID](../src/lib/garden-registry.ts#L543) · [Child environment](../src/lib/garden-registry.ts#L876)
2. The scout spec supplies `name: "scout"`. The shared filing catch logs
   `scout.garden_filing_failed` for errors that reach the filing-failure branch.
   The child’s logger passes the row to `appendLedger`, which calls
   `appendLedgerWhole`. That writer stamps `gardener_origin` from
   `readGardenerOrigin()`, which decodes the child’s environment as a linked
   origin with `name: "scout"`.
   [Spec](../src/lib/scout-gardener.ts#L661) · [Catch](../src/lib/gardener.ts#L1796) · [Logger](../src/run-task.ts#L28825) · [Ledger stamp](../src/lib/ledger.ts#L403) · [Environment reader](../src/lib/worker-containment.ts#L35)
3. `scoutWrote` matches `gardener_origin.name === "scout"`. `scoutSymptoms` skips
   the row before incrementing either half of the recurrence window. This verdict
   covers the scheduled path. A direct `rmd garden run scout` without the launcher’s
   origin value produces an untagged row that can pass this filter.
   [Census filter](../src/lib/scout-gardener.ts#L375)

W1-T13285 covers the related refusal-row problem. Its record is marked retired and
superseded by W1-T13428, whose origin filter also accounts for the exclusion above.
The filing-failure verdict follows from the current write and read paths independently
of W1-T13285. [Refusal-row record](../plan/tasks.d/W1-T13285-the-scouts-refusal-row-keeps-its-own-step-and-task.yaml#L17)

## chosen next action

File a plan-only shard to key census eligibility to the step’s owner. The scheduled
scout owns this filing failure and emits the row, but the writer filter excludes it
before counting. The shard should require that the scout’s own filing failures can
count while its `scout.record_refused` rows remain excluded.

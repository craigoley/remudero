# Scout filing failure ledger emitter

The single emitter of `scout.garden_filing_failed` is the shared gardener pass’s filing catch in [`src/lib/gardener.ts:1781`](../../src/lib/gardener.ts#L1781).

At [`src/lib/gardener.ts:1796`](../../src/lib/gardener.ts#L1796), `gardenPassBody` calls `deps.log` with the composed step `${spec.name}.garden_filing_failed` for filing failures that reach that call. A repeat landing refusal selects `${spec.name}.landing_repeat_skipped`. Mint timeouts take an earlier return at line 1783.

The `case "scout"` route in [`src/run-task.ts:28391`](../../src/run-task.ts#L28391) passes `scoutGardenSpec` and the scout dependencies to `gardenPass`. The spec supplies `name: "scout"` in [`src/lib/scout-gardener.ts:661`](../../src/lib/scout-gardener.ts#L661). `gardenPass` invokes `runGardenAsync` at [`src/run-task.ts:28251`](../../src/run-task.ts#L28251), which reaches the shared body through `gardenPassSteps` in [`src/lib/gardener.ts:1503`](../../src/lib/gardener.ts#L1503).

The step is composed by a template literal from `spec.name`, so a literal search for `scout.garden_filing_failed` finds no source file under `src/`. Searching for `garden_filing_failed` finds the emitting call and these other references:

- [`src/lib/gardener.ts:1416`](../../src/lib/gardener.ts#L1416) describes the rows in escalation text, and [`src/run-task.ts:28699`](../../src/run-task.ts#L28699) cites a gate failure in a comment.
- [`src/lib/stuck-state-gardener.ts:151–152`](../../src/lib/stuck-state-gardener.ts#L151-L152) parses the suffix, and [line 720](../../src/lib/stuck-state-gardener.ts#L720) includes the composed names in the ledger read set.
- [`src/lib/gardener-overseer.ts:59`](../../src/lib/gardener-overseer.ts#L59) matches the step, and [line 76](../../src/lib/gardener-overseer.ts#L76) classifies it. [`src/lib/issue-revalidation-garden.ts:68`](../../src/lib/issue-revalidation-garden.ts#L68) uses the ci-friction variant as an example in the ledger-step parser’s comment. These references consume or describe rows already emitted by the shared pass.

The emitter is shared across gardener names. Any name in `GARDEN_NAMES` ([`src/run-task.ts:529`](../../src/run-task.ts#L529)) can serve as the prefix when its spec runs through the shared filing catch. `GARDEN_NAMES` defines the branch-name pattern. Some routes, such as `machine-judge` at [`src/run-task.ts:28622`](../../src/run-task.ts#L28622), have their own pass and failure step.

The step and run ID carry the gardener name. `gardenRunCommand` supplies the logger that calls `appendLedger` at [`src/run-task.ts:28824–28826`](../../src/run-task.ts#L28824-L28826). The catch supplies an attempt count, reason, retry delay and optional refusal fields, with no source file or line field. That is why the sibling records [W1-T9269](../../plan/tasks.d/W1-T9269-scout-test-garden-filing-failed.yaml) and [W1-T9271](../../plan/tasks.d/W1-T9271-scout-gate-garden-filing-failed.yaml) say the rows name no file of their own.

The choice of remedy belongs to the operator, with no fix proposed

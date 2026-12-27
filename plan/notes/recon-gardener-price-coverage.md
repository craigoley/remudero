# Recon W1-T14471: does gardener spend still count cost-free decision rows?

Read at `origin/main` `1216fd7de5` on 2026-12-27.

## Verdict

**Yes.** A `risk_judge.decision` row with no cost can still enter the unpriced-evidence counts.

The path, all in `src/lib/gardener-spend.ts` unless named:

- `spendRoleOf` (`src/lib/spend-rows.ts`) returns `produced` for `risk_judge.decision`, `risk_judge.recorded` and
  `risk_judge.stop_checked` from the step name alone. It does not look for a cost.
- `captureGardenerSpendSource` keeps every `produced` row. Its `cost` is `spendAmountUsd(row)`, which may be `undefined`.
- The `add` function of `costAccumulator` counts such a row as `unlinked` when it has no usable gardener pass, and as
  `unpriced` when it is linked to a pass and `cost` is `undefined`.
- `foldGardenerSpend` gives a garden a total only when `unlinked` and that garden's `unpriced` are both zero.

So one such row in the window can turn a complete total into `null`. An unlinked row withholds the total of every
repository garden. The counts are published only when the capture is `correlated` (at least one row in it carries a
gardener origin).

`workerCalls.priceCoverage` is **not** affected. `callAccumulator` builds it from `worker.assignment` and
`worker.attempt` rows only.

### Which producers write the row without a cost

| Producer | When the row has no cost |
|---|---|
| `judgeMachineShard` (`src/lib/machine-filing-judge.ts`) | Always. The row carries no cost field. |
| `runRiskJudge` (`src/lib/risk-judge.ts`) | When `deps.spend?.total()` is `undefined`: no collector, or no spawn returned a result. |
| The handed-off head judgment (`src/lib/sweep.ts`, `risk_judge.recorded`) | When the `runRiskJudge` row it copies has none. |
| `settleRiskStop` (`src/lib/risk-stop-check.ts`, `risk_judge.stop_checked`) | Not seen: it always sets `cost_usd`. |

The first producer can be linked to a gardener pass. A child spawned by `childGardenPassSpawn`
(`src/lib/garden-registry.ts`) gets the gardener origin in its environment, the ledger append stamps it on each row, and the `efficiency` garden files
through `machineSplitChildJudge`, which calls `judgeMachineShard`. That judge's money is recorded separately on
`machine_judge.attempt_spend`, so its `risk_judge.decision` row then adds an `unpriced` receipt for a call that already
has its own receipt.

## Evidence

### Probe of the fold

`foldGardenerSpend` was fed in-memory receipts: one completed pass, one `implement.done` priced at 2, and then one
cost-free `risk_judge.decision`.

| Case | state | totalUsd | pricedSubtotalUsd | unpriced | unlinked |
|---|---|---|---|---|---|
| Control, no decision row | complete | 2 | 2 | 0 | 0 |
| Linked decision row | partial | null | 2 | 1 | 0 |
| Unlinked decision row | partial | null | 2 | 0 | 1 |

### Owner sweep

**No open branch or public plan task covers this.**

- `plan/tasks.d/W1-T10668-outer-fallback-terminal-receipts.yaml` names the `risk_judge.decision` evidence-role issue
  only to leave it unchanged.
- W1-T10160 (`plan/tasks.d/W1-T10160-machine-filing-judge-monetary-producer-evidence.yaml`, merged) is about the
  machine judge's own monetary receipt, not about excluding the decision row.
- W1-T14631 (`2e4be87c63`) added `NON_CALL_MODEL_STEPS`. No `risk_judge.*` step is in it, and `SPEND_STEP_ROLES` is read
  first.
- All 185 branch heads from `git ls-remote --heads origin` were fetched and compared with their merge base. None changes
  `src/lib/gardener-spend.ts`. Five change `src/lib/spend-rows.ts`: three `run-W1-T19*` heads add the
  `risk_judge.recorded` and `.stop_checked` entries that `main` already has, and two `preserved/*` heads add cash
  accounting to `spendAmountUsd`. None stops a cost-free decision row being counted.

## Limits

- The open pull request list was not read from GitHub. The branch-head sweep does not cover a pull request from a fork.
- The private ops catalog was not searched for an owner.
- The live ledger was not read, so how often these rows occur is unmeasured.
- The probe exercised the fold, not `captureGardenerSpendSource` against a ledger file.

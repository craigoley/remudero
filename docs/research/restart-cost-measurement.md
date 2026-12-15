# How restart cost is measured

The deploy judge adds the dispatch pause to the verdict gap, and the cycle row adds the age of abandoned work.

Both calculations read the same `verdict_gap_ms`. It measures the time from the last `review.posted`
before the freshness exit to the first `review.posted` after the successor boots.

| Freshness restart | Dispatch pause used by the judge | Deploy judge cost per cycle | Stored `daemon.restart_cycle.restart_cost_ms` |
| --- | --- | --- | --- |
| Handed off (`handed_off: true`) | `yield_to_first_tick_ms`, from the predecessor's yield to the promoted successor's first loop tick | Verdict gap + dispatch pause | Verdict gap + gave-up age |
| Cold (`handed_off: false`) | `started_at` minus `exit_at`, from the freshness exit to the successor's boot | Verdict gap + dispatch pause | Verdict gap + gave-up age |

## Deploy judge

The daemon supplies `daemon.restart_cycle` rows to `measuredRestarts` in `deploy-judge.ts`. That
function extracts the dispatch pause and verdict gap, and `deriveRestartBounds` adds them for each
complete cycle. Gave-up age is outside this calculation. The judge takes the median of up to 20
recent complete cycles of the kind expected for the next restart, as determined by whether handoff
is enabled. When measured evidence qualifies, it reports the rounded median as
`restart_bounds.restart_cost_ms`. [Deploy judge](../../src/lib/deploy-judge.ts)

## Cycle row and gardener

`restartCycleRow` computes the verdict gap plus `gave_up_age_ms`, the summed ages of reviews and fix
rounds abandoned during the drain. The daemon logs the result in `daemon.restart_cycle`. For both
kinds of restart, the stored `restart_cost_ms` excludes the dispatch pause and is `null` if either
part of the sum is unknown.
[Cycle row producer](../../src/lib/restart-cycle.ts)

`restartTuneEvidence` in `config-gardener.ts` reads the stored `restart_cost_ms` and pools eligible
handed-off and cold rows when taking the median for policy tuning. A tuning candidate reports that
value as `median_restart_cost_ms`. [Config gardener](../../src/lib/config-gardener.ts)

- The row test pins the sum of the verdict gap and gave-up age, including `null` for missing parts.
  [one-row-for-each-restart-cycle-states-what-the-restart-cost.test.ts](../../test/daemon/one-row-for-each-restart-cycle-states-what-the-restart-cost.test.ts)
- The gardener test exercises the stored cost field and the resulting median.
  [a-gardener-proposes-a-restart-limit-or-horizon-from-cycle-costs.test.ts](../../test/gardeners/a-gardener-proposes-a-restart-limit-or-horizon-from-cycle-costs.test.ts)

## The operator's open question

When pricing a freshness restart for policy decisions, should the verdict gap be paired with the
dispatch pause or with the age of abandoned work?

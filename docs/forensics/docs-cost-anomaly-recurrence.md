# Docs cost anomaly recurrence

Docs-class cost anomalies recur: four distinct runs produced six findings in the
seven-day window. This is an observation report; it supports further sampling,
not a threshold change or a common-cause repair.

## Seven-day docs cohort

Measured UTC interval: **2026-12-20T18:27:44.869Z inclusive to
2026-12-27T18:27:44.869Z exclusive**. Repository interpretation is pinned to
`7051614e7959ac72f81d3c91ae5ea9b8b2577b4f` (equal to the local `origin/main`,
behind-count zero when measured; no claim of live remote freshness).

The authorized staged core-ledger extraction and its coverage receipt were read
without modifying or publishing them. Independent JSON parsing counted **2,192
rows: 1,176 run.start, 969 verdict, 47 cost.anomaly**, matching the receipt.
Every staged row is within the interval. The receipt attests to one live source,
zero plain archives and 247 gzip archives read, with zero unread archives.
Source archives were not independently reopened; completeness is conditional on
that extraction receipt. No parse failure or discrepancy with its row counts was
observed. Earliest selected row is 2026-12-20T18:38:55.999Z; newest is
2026-12-27T18:26:44.091Z, **60.778 seconds before the end**. These are selected-step
bounds, not proof of continuous activity. Nothing establishes recurrence outside
this interval, and no later live ledger was consulted.

Positive control using the same parsed corpus: the anomaly-class tally is
**src 22, plan-lint 19, docs 6**, summing to all 47 anomaly rows. This proves
visibility of the selected records, not independent archive completeness.

Cohort construction uses the first run.start per run ID, its `task_class`, and
the first verdict for that ID, following `gatherRuns` in
[src/lib/retro.ts](../../src/lib/retro.ts). Starts and verdicts must both be
available in the staged interval. The installed fold and detector exclusions
produce:

| Measurement | Unique runs |
| --- | ---: |
| Docs starts | 113 |
| Joined settled verdicts | 112 |
| No in-window verdict (incomplete) | 1 |
| Settled but never-worked, excluded | 10 |
| Remaining settled but unpriced, excluded | 0 |
| Eligible priced docs runs | **102** |

The eligible prices comprise 101 positive values and one explicit zero; zero is
not treated as missing. There are 45 Codex, 51 Claude, three cash, and three
provider-unspecified verdicts with numeric costs. Codex uses notional prices;
others follow the installed verdict cost fold. These analytics are neither
invoices nor a billed-spend total. Never-worked means a backfilled verdict or a
stage in the installed thrown-run stage set, per
[src/lib/never-worked.ts](../../src/lib/never-worked.ts).

Finding selection is independent of the start cohort: select every in-window
cost.anomaly with its **own** `task_class = docs`, then deduplicate by run ID.
Do not require an in-window start to count a finding from an earlier start.
There are **six rows, four distinct runs**, all four also joining to the eligible
cohort here; no docs finding lacks an in-window start. Two runs each have two
identical cost/median/sample reports. Thus four of the 102 eligible runs have
recorded findings (3.92%); this is a descriptive intersection, not a replay of
each detector sweep or an unbiased anomaly incidence estimate.

The installed [detector](../../src/lib/cost-anomaly.ts) requires at least **five**
settled, priced, worked samples per class; it flags cost strictly greater than
median times **eight**, per [policy](../../plan/policy.yaml). It rounds recorded
costs and medians to cents. Current findings carry sample sizes 5, 8, 13 and 30,
all meeting that floor. The seven-day 102-run cohort is not any individual
sweep's sample: retained ledger scope and timing differ. A zero in an
under-sampled or incompletely covered window would be inconclusive; this window
has positive findings and therefore cannot support zero-finding closure.

## Recurrence disposition

**Recurrence observed; retain observation status, with no detector build or
threshold adjustment.** The historical comparison is the three examples in the
[October incident record](../../plan/feedback/incident-3e619f454dd66a65.yaml),
first seen October 14, 2026. Its 22 events are not a deduplicated run count and
are not comparable to the four-run count above. Each table entry identifies one
run by its public task or PR reference. Ratios below are cost divided by the
recorded, rounded median; the recorded multiplier is eight, not the ratio.

| Period / run reference | Cost USD | Median USD | Approximate ratio | Sample size |
| --- | ---: | ---: | ---: | ---: |
| Historical W1-T4347 | 1.44 | 0.12 | 12.00 | 5 |
| Historical W1-T4464 | 1.71 | 0.19 | 9.00 | 5 |
| Historical W1-T8445 | 2.49 | 0.12 | 20.75 | 13 |
| Dec 23 [PR #23517](https://github.com/craigoley/remudero/pull/23517) | 2.22 | 0.26 | 8.54 | 30 |
| Dec 26 [PR #24295](https://github.com/craigoley/remudero/pull/24295) | 9.77 | 0.30 | 32.57 | 5 |
| Dec 26 [PR #24366](https://github.com/craigoley/remudero/pull/24366) | 3.45 | 0.37 | 9.32 | 8 |
| Dec 26 [PR #24426](https://github.com/craigoley/remudero/pull/24426) | 3.47 | 0.35 | 9.91 | 13 |

Current first finding times are respectively December 23 19:25:59.560Z,
December 26 09:14:49.121Z, 13:52:40.719Z and 16:54:14.095Z.
Both periods show costs exceeding the class baseline, including findings at the
minimum sample size. The current maximum ratio is larger than the three
historical examples; this alone establishes neither worsening fleet costs nor
an appropriate replacement multiplier.

Observed context: all four current runs end handed_off / pr_open_yield; that
records a handoff, not a verified merge. Three have start type recon and mount
class docs. PR #24295 has start type diagnose and mount class src while its task
class remains docs. Classification and mount therefore describe different
surfaces; replacing the task class with mount class would lose a real finding.
Recorded worker durations span about 202–593 seconds. These are possible
stratification variables, not demonstrated cost causes. The staged steps do not
contain worker traces, retries, tool calls, invoice reconciliation or comparable
historical context. Repeat anomaly rows can inflate event totals; the production
status-board documentation describes concurrent reporting as possible, but these
rows do not establish that mechanism for these two cases. No common root cause
is established and the individual handoff dispositions remain unchanged.

Before any threshold decision, collect a further **seven complete UTC days** of
priced docs-run observations with the same extraction coverage controls. Target
at least **30 additional eligible runs**, including at least five observations
in each represented type/mount stratum before interpreting its median; extend
the interval if these targets are not met. Thirty is an observation target, not
a proposed detector setting or a statistical-power claim. Retain every run's
start class, type, mount, price basis, terminal outcome, detector sample size,
median, cost and deduplicated finding status; capture retries, worker activity
and task scope through authorized evidence for each flagged run and matched
unflagged runs. Compare actual and candidate threshold outcomes on that priced
cohort before proposing any change. If costs segregate by price basis, mount or
task scope rather than one shared mechanism, reject a single class-wide cause
and preserve separate explanations. Missing coverage or insufficient stratum
samples leaves that comparison inconclusive. This report requests observation;
it does not schedule collection or change runtime behavior.

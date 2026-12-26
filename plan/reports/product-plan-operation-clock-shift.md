# Diagnose the shifted-clock failure in product plan operation tests

The reproduced historical failure is a parent/child clock-preload mismatch. The
planner writes its proposal before the shifted operation's request time, so the
reader correctly excludes it. This failure does not reproduce in the selected
tests at the current checkout. No runtime or test fix is proposed here.

## Measurement boundary

Measured on Linux, Node v24.24.0, on 2026-12-26 UTC at
`765df40bd627730ce0864bd0dcba5f3064c5b89d`. The checkout initially matched the
locally stored `origin/main` (behind/ahead 0/0); this is not a remote freshness
claim. The report was absent from that ref, so its three acceptance greps could
not pass there.

QUESTION: Which failing TAP, shift and SHA originally prompted this diagnosis?
CURRENT_ASSUMPTION: Diagnose an explicitly reproduced historical failure and check the current checkout separately; do not attribute an unidentified incident to it.
IMPACT_IF_WRONG: med

The historical test and preload were read from
`5b1ca1b32102214c96dcb0df1b8a431f51ccd642`, the drift baseline named by
`test/helpers/shifted-clock-suites.ts`. Replays used **current runtime code**;
they are not whole-tree executions of that historical revision. Temporary test
imports were resolved to the current checkout, with an ESM package scope confined
to the copied module directory. Diagnostics logged the journal window, ledger
existence and row timestamps; a rethrow-only wrapper logged underlying mutation
errors. No tracked source or test was edited.

## Exact assertion and evidence

ASSERTION: `W1-T13875: a nonzero child exit preserves an opened proposal across resumes` fails at historical test line 957: `assert.equal(next.observation.state, "proposed", "a refused exit must still read the proposal the child already opened")`; expected `proposed`, observed `refused` under the historical +7-day preload. The same assertion is at current test line 963.

The corrected historical control passed unshifted: process exit 0, `# tests 1`,
`# pass 1`, `# fail 0`, total duration 19315.224703 ms. Its request was
`2026-12-26T03:59:32.537Z`; the child wrote `plan.start` and `pr.opened` at
`2026-12-26T03:59:33.056Z`, inside the window ending at
`2026-12-26T03:59:37.482Z`. Both live and restarted resumes answered `proposed`.

With the historical preload at +7 days, the process exited 1 with a complete
summary: `# tests 1`, `# pass 0`, `# fail 1`, total duration 36473.269843 ms.
The diagnostic at the failing assertion showed `ledgerExists: true` and:

| Input | Observed timestamp |
| --- | --- |
| Journal `requestedAt` | `2027-01-02T04:00:17.635Z` |
| Gateway `ratify.cli_started` | `2027-01-02T04:00:17.693Z` |
| Child `plan.start` | `2026-12-26T04:00:17.831Z` |
| Child `pr.opened` | `2026-12-26T04:00:17.831Z` |
| Gateway `ratify.cli_exited` | `2027-01-02T04:00:17.890Z` |
| Journal handoff end | `2027-01-02T04:00:26.475Z` |

The child rows precede the request by 604799804 ms. The gateway rows are inside
the request window. The child really wrote its rows and exited; this is not an
inference from neighboring TAP output.

## Root cause and alternatives

The selected test constructs its initial service without a clock override, so
`ProductPlanOperationService` uses `systemClock` (current source line 622).
The journal producer stamps `requestedAt` with that clock at line 735 and the
handoff at line 919. The test's executable `bin/rmd` child produces the native
rows with `new Date().toISOString()` (current test lines 933–939). The old
preload shifts the parent but does not propagate itself to that child, and the
old test has no child propagation block.

The real evidence path is `ledger()` → reader subprocess →
`readProductPlanLedgerEvidence()` → `correlateLedger()`. Current source lines
435–437 require `requestedAt <= row.ts <= handoff.at`. With no eligible native
start or proposal and an eligible gateway exit, the observation is `refused`.
The service is enforcing its evidence window correctly.

This particular failure is **not a fixed-date comparison against real-time
rows**: its journal request is dynamically stamped by the initial service, and
the observed timestamps differ by the injected seven days. The historical
`REQUESTED = "2026-10-26T01:00:00.000Z"` is real and was independently replaced
in `3a904f49f1b62095d3baddc15e50120423e6cef9` (#20913); its presence alone does
not diagnose this assertion. The preload-only control below keeps that constant.

It is **not fixture deletion**: the diagnostic reads the existing ledger and
shows the child's proposal. The selected test does not call `daemonCommand` or
the boot temp sweep. Every run used a private `TMPDIR` and the hygiene preload.

It is **not the expired-reader start race**: that separate test uses a 20 ms
initial budget, and its final `never.reads.length === 1` assertion can fail if
the kept-evidence lookup consumes the budget before the reader starts. Current
source line 975 starts a monotonic deadline before `readKept`. Commit
`0f4846f2706b4a188b4a5646466fea303c9f190f` (#24071), read directly from git,
already retries with increasing budgets (current test lines 1077–1084). That
test passed in both current shifted selections.

It is **not the 180 s wrapper timeout** recorded separately in
`docs/forensics/w1-t16913-shard-load-comparison.md`: this reproduction has a
named assertion, completed TAP and no cancellation. That report does not supply
the missing original incident identity for this task.

Two preliminary scratch controls were invalid and excluded from the clock
comparison. Without ESM scope, tsx produced
`TypeError: define_import_meta_default.resolve is not a function` at
`ledgerReaderLoader`, surfaced as `unavailable`. Putting that scope above the
temporary fixtures then made their CommonJS executable inherit ESM semantics
and emit no native rows. Moving the ESM scope into the copied module directory,
beside rather than above `TMPDIR`, yielded the passing unshifted control above.
Neither preliminary failure establishes a repository defect or explains the
separate sandbox investigation's `unavailable` results.

## Commands and current controls

The file existed before invocation. Runs were serial, each awaited to process
exit; no whole repository suite was run. With `evidence` a private temporary
directory, the current unshifted command was:

```sh
mkdir -p "$evidence/unshifted"
TMPDIR="$evidence/unshifted" FK_SHIFT_DAYS=0 node --test --test-reporter=tap \
  --import tsx --import ./test/setup/tmp-hygiene.ts \
  test/dispatch/product-plan-operation.test.ts
```

It exited 0: `# tests 51`, `# pass 51`, `# fail 0`, duration 260377.033241 ms.
For each of `days=7` and `days=400`, the focused command was:

```sh
mkdir -p "$evidence/shift$days"
TMPDIR="$evidence/shift$days" FK_SHIFT_DAYS="$days" node --test --test-reporter=tap \
  '--test-name-pattern=the real CLI launcher correlates|a nonzero child exit preserves|after keeping a proposal recovered from nonadjacent|preserves stale-target and changed-brief when a read is promptly incomplete' \
  --import tsx --import ./test/setup/tmp-hygiene.ts \
  --import ./scripts/clock-shift.mjs test/dispatch/product-plan-operation.test.ts
```

Both exited 0 with `# tests 4`, `# pass 4`, `# fail 0`; +7 days took
52547.898164 ms and +400 days took 47861.331789 ms. These are four selected
tests, not whole-file shifted passes. The three historical drift titles and
the expired-read title each emitted their own `ok` result.

To reconstruct the historical replay, extract the test and preload with
`git show 5b1ca1b321:<path>`. Save the test under
`$evidence/module/historical.test.ts`, put `{"type":"module"}` in that
directory's `package.json`, and save the preload as
`$evidence/historical-clock.mjs`. Resolve only static `from "#src/..."` and
`from "#test/..."` imports to absolute checkout paths, using the existing `.ts`
file for a `.js` specifier. Keep `$evidence/historical0` and
`$evidence/historical7` outside the module directory. Log the journal's
`requestedAt`/handoff timestamp and ledger row `ts`/`step` immediately before
the assertion above; leave its expected value intact. For `days=0` and then 7:

```sh
mkdir -p "$evidence/historical$days"
TMPDIR="$evidence/historical$days" FK_SHIFT_DAYS="$days" \
  node --test --test-reporter=tap \
  '--test-name-pattern=^W1-T13875: a nonzero child exit preserves an opened proposal across resumes$' \
  --import tsx --import ./test/setup/tmp-hygiene.ts \
  --import "$evidence/historical-clock.mjs" "$evidence/module/historical.test.ts"
```

## Recommendation and falsifier

RECOMMENDATION: No additional runtime or test fix at the measured HEAD. Preserve the existing shared-clock fixture and child preload propagation. Classify the reproduced historical assertion as a test clock-preload mismatch; require the original TAP and SHA before assigning that cause to an unidentified incident. Do not move fixed dates, widen service deadlines, or raise wrapper timeouts on this evidence.

FALSIFIER: The clock-mismatch diagnosis is wrong if the same historical selected test still fails with `refused` after replacing only its preload with the current child-propagating `scripts/clock-shift.mjs`, while diagnostics show native rows inside the journal window. A current named failure with aligned clocks would likewise reopen diagnosis rather than justify this classification.

The preload-only control uses the last command at +7 days with
`--import ./scripts/clock-shift.mjs` in place of the historical preload. The
historical fixed-date constants and current runtime remain unchanged.
It exited 0 with `# tests 1`, `# pass 1`, `# fail 0`, duration 30579.617488 ms.
The request was `2027-01-02T04:01:08.243Z`, the child start/proposal rows were
`2027-01-02T04:01:08.789Z`, and handoff ended at
`2027-01-02T04:01:12.446Z`. Both resumes answered `proposed`. This isolates the
preload difference without changing the fixed date or service window.

The report retains the decisive timestamps, commands, assertion and complete TAP
totals. Disposable replay modules, logs and private fixture directories were
removed after their consumers finished. The only saved checkout change is this
report.

## Follow-ups

research: Obtain the original failing TAP, shift and revision through the operator's incident surface, because the repository contains several distinct failures and none uniquely identifies the initiating incident.

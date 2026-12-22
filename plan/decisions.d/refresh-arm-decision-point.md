# Refresh arm: decision point and evidence

Measured on 2026-12-21 at `83cd539d80b9dffdf007d159c780adca8386958b`.
HEAD and the local `origin/main` ref match (ahead/behind 0/0); this is not a
measurement of live remote freshness. Line references below belong to this tree.

## Decision and production call chain

The sweep's refresh-clearance decision point is `assessRefresh` in
`src/lib/sweep.ts:29716`. Its call at line 29741 reaches
`assessRefreshClearance` (`src/lib/base-reproduction.ts:292`), which delegates to
`decideRefreshClearance` (line 306). This decides whether a merge with main can
clear the red; admission and the refresh value decision still govern the press.

The evidence reaches that decision through production wiring:

- `src/cli/commands/sweep.ts:690` supplies `buildImportClosureRead`; line 691
  supplies `buildBaseReproductionProbe` with `merge: true`. The sweep dependency
  builder forwards them at `src/lib/sweep.ts:6943` and line 6954, and supplies
  `redBaseRefreshFactsFromRest` at line 6941. Thus the inputs are GitHub compare
  facts, import closures read from git trees, and test results from a trial merge.
- `assessRefresh` reads refresh history, memoized refusals, main's changed paths
  since the head's merge base, failing test files and their import closures. For
  arms other than base-red it also counts the PR's own paths reaching the red.
  An unreadable compare or closure stays unknown rather than becoming an empty set.
- `refreshRecordsFromLedger` (`src/lib/base-reproduction.ts:363`) builds history
  by PR, across heads. `refreshedOnSameRed` (line 383) compares checks and failing
  files. Sweep history starts at `src/lib/sweep.ts:29639`; `readRefreshHistory`
  at line 29686 uses the retained union when the live span cannot cover the PR's
  lifetime, and preserves an unreadable history as unknown.
- `admissionClearance` (`src/lib/sweep.ts:29773`) reuses a recorded positive
  clearance for a held or skipped head, otherwise calls `assessRefresh`.
  The base-fixed/reproduction arm calls it at line 34764 after its main probe.
  The recovered base-red arm calls it at line 34332 when history is unreadable;
  complete-history recovery retains its existing `decideBaseRed` route. It is
  therefore incorrect to say every refresh always re-runs this clearance.
- `pressRefresh` (`src/lib/sweep.ts:29777`) checks `repairRefreshAllowed` before
  `updateBranch`. `buildRefreshValueGate` (line 17687) uses `decideRefresh` in
  `src/lib/refresh-value.ts:84`; clearance is not a completed refresh receipt.

The fix lane also participates: `src/cli/commands/fix.ts:4653` calls
`assessRefreshClearance` for the changed-path trigger from `decideRedBaseRefresh`
(`src/lib/sweep.ts:9556`). `refreshWhenMainAlreadyFixes`
(`src/cli/commands/fix.ts:3863`) instead checks prior refresh history at line 3870
and requires a trial merge whose suites actually ran and passed. These are
distinct producers of `fix.base_refreshed`.

The shared clearance refuses a repeat with no new counted main path, a complete
prefilter with no path reaching the red, and a trial merge that reproduces it.
A clear trial merge permits refresh. Fileless, partial or unrunnable evidence
preserves the existing fallback only when readable history and own-diff evidence
do not require proof from a clear trial merge. No refresh count or timer replaces
those decisions. The sweep records the evidence and reason in `refresh.clearance`.

## Observation is not the refresh policy

`observeCiRefreshDeferrals` (`src/lib/ci-refresh-prevention.ts:8`) only observes
retained `sweep.update_branch.pending_guard` deferrals. It validates and deduplicates
observations and reports `efficacyClaim: "none"` and `savedCiRuns: null` at line 37.
It decides no refresh and proves neither current CI state nor saved runs, CPU or
cash. A refresh-policy change does not belong in this observer.

## Existing refresh-arm work to preserve

These implementations and their regression evidence are already in this tree;
later work must build on them rather than re-derive their rules. The commit/PR
references below identify repository provenance, not a fresh API merge-state audit.

| Task | Existing mechanism | Regression evidence |
| --- | --- | --- |
| W1-T8396 | Main-path/import reach, trial-merge clearance, and same-red history across heads; the PR's own red goes to repair. `97e3f9136d`, #11085. | `test/a-red-the-pr-caused-is-fixed-not-refreshed.test.ts` |
| W1-T8533 | Refresh history and refusal memos survive rotation; unreadable history is explicit and cannot authorize an unproven refresh. `e7ca96a486`, #11167. | `test/a-refresh-decision-reads-history-that-survives-ledger-rotation.test.ts` |
| W1-T10065 | A code-scanning alert names its source file, so an unrelated harness change cannot treat it as fileless. `5ebc934c58`, #12651. | `test/a-code-scanning-fix-round-is-not-traded-for-a-base-refresh.test.ts` |
| W1-T13156 | Light-pass fixed-on-main and no-commit-fix hand-offs enter one whole-snapshot refresh admission; fan-out presses nothing and value still gates the press. `c19d794f59`, #20247. | `test/sweep/a-light-pass-head-whose-red-main-already-fixed-enters-the-refresh-admission.test.ts` |

## Available ledger evidence and the cited run

I parsed the supplied, uncommitted `.rmd-evidence/W1-T16643.ledger.ndjson` and its
summary. The window is `[2026-12-07T08:34:54.820Z, 2026-12-21T08:34:54.820Z)`.
All 76 rows fall inside it, spanning 57 PRs; the earliest selected timestamp is
`2026-12-07T20:39:57.279Z` and the newest is `2026-12-21T00:37:41.119Z`.

| Step | Rows | Recorded disposition |
| --- | ---: | --- |
| `fix.base_refreshed` | 36 | Refresh recorded by the fix lane |
| `sweep.base_fixed.refresh` | 22 | 10 updated, 9 value-skip, 3 head-moved |
| `sweep.base_red.refresh` | 18 | 13 updated, 5 value-skip |

Thus 59 rows record refreshes, 14 record value skips and 3 record a moved head.
Those counts establish activity, not wasted CI or a defect. The supplied summary
reports 1 live source, 0 plain archives, 163 gzip archives and no unread archives;
I did not independently inspect host archives. The host state directory is denied
to this worker. The extract contains only these three steps, so it cannot join
clearance/decision evidence to later head and CI outcomes.

QUESTION: What defect do the cited W1-T16237 run's ledger rows establish?
CURRENT_ASSUMPTION: UNKNOWN; no such run evidence is available in the permitted corpus.
IMPACT_IF_WRONG: low

The same parser that counted all 76 rows found none containing `W1-T16237` or
`57e63850f847c6a4d5fe5fc26ae0d314937b0b8a`. That is an absence in this selected
corpus, not proof of absence from host history. I read that commit from this
checkout: its subject and changed files concern W1-T16242's introduced-advisory
Dependabot hold (#21955), not evidence diagnosing the cited run. Its sweep still
contains `assessRefresh` at line 27982 and the clearance call at line 28007.
Current W1-T16237 source/tests describe a held Dependabot head whose failing spec
main changed; those fixtures establish implemented behavior, not a live incident's
cause. Neither the commit identity nor those fixtures supplies the missing ledger.

## Where a later change belongs

No corrective refresh-policy change is justified by the available run evidence.
For a subsequently demonstrated clearance defect, start at
`src/lib/sweep.ts:29741` (`assessRefresh` input assembly); a defect in the shared
clearance rule belongs at `src/lib/base-reproduction.ts:306`
(`decideRefreshClearance`), with the fix-lane caller checked too. These are
conditional ownership pointers, not a finding that either function is defective.
Until decision, clearance and later CI outcomes can be joined for the cited run,
the evidence points to no specific corrective edit.
